#!/usr/bin/env python3
"""
Cobalt-compatible media download server powered by yt-dlp + bgutil-pot (Rust) + Deno + FFmpeg.
Designed to run cleanly on Render Free tier (512MB RAM, no Chromium).

Endpoints:
  GET  /               -> health check (Cobalt-compatible metadata)
  POST /               -> { url, downloadMode, audioFormat, audioBitrate, videoQuality }
                          returns { status: "tunnel", url, filename } or { status: "error", error: { code } }
  GET  /tunnel/<token> -> streams the downloaded file with exact Content-Length, then cleans up
"""

import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PORT", "10000"))
API_URL = os.environ.get("API_URL", "").rstrip("/")
API_KEY = os.environ.get("API_KEY", "").strip()
POT_PORT = 4416
MAX_BYTES = 48 * 1024 * 1024
TTL_SECONDS = 180
TMP_ROOT = Path("/tmp/ytdlp_tunnels")
TMP_ROOT.mkdir(parents=True, exist_ok=True)

START_TIME_MS = int(time.time() * 1000)
TUNNELS: dict[str, dict] = {}
TUNNELS_LOCK = threading.Lock()
COOKIE_FILE_PATH: str | None = None


def prepare_cookies() -> str | None:
    """Load Netscape cookies.txt or convert Cobalt-style cookies.json into Netscape format."""
    for candidate in [
        os.environ.get("COOKIES_TXT_PATH", ""),
        "/etc/secrets/cookies.txt",
        "/app/cookies.txt",
    ]:
        if candidate and Path(candidate).is_file():
            print(f"[cookies] Using Netscape cookies file: {candidate}")
            return candidate

    for candidate in [
        os.environ.get("COOKIE_PATH", ""),
        "/etc/secrets/cookies.json",
        "/app/cookies.json",
    ]:
        if not candidate or not Path(candidate).is_file():
            continue
        try:
            data = json.loads(Path(candidate).read_text(encoding="utf-8"))
            yt_list = data.get("youtube") if isinstance(data, dict) else None
            if not yt_list or not isinstance(yt_list, list):
                continue
            raw_header = str(yt_list[0]).strip()
            if not raw_header:
                continue
            out = Path("/tmp/yt_cookies.txt")
            lines = ["# Netscape HTTP Cookie File"]
            expiry = str(int(time.time()) + 365 * 24 * 3600)
            for part in raw_header.split(";"):
                part = part.strip()
                if "=" not in part:
                    continue
                name, value = part.split("=", 1)
                name = name.strip()
                value = value.strip()
                if not name:
                    continue
                secure = "TRUE" if name.startswith("__Secure-") or name.startswith("__Host-") else "FALSE"
                lines.append(f".youtube.com\tTRUE\t/\t{secure}\t{expiry}\t{name}\t{value}")
            out.write_text("\n".join(lines) + "\n", encoding="utf-8")
            print(f"[cookies] Converted {candidate} -> {out} ({len(lines) - 1} cookies)")
            return str(out)
        except Exception as exc:
            print(f"[cookies] Failed to parse {candidate}: {exc}")
    return None


