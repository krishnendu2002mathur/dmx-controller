#!/bin/bash
# Double-click this file (or run it in Terminal) to open the DMX controller from
# http://localhost — a "secure context", so Chrome/Edge allow System / Tab audio
# capture for Beat Sync. The page talks to the ESP32 over your Wi-Fi.
# It also tells the page which song the Spotify app is playing: the first time,
# macOS asks whether Terminal may control Spotify. Click OK.
cd "$(dirname "$0")" || exit 1
PORT=8080
( sleep 1; open "http://localhost:$PORT" ) &
exec python3 ../tools/local_server.py "$PORT"
