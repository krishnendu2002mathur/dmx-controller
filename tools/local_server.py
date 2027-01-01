#!/usr/bin/env python3
"""Serves web/ on http://localhost:8080 and tells the page what the Spotify app is playing.

GET /api/song -> {"state": "playing" | "paused" | "stopped" | "off" | "denied" | "error",
                  "id", "title", "artist", "album", "dur", "pos"}   (seconds)

Asks the Spotify app on this Mac through AppleScript: no login, and nothing leaves the computer.
"""
import functools
import http.server
import json
import pathlib
import subprocess
import sys
import threading
import time

WEB = pathlib.Path(__file__).resolve().parent.parent / "web"

# "is running" first, because talking to an app that is closed would open it
SCRIPT = '''
if application "Spotify" is not running then return "off"
tell application "Spotify"
  set s to player state as text
  if s is "stopped" then return s
  set t to current track
  return s & linefeed & (id of t) & linefeed & (name of t) & linefeed & (artist of t) & linefeed & (album of t) & linefeed & (duration of t) & linefeed & (player position)
end tell
'''


def number(text):
    return float(text.replace(",", "."))  # some languages write 1,5


def parse(out):
    lines = out.rstrip("\n").split("\n")
    if len(lines) < 7:
        return {"state": lines[0] or "error"}
    return {"state": lines[0], "id": lines[1], "title": lines[2], "artist": lines[3], "album": lines[4],
            "dur": number(lines[5]) / 1000, "pos": number(lines[6])}


class Spotify:
    KEEP_S = 0.8  # several pages asking at once share one answer

    def __init__(self):
        self.lock = threading.Lock()
        self.at = 0.0
        self.song = {"state": "off"}

    def _ask(self):
        if sys.platform != "darwin":
            return {"state": "off"}
        try:
            # The first time, macOS asks for permission: leave time to click OK
            r = subprocess.run(["osascript", "-e", SCRIPT], capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.TimeoutExpired):
            return {"state": "error"}
        if r.returncode:
            return {"state": "denied" if "-1743" in r.stderr else "error"}
        try:
            return parse(r.stdout)
        except ValueError:
            return {"state": "error"}

    def now(self):
        with self.lock:
            if time.monotonic() - self.at > self.KEEP_S:
                self.song = self._ask()
                self.at = time.monotonic()
            song = dict(self.song)
            if song["state"] == "playing":
                song["pos"] = round(song["pos"] + time.monotonic() - self.at, 3)
            return song


spotify = Spotify()


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] != "/api/song":
            return super().do_GET()
        # Only for our own page: another website can neither read this (no CORS) nor pose as localhost
        host = self.headers.get("Host", "").rsplit(":", 1)[0]
        if host not in ("localhost", "127.0.0.1"):
            return self.send_error(403)
        body = json.dumps(spotify.now()).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    handler = functools.partial(Handler, directory=str(WEB))
    try:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    except OSError:
        sys.exit(f"Port {PORT} is already in use. Close the other controller window first, then try again.")
    print(f"DMX local controller -> http://localhost:{PORT}   (Ctrl+C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
