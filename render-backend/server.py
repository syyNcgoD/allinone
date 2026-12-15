#!/usr/bin/env python3
"""
OOM-safe studio-audio download backend for Render Free tier (512MB RAM, no Chromium).
Powered by yt-dlp + Rust bgutil-pot + Deno (V8 memory-capped) + FFmpeg.

Key Render Free safeguards:
  - Single-slot semaphore: never runs two yt-dlp/deno processes concurrently (prevents 512MB OOM).
  - Process-group SIGKILL on timeout: never leaves orphan deno/ffmpeg children leaking RAM.
  - Native .m4a audio preference: avoids unnecessary FFmpeg CPU transcoding.
"""

import json
import os
import re
import secrets
import shutil
import signal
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
# Strict single concurrency so Deno + yt-dlp never exceed Render Free 512MB RAM
DOWNLOAD_SEM = threading.Semaphore(1)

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
    env_cookie = os.environ.get("YOUTUBE_COOKIE", "").strip()
    if env_cookie:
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
            path, count = write_netscape_cookies(txt)
            if path:
                return path, f"raw:{candidate}", count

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
            m = re.search(r"\[([\s\S]+)\]", raw)
            header = m.group(1).strip().strip('"').strip("'") if m else raw
        if header:
            path, count = write_netscape_cookies(header)
            if path:
                return path, f"json:{candidate}", count

    print("[cookies] No cookies configured")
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


def run_process_safely(cmd: list[str], timeout_sec: int, env: dict) -> tuple[int, str]:
    """Run command in its own process group so timeout kills yt-dlp AND child deno/ffmpeg cleanly."""
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
        start_new_session=True,
    )
    try:
        out, err = proc.communicate(timeout=timeout_sec)
        return proc.returncode, (err or out or "").strip()
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            proc.kill()
        proc.communicate()
        return -1, f"timeout after {timeout_sec}s"


def run_audio_download(url: str, out_dir: Path) -> tuple[Path | None, str]:
    url = url.replace("https://music.youtube.com/", "https://www.youtube.com/")
    env = os.environ.copy()
    # Cap Deno V8 heap so it never OOM-kills Render Free 512MB container
    env["DENO_V8_FLAGS"] = "--max-old-space-size=192"

    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-warnings",
        "--no-part",
        "--no-mtime",
        "--socket-timeout",
        "15",
        "--max-filesize",
        "45M",
        "--js-runtimes",
        "deno",
        "--extractor-args",
        f"youtubepot-bgutilhttp:base_url=http://127.0.0.1:{POT_PORT}",
        "-f",
        "bestaudio[ext=m4a][filesize<45M]/bestaudio[ext=m4a]/bestaudio[filesize<45M]/bestaudio",
        "-o",
        str(out_dir / "%(title).80s.%(ext)s"),
    ]
    if COOKIE_FILE_PATH:
        cmd.extend(["--cookies", COOKIE_FILE_PATH])
    cmd.append(url)

    code, err = run_process_safely(cmd, timeout_sec=40, env=env)
    if code != 0:
        print(f"[yt-dlp] failed (code={code}): {err[-450:]}")
        return None, err

    f = pick_output_file(out_dir)
    if not f:
        return None, "no output file"

    if f.suffix.lower() not in (".m4a", ".mp3"):
        out_mp3 = f.with_suffix(".mp3")
        conv_code, _ = run_process_safely(
            ["ffmpeg", "-y", "-i", str(f), "-vn", "-b:a", "128k", str(out_mp3)],
            timeout_sec=20,
            env=env,
        )
        if conv_code == 0 and out_mp3.is_file():
            f.unlink(missing_ok=True)
            f = out_mp3

    return f, ""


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
                "version": "studio-2.2",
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
        out_dir.mkdir(parents=True, exist_ok=True)

        acquired = DOWNLOAD_SEM.acquire(timeout=20)
        if not acquired:
            shutil.rmtree(out_dir, ignore_errors=True)
            return self.send_json(200, {"status": "error", "error": {"code": "server busy, retry"}})

        try:
            out_file, err_text = run_audio_download(url, out_dir)
        finally:
            DOWNLOAD_SEM.release()

        if not out_file:
            shutil.rmtree(out_dir, ignore_errors=True)
            return self.send_json(200, {"status": "error", "error": {"code": classify_error(err_text)}})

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
    print(f"[server] Studio audio backend v2.2 listening on 0.0.0.0:{PORT}")
    server.serve_forever()
