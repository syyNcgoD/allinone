#!/usr/bin/env python3
"""
Studio Audio Backend v3.0 (Render Free tier — 512MB RAM, no Chromium).
Architecture:
  - Async job queue (`POST /deliver` returns HTTP 202 in <0.2s -> zero Vercel 60s timeouts!).
  - Single worker thread processes 1 yt-dlp/deno job at a time (zero 512MB OOM crashes!).
  - Downloads native M4A (itag 140) directly -> zero unnecessary FFmpeg CPU transcoding!
  - Uploads directly from Render to Telegram Bot API (`sendAudio` with cover art, title, artist, duration).
"""

import json
import os
import queue
import re
import secrets
import shutil
import signal
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PORT", "10000"))
API_URL = os.environ.get("API_URL", "").rstrip("/")
API_KEY = os.environ.get("API_KEY", "").strip()
POT_PORT = 4416
MAX_BYTES = 48 * 1024 * 1024
TMP_ROOT = Path("/tmp/ytdlp_jobs")
CACHE_DIR = Path("/tmp/ytdlp_cache")
TMP_ROOT.mkdir(parents=True, exist_ok=True)
CACHE_DIR.mkdir(parents=True, exist_ok=True)

START_TIME_MS = int(time.time() * 1000)
JOB_QUEUE: queue.Queue[dict] = queue.Queue(maxsize=25)
LAST_JOB: dict = {}

COOKIE_FILE_PATH: str | None = None
COOKIE_SOURCE: str = "none"
COOKIE_COUNT: int = 0
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"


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


def safe_filename(name: str, ext: str) -> str:
    clean = re.sub(r'[\\/:*?"<>|\r\n]+', " ", name or "").strip()
    clean = re.sub(r"\s+", " ", clean)[:90]
    return f"{clean or 'audio'}.{ext}"


def pick_output_file(out_dir: Path) -> Path | None:
    files = [p for p in out_dir.iterdir() if p.is_file() and not p.name.endswith(".part")]
    if not files:
        return None
    for ext in (".m4a", ".mp3", ".mp4"):
        for f in files:
            if f.suffix.lower() == ext:
                return f
    return max(files, key=lambda p: p.stat().st_size)


def run_process_safely(cmd: list[str], timeout_sec: int) -> tuple[int, str]:
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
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
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--no-warnings",
        "--no-part",
        "--no-mtime",
        "--cache-dir",
        str(CACHE_DIR),
        "--socket-timeout",
        "20",
        "--max-filesize",
        "45M",
        "--js-runtimes",
        "deno",
        "--extractor-args",
        f"youtubepot-bgutilhttp:base_url=http://127.0.0.1:{POT_PORT}",
        # itag 140 = native 128k AAC .m4a (instant, zero FFmpeg CPU overhead!)
        "-f",
        "140/bestaudio[ext=m4a]/bestaudio/best",
        "-o",
        str(out_dir / "track.%(ext)s"),
    ]
    if COOKIE_FILE_PATH:
        cmd.extend(["--cookies", COOKIE_FILE_PATH])
    cmd.append(url)

    code, err = run_process_safely(cmd, timeout_sec=95)
    if code != 0:
        print(f"[yt-dlp] failed (code={code}): {err[-450:]}")
        return None, err

    f = pick_output_file(out_dir)
    if not f:
        return None, "no output file"

    if f.suffix.lower() not in (".m4a", ".mp3"):
        out_mp3 = out_dir / "track.mp3"
        conv_code, _ = run_process_safely(
            ["ffmpeg", "-y", "-i", str(f), "-vn", "-b:a", "128k", str(out_mp3)],
            timeout_sec=45,
        )
        if conv_code == 0 and out_mp3.is_file():
            f.unlink(missing_ok=True)
            f = out_mp3

    return f, ""


# ---------- Minimal Telegram Bot API Helpers (Zero External Deps) ----------

def tg_json(bot_token: str, method: str, payload: dict) -> dict:
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{bot_token}/{method}",
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception as exc:
        print(f"[tg] {method} failed: {exc}")
        return {"ok": False, "description": str(exc)}


