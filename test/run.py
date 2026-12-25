"""Runs the lyrics page's tests in a hidden Chrome or Edge, with a pretend Apple Music and
pretend lyrics sites (test/stub.js). Nothing is installed and no real site is asked.

    python -I test/run.py
"""
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}
PARTS = 3  # as numbered in cases.js; each gets a browser of its own, all at once
done = threading.Semaphore(0)
results = {}


def browser():
    for base in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        for exe in (r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe"):
            path = Path(os.environ.get(base, "")) / exe
            if path.is_file():
                return str(path)
    sys.exit("needs Chrome or Edge")


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        name = self.path.split("?")[0].lstrip("/")
        path = (ROOT / name if name.startswith("test/") else ROOT / "page" / (name or "index.html")).resolve()
        if ROOT not in path.parents or not path.is_file():
            self.send_error(404)
            return
        body = path.read_bytes()
        if path.name == "index.html":
            body = body.replace(b'<script src="lyrics-fetch.js', b'<script src="test/stub.js"></script>\n<script src="lyrics-fetch.js', 1)
            body = body.replace(b"</body>", b'<script src="test/cases.js"></script>\n</body>')
        self.send_response(200)
        self.send_header("Content-Type", TYPES.get(path.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        part = int(self.path.rsplit("=", 1)[1])
        results[part] = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.send_response(204)
        self.end_headers()
        done.release()


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    exe, running = browser(), []
    for part in range(1, PARTS + 1):
        profile = tempfile.mkdtemp(prefix="aml-test-")
        running.append((profile, subprocess.Popen(
            [exe, "--headless=new", "--no-first-run", "--disable-extensions", "--window-size=420,800",
             f"--user-data-dir={profile}", f"http://127.0.0.1:{server.server_port}/index.html?part={part}"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)))
    end = time.monotonic() + 120
    finished = all([done.acquire(timeout=max(0, end - time.monotonic())) for _ in running])
    for profile, process in running:
        process.terminate()
        process.wait(10)
        shutil.rmtree(profile, ignore_errors=True)
    rows = [row for part in sorted(results) for row in results[part]]
    for row in rows:
        print(("ok    " if row["ok"] else "FAIL  ") + row["name"] + ("" if row["ok"] else "\n        " + row["error"]))
    failed = sum(not row["ok"] for row in rows)
    print(f"{len(rows) - failed} of {len(rows)} passed" if finished else "the tests did not finish")
    sys.exit(1 if failed or not finished else 0)


if __name__ == "__main__":
    main()
