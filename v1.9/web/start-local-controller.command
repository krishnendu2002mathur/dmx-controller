#!/bin/bash
# Double-click this file (or run it in Terminal) to open the DMX controller from
# http://localhost — a "secure context", so Chrome/Edge allow System / Tab audio
# capture for Beat Sync. The page talks to the ESP32 over your Wi-Fi.
cd "$(dirname "$0")" || exit 1
PORT=8080
( sleep 1; open "http://localhost:$PORT" ) &
echo "DMX local controller -> http://localhost:$PORT   (Ctrl+C to stop)"
exec python3 -m http.server "$PORT" --bind 127.0.0.1