def tg_send_audio(
    bot_token: str,
    chat_id: int | str,
    audio_bytes: bytes,
    filename: str,
    mime: str,
    *,
    title: str = "",
    performer: str = "",
    duration: int | None = None,
    cover_bytes: bytes | None = None,
) -> dict:
    boundary = f"----TgBoundary{secrets.token_hex(12)}"
    parts: list[bytes] = []

    def add_field(name: str, val: str):
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{val}\r\n'.encode("utf-8")
        )

    def add_file(name: str, fname: str, ctype: str, content: bytes):
        safe_fn = fname.replace('"', "")
        header = (
            f'--{boundary}\r\n'
            f'Content-Disposition: form-data; name="{name}"; filename="{safe_fn}"\r\n'
            f'Content-Type: {ctype}\r\n\r\n'
        ).encode("utf-8")
        parts.append(header + content + b"\r\n")

    add_field("chat_id", str(chat_id))
    if title:
        add_field("title", title)
    if performer:
        add_field("performer", performer)
    if duration:
        add_field("duration", str(int(duration)))

    add_file("audio", filename, mime, audio_bytes)
    if cover_bytes:
        add_file("thumbnail", "cover.jpg", "image/jpeg", cover_bytes)

    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)

    req = urllib.request.Request(
        f"https://api.telegram.org/bot{bot_token}/sendAudio",
        data=body,
        headers={
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "Content-Length": str(len(body)),
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="ignore")
        print(f"[tg] sendAudio HTTP {exc.code}: {err_body[:300]}")
        return {"ok": False, "description": err_body[:200]}
    except Exception as exc:
        print(f"[tg] sendAudio error: {exc}")
        return {"ok": False, "description": str(exc)}


def fetch_cover(url: str | None) -> bytes | None:
    if not url:
        return None
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=12) as r:
            data = r.read(4 * 1024 * 1024)
            return data if data else None
    except Exception:
        return None


def esc_html(val: str) -> str:
    return str(val or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def format_fa_error(err: str) -> str:
    low = err.lower()
    if "sign in to confirm" in low or "not a bot" in low:
        return "⚠️ کوکی یوتیوب روی Render منقضی شده یا نیاز به بروزرسانی دارد (`YOUTUBE_COOKIE`)."
    if "larger than max-filesize" in low or "too big" in low:
        return "⚠️ حجم این فایل بیشتر از سقف ۴۸ مگابایت تلگرام است."
    if "timeout" in low:
        return "⚠️ دانلود این آهنگ بیش از حد طول کشید. لطفاً دوباره امتحان کن."
    lines = [ln.strip() for ln in err.splitlines() if ln.strip()]
    short = lines[-1][:140] if lines else "download error"
    return f"❌ دانلود نسخه استودیویی ناموفق بود.\n<code>{esc_html(short)}</code>"


def process_delivery_job(job: dict) -> None:
    global LAST_JOB
    t0 = time.time()
    bot_token = job["botToken"]
    chat_id = job["chatId"]
    status_msg_id = job.get("statusMsgId")
    video_ids = job.get("videoIds") or ([job["videoId"]] if job.get("videoId") else [])
    title = job.get("title") or "Audio"
    artist = job.get("artist") or ""
    duration = job.get("duration")
    cover_url = job.get("coverUrl")

    job_dir = TMP_ROOT / f"job_{secrets.token_hex(8)}"
    job_dir.mkdir(parents=True, exist_ok=True)
    out_file = None
    last_err = "no video id"

    try:
        tg_json(bot_token, "sendChatAction", {"chat_id": chat_id, "action": "upload_voice"})

        for vid in video_ids[:2]:
            shutil.rmtree(job_dir, ignore_errors=True)
            job_dir.mkdir(parents=True, exist_ok=True)
            f, err = run_audio_download(f"https://www.youtube.com/watch?v={vid}", job_dir)
            if f:
                out_file = f
                break
            last_err = err or last_err

        if not out_file:
            LAST_JOB = {"ok": False, "title": title, "elapsed_ms": int((time.time() - t0) * 1000), "error": last_err[-200:]}
            msg = format_fa_error(last_err)
            if status_msg_id:
                tg_json(bot_token, "editMessageText", {"chat_id": chat_id, "message_id": status_msg_id, "text": msg, "parse_mode": "HTML"})
            else:
                tg_json(bot_token, "sendMessage", {"chat_id": chat_id, "text": msg, "parse_mode": "HTML"})
            return

        audio_bytes = out_file.read_bytes()
        if len(audio_bytes) > MAX_BYTES:
            msg = f"⚠️ حجم فایل ({round(len(audio_bytes)/1024/1024)}MB) بیشتر از سقف ۴۸MB تلگرام است."
            if status_msg_id:
                tg_json(bot_token, "editMessageText", {"chat_id": chat_id, "message_id": status_msg_id, "text": msg, "parse_mode": "HTML"})
            return

        ext = out_file.suffix.lstrip(".").lower() or "m4a"
        mime = "audio/mpeg" if ext == "mp3" else "audio/mp4"
        filename = safe_filename(f"{artist} - {title}" if artist else title, ext)
        cover_bytes = fetch_cover(cover_url)

        res = tg_send_audio(
            bot_token,
            chat_id,
            audio_bytes,
            filename,
            mime,
            title=title,
            performer=artist,
            duration=duration,
            cover_bytes=cover_bytes,
        )
        elapsed_ms = int((time.time() - t0) * 1000)
        if res.get("ok"):
            LAST_JOB = {"ok": True, "title": title, "ext": ext, "kb": round(len(audio_bytes) / 1024), "elapsed_ms": elapsed_ms}
            if status_msg_id:
                tg_json(bot_token, "deleteMessage", {"chat_id": chat_id, "message_id": status_msg_id})
        else:
            desc = res.get("description", "telegram upload failed")
            LAST_JOB = {"ok": False, "title": title, "elapsed_ms": elapsed_ms, "error": desc}
            if status_msg_id:
                tg_json(bot_token, "editMessageText", {
                    "chat_id": chat_id,
                    "message_id": status_msg_id,
                    "text": f"❌ خطا در ارسال به تلگرام:\n<code>{esc_html(desc)}</code>",
                    "parse_mode": "HTML",
                })
    except Exception as exc:
        print(f"[worker] crash: {exc}")
        LAST_JOB = {"ok": False, "title": title, "elapsed_ms": int((time.time() - t0) * 1000), "error": str(exc)}
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)


