"""Local speech-to-text sidecar for claudegram.

POST http://127.0.0.1:47822/transcribe  {"path": "<file inside inbox>", "hint": "project names"}  ->  {"text": "..."}
GET  /health -> {"ok": true}

Run with the 64-bit venv:  voice\\.venv\\Scripts\\python -I voice\\server.py --inbox data\\inbox
"""
import argparse
import json
import os
import site
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# pip-installed CUDA DLLs (nvidia-cublas-cu12, nvidia-cudnn-cu12) must be findable on Windows.
for sp in site.getsitepackages():
    for sub in (("nvidia", "cublas", "bin"), ("nvidia", "cudnn", "bin")):
        d = os.path.join(sp, *sub)
        if os.path.isdir(d):
            os.add_dll_directory(d)
            os.environ["PATH"] = d + os.pathsep + os.environ["PATH"]

from faster_whisper import WhisperModel  # noqa: E402

parser = argparse.ArgumentParser()
parser.add_argument("--inbox", required=True, help="only files inside this folder are accepted")
parser.add_argument("--port", type=int, default=47822)
parser.add_argument("--model", default="large-v3")
args = parser.parse_args()
INBOX = os.path.realpath(args.inbox)

t0 = time.time()
model = WhisperModel(args.model, device="cuda", compute_type="float16")
print(f"voice: model {args.model} loaded in {time.time() - t0:.1f}s, inbox {INBOX}", flush=True)
lock = threading.Lock()  # one GPU job at a time


def inside_inbox(path: str) -> bool:
    try:
        real = os.path.realpath(path)
        # commonpath raises ValueError for paths on different drives (C: vs E:) — that is "outside".
        return os.path.commonpath([real, INBOX]) == INBOX and os.path.isfile(real)
    except (ValueError, OSError):
        return False


class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/transcribe":
            return self._json(404, {"error": "not found"})
        try:
            n = int(self.headers.get("content-length", "0"))
            req = json.loads(self.rfile.read(min(n, 65536)) or b"{}")
            path = str(req.get("path", ""))
            hint = str(req.get("hint", ""))[:500] or None
        except Exception:
            return self._json(400, {"error": "bad request"})
        if not inside_inbox(path):
            return self._json(403, {"error": "path outside inbox"})
        try:
            with lock:
                t = time.time()
                segments, info = model.transcribe(path, language="ru", initial_prompt=hint, vad_filter=True)
                text = " ".join(s.text.strip() for s in segments).strip()
            print(f"voice: {info.duration:.1f}s audio in {time.time() - t:.1f}s", flush=True)
            self._json(200, {"text": text})
        except Exception as e:  # noqa: BLE001
            self._json(500, {"error": str(e)[:200]})

    def log_message(self, *_):  # keep stdout quiet; we print our own lines
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