def start_pot_server() -> None:
    """Run Rust bgutil-pot server on 127.0.0.1:4416 and keep it alive."""
    if not shutil.which("bgutil-pot"):
        print("[pot] bgutil-pot binary not found, skipping")
        return

    def loop():
        while True:
            try:
                print(f"[pot] Starting bgutil-pot server on 127.0.0.1:{POT_PORT}")
                proc = subprocess.Popen(
                    ["bgutil-pot", "server", "--host", "127.0.0.1", "--port", str(POT_PORT)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                )
                assert proc.stdout is not None
                for line in proc.stdout:
                    print(f"[pot] {line.rstrip()}")
                code = proc.wait()
                print(f"[pot] exited with code {code}, restarting in 2s...")
            except Exception as exc:
                print(f"[pot] error: {exc}, restarting in 2s...")
            time.sleep(2)

    t = threading.Thread(target=loop, daemon=True)
    t.start()


def pot_healthy() -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{POT_PORT}/ping", timeout=2) as r:
            return r.status == 200
    except Exception:
        return False


def cleanup_loop() -> None:
    while True:
        now = time.time()
        expired = []
        with TUNNELS_LOCK:
            for token, entry in list(TUNNELS.items()):
                if now > entry["expires"]:
                    expired.append((token, entry["dir"]))
                    del TUNNELS[token]
        for _, d in expired:
            shutil.rmtree(d, ignore_errors=True)
        time.sleep(30)


def safe_filename(name: str, fallback: str) -> str:
    clean = re.sub(r'[\\/:*?"<>|\r\n]+', " ", name or "").strip()
    clean = re.sub(r"\s+", " ", clean)
    return (clean[:110] or fallback)


def run_ytdlp(url: str, out_dir: Path, is_audio: bool, bitrate: str, quality: str, use_cookies: bool, timeout_sec: int = 40) -> tuple[bool, str]:
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-warnings",
        "--no-part",
        "--no-mtime",
        "--max-filesize",
        "48M",
        "--js-runtimes",
        "deno",
        "--extractor-args",
        f"youtubepot-bgutilhttp:base_url=http://127.0.0.1:{POT_PORT}",
        "-o",
        str(out_dir / "%(title).80s.%(ext)s"),
    ]

    if use_cookies and COOKIE_FILE_PATH:
        cmd.extend(["--cookies", COOKIE_FILE_PATH])

    if is_audio:
        q_rate = "256K" if bitrate == "256" else "128K"
        cmd.extend([
            "-f",
            "bestaudio[filesize<48M]/bestaudio/best",
            "-x",
            "--audio-format",
            "mp3",
            "--audio-quality",
            q_rate,
        ])
    else:
        q = quality if quality in ("360", "480", "720", "1080") else "720"
        fmt = (
            f"bestvideo[height<={q}][ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]/"
            f"bestvideo[height<={q}][ext=mp4]+bestaudio[ext=m4a]/"
            f"best[height<={q}][ext=mp4]/"
            f"best[height<={q}]/best"
        )
        cmd.extend([
            "-f",
            fmt,
            "--merge-output-format",
            "mp4",
        ])

    cmd.append(url)
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_sec)
    except subprocess.TimeoutExpired:
        return False, "yt-dlp timed out"

    if res.returncode == 0:
        return True, ""

    err_text = (res.stderr or res.stdout or "").strip()
    print(f"[yt-dlp] failed (cookies={use_cookies}): {err_text[-400:]}")
    return False, err_text


def classify_error(err_text: str) -> str:
    low = err_text.lower()
    if "file is larger than max-filesize" in low or "larger than max-filesize" in low:
        return "FILE_TOO_BIG:50:48"
    if "sign in to confirm" in low or "not a bot" in low:
        return "error.api.youtube.login"
    if "private video" in low or "video unavailable" in low:
        return "error.api.content.video.unavailable"
    if "timed out" in low:
        return "timeout"
    last_line = [ln.strip() for ln in err_text.splitlines() if ln.strip()]
    return (last_line[-1] if last_line else "yt-dlp error")[:160]


