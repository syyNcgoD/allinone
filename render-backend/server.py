#!/usr/bin/env python3
"""
Lightweight studio-audio download backend for Render Free tier (512MB RAM, no Chromium).
Powered by yt-dlp + Rust bgutil-pot + Deno + FFmpeg.

Supports loading YouTube cookies from ANY of:
  1) Env var YOUTUBE_COOKIE (raw cookie header string — easiest!)
  2) Secret File /etc/secrets/cookies.txt (Netscape format)
  3) Secret File /etc/secrets/cookies.json (Cobalt JSON or raw cookie text)

Endpoints:
  GET  /                    -> health & diagnostics
  POST /                    -> Cobalt-compatible { url, downloadMode, audioFormat, audioBitrate }
                               returns { status: "tunnel", url, filename, ext, mime }
  GET  /tunnel/<token>      -> streams downloaded audio with exact Content-Length, then cleans up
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
COOKIE_SOURCE: str = "none"
COOKIE_COUNT: int = 0


def write_netscape_cookies(raw_header: str) -> tuple[str | None, int]:
    out = Path("/tmp/yt_cookies.txt")
    lines = ["# Netscape HTTP Cookie File"]
    expiry = str(int(time.time()) + 365 * 24 * 3600)
    count = 0
    for part in raw_header.split(";"):
        part = part.strip()
        if "=" not in part:
            continue
        name, value = part.split("=", 1)
        name = name.strip()
        value = value.strip()
        if not name or name.startswith("ST-"):
            continue
        secure = "TRUE" if name.startswith("__Secure-") or name.startswith("__Host-") else "FALSE"
        lines.append(f".youtube.com\tTRUE\t/\t{secure}\t{expiry}\t{name}\t{value}")
        count += 1
    if count == 0:
        return None, 0
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return str(out), count


def prepare_cookies() -> tuple[str | None, str, int]:
    # 1) Plain env var YOUTUBE_COOKIE (easiest on Render!)
    env_cookie = os.environ.get("YOUTUBE_COOKIE", "").strip()
    if env_cookie:
        # Handle if user accidentally pasted JSON into YOUTUBE_COOKIE
        if env_cookie.startswith("{"):
            try:
                parsed = json.loads(env_cookie)
                if isinstance(parsed, dict) and isinstance(parsed.get("youtube"), list) and parsed["youtube"]:
                    env_cookie = str(parsed["youtube"][0])
            except Exception:
                pass
        path, count = write_netscape_cookies(env_cookie)
        if path:
            print(f"[cookies] Loaded {count} cookies from env YOUTUBE_COOKIE")
            return path, "env:YOUTUBE_COOKIE", count

    # 2) Netscape cookies.txt Secret File
    for candidate in [
        os.environ.get("COOKIES_TXT_PATH", ""),
        "/etc/secrets/cookies.txt",
        "/app/cookies.txt",
    ]:
        if candidate and Path(candidate).is_file():
            txt = Path(candidate).read_text(encoding="utf-8", errors="ignore")
            if "# Netscape" in txt or "\t.youtube.com\t" in txt or ".youtube.com\t" in txt:
                cnt = sum(1 for ln in txt.splitlines() if ln and not ln.startswith("#"))
                print(f"[cookies] Using Netscape file {candidate} ({cnt} lines)")
                return candidate, f"file:{candidate}", cnt
            # If user put raw header inside cookies.txt, convert it too!
            path, count = write_netscape_cookies(txt)
            if path:
                print(f"[cookies] Converted raw header in {candidate} ({count} cookies)")
                return path, f"raw:{candidate}", count

    # 3) Cobalt-style cookies.json Secret File (tolerates broken/missing quotes too!)
    for candidate in [
        os.environ.get("COOKIE_PATH", ""),
        "/etc/secrets/cookies.json",
        "/app/cookies.json",
    ]:
        if not candidate or not Path(candidate).is_file():
            continue
        raw = Path(candidate).read_text(encoding="utf-8", errors="ignore").strip()
        header = ""
        try:
            data = json.loads(raw)
            if isinstance(data, dict) and isinstance(data.get("youtube"), list) and data["youtube"]:
                header = str(data["youtube"][0]).strip()
        except Exception:
            # Fallback: extract cookie pairs even if JSON quotes were missing
            m = re.search(r"\[([\s\S]+)\]", raw)
            header = m.group(1).strip().strip('"').strip("'") if m else raw
        if header:
            path, count = write_netscape_cookies(header)
            if path:
                print(f"[cookies] Loaded {count} cookies from {candidate}")
                return path, f"json:{candidate}", count

    print("[cookies] No cookies configured (running with bgutil-pot only)")
    return None, "none", 0


def start_pot_server() -> None:
    if not shutil.which("bgutil-pot"):
        print("[pot] bgutil-pot binary not found")
        return

    def loop():
        while True:
            try:
                print(f"[pot] Starting bgutil-pot on 127.0.0.1:{POT_PORT}")
                proc = subprocess.Popen(
                    ["bgutil-pot", "server", "--host", "127.0.0.1", "--port", str(POT_PORT)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                )
                assert proc.stdout is not None
                for line in proc.stdout:
                    print(f"[pot] {line.rstrip()}")
                proc.wait()
            except Exception as exc:
                print(f"[pot] error: {exc}")
            time.sleep(2)

    threading.Thread(target=loop, daemon=True).start()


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
                    expired.append(entry["dir"])
                    del TUNNELS[token]
        for d in expired:
            shutil.rmtree(d, ignore_errors=True)
        time.sleep(30)


def safe_filename(name: str, fallback: str) -> str:
    clean = re.sub(r'[\\/:*?"<>|\r\n]+', " ", name or "").strip()
    clean = re.sub(r"\s+", " ", clean)
    return clean[:110] or fallback


def pick_output_file(out_dir: Path) -> Path | None:
    files = [p for p in out_dir.iterdir() if p.is_file() and not p.name.endswith(".part")]
    if not files:
        return None
    for ext in (".m4a", ".mp3", ".mp4"):
        for f in files:
            if f.suffix.lower() == ext:
                return f
    return max(files, key=lambda p: p.stat().st_size)


def run_audio_strategy(url: str, out_dir: Path, *, use_cookies: bool, player_clients: str | None, timeout_sec: int = 45) -> tuple[bool, str]:
    # Always use www.youtube.com rather than music.youtube.com for better yt-dlp compatibility
    url = url.replace("https://music.youtube.com/", "https://www.youtube.com/")
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-warnings",
        "--no-part",
        "--no-mtime",
        "--socket-timeout",
        "15",
        "--concurrent-fragments",
        "4",
        "--max-filesize",
        "45M",
        "--js-runtimes",
        "deno",
        "--extractor-args",
        f"youtubepot-bgutilhttp:base_url=http://127.0.0.1:{POT_PORT}",
        # Prefer native m4a (AAC 128k) — zero FFmpeg CPU transcoding on Render Free!
        "-f",
        "bestaudio[ext=m4a][filesize<45M]/bestaudio[ext=m4a]/bestaudio[filesize<45M]/bestaudio",
        "-o",
        str(out_dir / "%(title).80s.%(ext)s"),
    ]
    if player_clients:
        cmd.extend(["--extractor-args", f"youtube:player_client={player_clients}"])
    if use_cookies and COOKIE_FILE_PATH:
        cmd.extend(["--cookies", COOKIE_FILE_PATH])
    cmd.append(url)

    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_sec)
    except subprocess.TimeoutExpired:
        return False, f"timeout after {timeout_sec}s"

    if res.returncode == 0:
        return True, ""

    err = (res.stderr or res.stdout or "").strip()
    print(f"[yt-dlp] strategy(cookies={use_cookies}, clients={player_clients}) failed: {err[-450:]}")
    return False, err


def convert_to_mp3_if_needed(file_path: Path) -> Path:
    """Native .m4a and .mp3 play directly in Telegram; convert .webm/.opus to .mp3."""
    if file_path.suffix.lower() in (".m4a", ".mp3"):
        return file_path
    out_mp3 = file_path.with_suffix(".mp3")
    res = subprocess.run(
        ["ffmpeg", "-y", "-i", str(file_path), "-vn", "-b:a", "128k", str(out_mp3)],
        capture_output=True,
        text=True,
        timeout=25,
    )
    if res.returncode == 0 and out_mp3.is_file():
        file_path.unlink(missing_ok=True)
        return out_mp3
    return file_path


def download_studio_audio(url: str, out_dir: Path) -> tuple[Path | None, str, list[str]]:
    strategies = []
    if COOKIE_FILE_PATH:
        strategies.append((True, None, 42))
        strategies.append((True, "tv,web_embedded,mweb", 35))
    else:
        strategies.append((False, "mweb,tv_simply,web_embedded", 35))
        strategies.append((False, "android_vr", 25))

    errors = []
    for use_cookies, clients, timeout_sec in strategies:
        shutil.rmtree(out_dir, ignore_errors=True)
        out_dir.mkdir(parents=True, exist_ok=True)
        ok, err = run_audio_strategy(url, out_dir, use_cookies=use_cookies, player_clients=clients, timeout_sec=timeout_sec)
        if ok:
            f = pick_output_file(out_dir)
            if f:
                f = convert_to_mp3_if_needed(f)
                return f, "", errors
        short = [ln.strip() for ln in err.splitlines() if ln.strip()]
        errors.append(f"c={use_cookies}/{clients or 'default'}: {(short[-1] if short else err)[:140]}")
    return None, (errors[0] if errors else "unknown"), errors


def classify_error(err_text: str) -> str:
    low = err_text.lower()
    if "larger than max-filesize" in low:
        return "FILE_TOO_BIG:50:48"
    if "sign in to confirm" in low or "not a bot" in low:
        return "error.api.youtube.login"
    if "403" in low and "forbidden" in low:
        return "error.api.youtube.forbidden"
    if "timeout" in low:
        return "timeout"
    lines = [ln.strip() for ln in err_text.splitlines() if ln.strip()]
    return (lines[-1] if lines else "download error")[:160]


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

        if path in ("/", "/health"):
            return self.send_json(200, {
                "ok": True,
                "engine": "yt-dlp+bgutil-pot+deno",
                "version": "studio-2.1",
                "startTime": str(START_TIME_MS),
                "pot_ok": pot_healthy(),
                "cookies_loaded": bool(COOKIE_FILE_PATH),
                "cookie_source": COOKIE_SOURCE,
                "cookie_count": COOKIE_COUNT,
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
                self.send_response(200)
                self.send_header("Content-Type", entry["mime"])
                self.send_header("Content-Length", str(size))
                fname = entry["filename"].encode("ascii", "ignore").decode("ascii") or f"audio.{entry['ext']}"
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
        if API_KEY and self.headers.get("Authorization", "") != f"Api-Key {API_KEY}":
            return self.send_json(401, {"status": "error", "error": {"code": "unauthorized"}})

        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads((self.rfile.read(length) if length > 0 else b"{}").decode("utf-8"))
        except Exception:
            return self.send_json(400, {"status": "error", "error": {"code": "invalid json"}})

        url = str(body.get("url") or "").strip()
        if not url or not url.startswith(("http://", "https://")):
            return self.send_json(400, {"status": "error", "error": {"code": "invalid url"}})

        token = secrets.token_urlsafe(18)
        out_dir = TMP_ROOT / f"dl_{token}"
        out_file, err_text, all_errors = download_studio_audio(url, out_dir)
        if not out_file:
            shutil.rmtree(out_dir, ignore_errors=True)
            return self.send_json(200, {
                "status": "error",
                "error": {"code": classify_error(err_text), "details": all_errors},
            })

        size = out_file.stat().st_size
        if size > MAX_BYTES:
            shutil.rmtree(out_dir, ignore_errors=True)
            return self.send_json(200, {"status": "error", "error": {"code": f"FILE_TOO_BIG:{round(size/1024/1024)}:48"}})

        ext = out_file.suffix.lstrip(".").lower() or "m4a"
        mime = "audio/mpeg" if ext == "mp3" else "audio/mp4"
        filename = safe_filename(out_file.name, f"audio.{ext}")

        with TUNNELS_LOCK:
            TUNNELS[token] = {
                "file": str(out_file),
                "dir": str(out_dir),
                "filename": filename,
                "ext": ext,
                "mime": mime,
                "expires": time.time() + TTL_SECONDS,
            }

        return self.send_json(200, {
            "status": "tunnel",
            "url": f"{self.public_base()}/tunnel/{token}",
            "filename": filename,
            "ext": ext,
            "mime": mime,
        })


if __name__ == "__main__":
    COOKIE_FILE_PATH, COOKIE_SOURCE, COOKIE_COUNT = prepare_cookies()
    start_pot_server()
    threading.Thread(target=cleanup_loop, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[server] Studio audio backend v2.0 listening on 0.0.0.0:{PORT}")
    server.serve_forever()