def worker_loop() -> None:
    while True:
        job = JOB_QUEUE.get()
        try:
            process_delivery_job(job)
        finally:
            JOB_QUEUE.task_done()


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

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/", "/health"):
            return self.send_json(200, {
                "ok": True,
                "engine": "yt-dlp+bgutil-pot+deno",
                "version": "studio-3.0",
                "startTime": str(START_TIME_MS),
                "pot_ok": pot_healthy(),
                "cookies_loaded": bool(COOKIE_FILE_PATH),
                "cookie_source": COOKIE_SOURCE,
                "cookie_count": COOKIE_COUNT,
                "queue_size": JOB_QUEUE.qsize(),
                "last_job": LAST_JOB,
            })
        self.send_json(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if API_KEY and self.headers.get("Authorization", "") != f"Api-Key {API_KEY}":
            return self.send_json(401, {"ok": False, "error": "unauthorized"})

        path = self.path.split("?", 1)[0]
        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads((self.rfile.read(length) if length > 0 else b"{}").decode("utf-8"))
        except Exception:
            return self.send_json(400, {"ok": False, "error": "invalid json"})

        if path == "/deliver":
            if not body.get("botToken") or not body.get("chatId") or not (body.get("videoIds") or body.get("videoId")):
                return self.send_json(400, {"ok": False, "error": "missing botToken/chatId/videoIds"})
            try:
                JOB_QUEUE.put_nowait(body)
            except queue.Full:
                return self.send_json(503, {"ok": False, "error": "queue full"})
            return self.send_json(202, {"ok": True, "queued": JOB_QUEUE.qsize()})

        self.send_json(404, {"ok": False, "error": "use POST /deliver"})


if __name__ == "__main__":
    COOKIE_FILE_PATH, COOKIE_SOURCE, COOKIE_COUNT = prepare_cookies()
    start_pot_server()
    threading.Thread(target=worker_loop, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[server] Studio audio backend v3.0 (async queue) listening on 0.0.0.0:{PORT}")
    server.serve_forever()