def pick_output_file(out_dir: Path, is_audio: bool) -> Path | None:
    files = [p for p in out_dir.iterdir() if p.is_file() and not p.name.endswith(".part")]
    if not files:
        return None
    preferred_ext = ".mp3" if is_audio else ".mp4"
    for f in files:
        if f.suffix.lower() == preferred_ext:
            return f
    return max(files, key=lambda p: p.stat().st_size)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print(f"[http] {self.address_string()} - {fmt % args}")

    def send_json(self, code: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def public_base(self) -> str:
        if API_URL:
            return API_URL
        proto = self.headers.get("X-Forwarded-Proto", "https")
        host = self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or f"localhost:{PORT}"
        return f"{proto}://{host}"

    def do_GET(self):
        path = self.path.split("?", 1)[0]

        if path == "/" or path == "/health":
            return self.send_json(200, {
                "cobalt": {
                    "version": "ytdlp-1.0",
                    "url": self.public_base(),
                    "startTime": str(START_TIME_MS),
                    "services": ["youtube", "instagram", "tiktok", "twitter", "soundcloud", "reddit", "vimeo"],
                },
                "engine": "yt-dlp+bgutil-pot+deno",
                "pot_ok": pot_healthy(),
                "cookies_loaded": bool(COOKIE_FILE_PATH),
            })

        if path.startswith("/tunnel/"):
            token = path[len("/tunnel/"):].strip("/")
            with TUNNELS_LOCK:
                entry = TUNNELS.pop(token, None)
            if not entry or not Path(entry["file"]).is_file():
                return self.send_json(404, {"status": "error", "error": {"code": "tunnel expired"}})

            file_path = Path(entry["file"])
            try:
                size = file_path.stat().st_size
                ctype = "audio/mpeg" if entry["is_audio"] else "video/mp4"
                fname = entry["filename"].encode("ascii", "ignore").decode("ascii") or ("audio.mp3" if entry["is_audio"] else "video.mp4")
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(size))
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.end_headers()
                with file_path.open("rb") as f:
                    while True:
                        chunk = f.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
            except BrokenPipeError:
                pass
            finally:
                shutil.rmtree(entry["dir"], ignore_errors=True)
            return

        self.send_json(404, {"status": "error", "error": {"code": "not found"}})

    def do_POST(self):
        if API_KEY:
            auth = self.headers.get("Authorization", "")
            if auth != f"Api-Key {API_KEY}":
                return self.send_json(401, {"status": "error", "error": {"code": "unauthorized"}})

        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            return self.send_json(400, {"status": "error", "error": {"code": "invalid json"}})

        url = str(body.get("url") or "").strip()
        if not url or not url.startswith(("http://", "https://")):
            return self.send_json(400, {"status": "error", "error": {"code": "invalid url"}})

        is_audio = body.get("downloadMode") == "audio"
        bitrate = str(body.get("audioBitrate") or "128")
        quality = str(body.get("videoQuality") or "720")

        token = secrets.token_urlsafe(18)
        out_dir = TMP_ROOT / f"dl_{token}"
        out_dir.mkdir(parents=True, exist_ok=True)

        # If cookies are configured, try with cookies + bgutil-pot first (fastest on cloud IPs);
        # otherwise run with bgutil-pot alone. Fall back to the other mode if the first fails.
        if COOKIE_FILE_PATH:
            ok, err_text = run_ytdlp(url, out_dir, is_audio, bitrate, quality, use_cookies=True, timeout_sec=25)
            if not ok:
                shutil.rmtree(out_dir, ignore_errors=True)
                out_dir.mkdir(parents=True, exist_ok=True)
                ok, err_text = run_ytdlp(url, out_dir, is_audio, bitrate, quality, use_cookies=False, timeout_sec=22)
        else:
            ok, err_text = run_ytdlp(url, out_dir, is_audio, bitrate, quality, use_cookies=False, timeout_sec=40)

        if not ok:
            shutil.rmtree(out_dir, ignore_errors=True)
            return self.send_json(200, {"status": "error", "error": {"code": classify_error(err_text)}})

        out_file = pick_output_file(out_dir, is_audio)
        if not out_file:
            shutil.rmtree(out_dir, ignore_errors=True)
            return self.send_json(200, {"status": "error", "error": {"code": "no output file"}})

        size = out_file.stat().st_size
        if size > MAX_BYTES:
            shutil.rmtree(out_dir, ignore_errors=True)
            mb = round(size / 1024 / 1024)
            return self.send_json(200, {"status": "error", "error": {"code": f"FILE_TOO_BIG:{mb}:48"}})

        filename = safe_filename(out_file.name, "audio.mp3" if is_audio else "video.mp4")
        with TUNNELS_LOCK:
            TUNNELS[token] = {
                "file": str(out_file),
                "dir": str(out_dir),
                "filename": filename,
                "is_audio": is_audio,
                "expires": time.time() + TTL_SECONDS,
            }

        tunnel_url = f"{self.public_base()}/tunnel/{token}"
        return self.send_json(200, {
            "status": "tunnel",
            "url": tunnel_url,
            "filename": filename,
        })


if __name__ == "__main__":
    COOKIE_FILE_PATH = prepare_cookies()
    start_pot_server()
    threading.Thread(target=cleanup_loop, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[server] yt-dlp Cobalt-compatible backend listening on 0.0.0.0:{PORT}")
    server.serve_forever()
