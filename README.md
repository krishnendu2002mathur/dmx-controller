# ESP32 DMX512 Controller

An ESP32 + MAX485 DMX512 lighting controller with an embedded web interface, low-latency WebSocket control, 25 hardware-rendered effects, Web OTA firmware updates, and **Beat Sync** that makes the light follow live **System / Tab Audio**, **MP3 files**, or **Microphone** input.

---

## Features

- **Hardware DMX512-A Output (`UART2`):** Lock-safe FreeRTOS TX task generating compliant DMX512 breaks (110 µs), MAB (16 µs), and 512-channel frames at ~43 Hz via a MAX485 RS-485 transceiver. Optional **Fast DMX**: 128 channels at 125 Hz, for lights that accept short frames.
- **Beat Sync:** 7 beat modes plus **Auto Mix**, which picks the mode to suit the music. Slow fades when the beat slows down, blackout on sudden sound drops, nonstop flash on fast repeated beats.
- **Knows the song:** follows the Spotify app on your Mac (song, position, timed lyrics) or reads a whole MP3, then plans build-ups, drops and choruses ahead.
- **Trippy on repeating beats:** beat-locked color patterns that get stronger the longer a beat repeats.
- **Musical Audio Analysis (Background-Tab Safe):**
  - Captures **System / Tab Audio** (YouTube, Spotify Web, etc. via `getDisplayMedia`), local **MP3/audio files**, or **Microphone**.
  - Runs an `AudioWorklet` on the audio thread (never throttled in background tabs) extracting 4-band onsets (`Kick`, `Snare`, `Hi-Hat`, `Mid`), BPM + Beat Lock, and **25-second song-reference dynamic loudness**, **spectral flux**, **transient punch (crest factor)**, and **spectral brightness**.
- **25 Built-in ESP32 Effects + Smooth Crossfades:**
  - Categorized into **Chill**, **Party**, **Nature**, and **Holiday** — all rendered on the ESP32 so they continue running even when your phone or laptop disconnects.
  - All effect buttons and the **Blackout** button act as **toggle buttons** (toggling Blackout off restores your previous look or effect).
- **Low-Latency WebSocket (`:81`) + HTTP (`:80`) + CORS:**
  - Binary WebSocket frames for smooth real-time control, with automatic HTTP fallback.
  - CORS enabled so the UI can run either directly from the ESP32 or from `http://localhost:8080` for secure-context System Audio capture.
- **24-Band Mel FFT visualizer** and spectral features (`web/mel_analyzer.js`), computed live in the browser with no dependencies.
- **Versioned Firmware Releases & Rollback:**
  - Every `pio run` embeds the version from `VERSION` (`include/fw_version.h`) and automatically archives an OTA-ready binary to `firmware/esp32-dmx-v<VERSION>.bin` (documented in `CHANGELOG.md`).
  - Revert to an earlier release anytime by uploading its archived `.bin` (e.g. `firmware/esp32-dmx-v1.0.0.bin`) in **Firmware Update (OTA)**.
- **Web-Only OTA Firmware Updates:** Drag & drop any versioned `.bin` directly in the webpage to flash updates or roll back over Wi-Fi.
- **Wi-Fi Manager + mDNS + State Persistence:** Automatic Access Point fallback (`ESP32-DMX`), in-browser Wi-Fi scanner/config saved in NVS, `http://esp32-dmx.local` discovery, and automatic restore of the last DMX look after power loss.

---

## Hardware Wiring

### Components
- **ESP32 DevKit** (`esp32dev`, 4 MB flash)
- **MAX485** (or 3.3 V MAX3485) RS-485 transceiver module
- **3-pin Female XLR** connector (for DMX512 output to your RGB LED PAR light)

### ESP32 → MAX485
| MAX485 Pin | ESP32 Pin | Notes |
| --- | --- | --- |
| `VCC` | `VIN` (5 V) | Standard MAX485 requires 5 V |
| `GND` | `GND` | Common ground |
| `DI` | **GPIO 17** (`UART2 TX`) | DMX512 data output (3.3 V logic is valid for MAX485 `DI`) |
| `DE` + `RE` | Tie together → **GPIO 4** *(or `3.3V`)* | Driven `HIGH` in firmware for transmit-only mode |
| `RO` | **Leave disconnected** | **Important:** MAX485 outputs 5 V on `RO`; leaving it disconnected protects the ESP32 |

### MAX485 → 3-Pin DMX XLR
| MAX485 Pin | XLR Pin | Signal |
| --- | --- | --- |
| `A` | **Pin 3** | Data+ (D+) |
| `B` | **Pin 2** | Data− (D−) |
| `GND` | **Pin 1** | Ground / Shield |

> **Tip:** If your fixture does not respond, try swapping `A` and `B` — some inexpensive MAX485 breakout boards have inverted silkscreen labels.

---

## DMX Channel Map

Designed for a standard 5+ channel RGB LED PAR fixture (with CH 6–8 accessible under **Extra Channels**):

| DMX Channel | Function | Range |
| --- | --- | --- |
| **CH 1** | Overall Brightness (Master Dimmer) | `0–255` |
| **CH 2** | Red | `0–255` |
| **CH 3** | Green | `0–255` |
| **CH 4** | Blue | `0–255` |
| **CH 5** | Flicker / Strobe Frequency | `0` (Off) – `255` (Fast) |
| **CH 6–8** | Aux 1–3 | `0–255` |

---

## Project Structure

```text
DMX/
├── VERSION                             # Current semantic firmware version (e.g. 1.1.0)
├── CHANGELOG.md                        # Release history, rollback steps, and release workflow
├── platformio.ini                      # PlatformIO config (esp32dev, -Os flags, versioning + web embedder)
├── firmware/
│   ├── esp32-dmx-v1.0.0.bin            # Archived baseline v1.0.0 firmware (for instant OTA rollback)
│   └── esp32-dmx-v1.1.0.bin            # Auto-archived versioned firmware binary
├── src/
│   └── main.cpp                        # ESP32 firmware: UART2 DMX512 TX, 25 effects, HTTP :80, WS :81, OTA, NVS
├── include/
│   ├── beat_engine.h                   # Beat Sync renderer: beat modes, beat clock, trippy looks (also runs in test/)
│   ├── fw_version.h                    # Auto-generated FW_VERSION macro from VERSION
│   └── web_ui.h                        # Auto-generated gzipped web UI byte array (do not edit manually)
├── web/
│   ├── index.html                      # Web controller UI, AudioWorklet + Mel-FFT analyzer, OTA & Wi-Fi settings
│   ├── mel_analyzer.js                 # 24-band Mel-FFT, MFCCs and spectral features
│   ├── beat_hits.js                    # Picks real beats out of the detections, spots fast rolls and repeating patterns
│   ├── song_map.js                     # Whole-song map: parts, drops, what comes next
│   ├── lyrics.js                       # Timed lyrics and the Lyrics & Voice show
│   ├── music_mood.js                   # Music states, slow-beat detection, Auto Mix, sound-drop detection
│   └── start-local-controller.command  # macOS launcher serving web/ on http://localhost:8080 for System Audio capture
└── tools/
    ├── local_server.py                 # Serves web/ on localhost and reads the current song from the Spotify app (macOS)
    ├── release_firmware.py             # Pre/post build script: syncs include/fw_version.h & archives firmware/esp32-dmx-v<VER>.bin
    └── embed_web.py                    # Pre-build script: inlines JS modules, minifies & gzips into include/web_ui.h
```

---

## Build & Flash (PlatformIO)

### Prerequisites
- [PlatformIO Core](https://platformio.org/) (`brew install platformio` on macOS)

### Commands
```bash
# Build firmware (automatically runs tools/embed_web.py to inline + gzip the web UI)
pio run

# Build and flash over USB (/dev/cu.usbserial-0001)
pio run -t upload

# Open serial monitor (115200 baud)
pio device monitor
```

### Over-the-Air (OTA) Updates
Once flashed via USB the first time, all future updates can be pushed over Wi-Fi:
1. **Browser:** Open the controller webpage → expand **Firmware Update (OTA)** → drag & drop `.pio/build/esp32dev/firmware.bin` → click **Upload & Flash**.
2. **CLI (`curl`):**
   ```bash
   curl -F "fw=@.pio/build/esp32dev/firmware.bin" http://esp32-dmx.local/api/ota
   ```

---

## First-Time Wi-Fi Setup

1. Power on the ESP32. On first boot (or if saved Wi-Fi is unreachable), it starts an Access Point:
   - **SSID:** `ESP32-DMX`
   - **Password:** `12345678`
   - **URL:** `http://192.168.4.1`
2. Open **Wi-Fi Settings** at the bottom of the webpage, click **Scan**, select your Wi-Fi network, enter the password, and click **Save & Connect**.
3. After rebooting, the ESP32 joins your network and is reachable at **`http://esp32-dmx.local`** (or its IP address printed over Serial).
4. To return to Access Point mode at any time, click **Reset to AP**.

---

## Using System / Tab Audio Beat Sync

Modern browsers restrict `getDisplayMedia` (System/Tab audio) and `getUserMedia` (Microphone) to **secure contexts** (`https://` or `http://localhost`). **MP3 File** mode works over plain `http://` everywhere.

To use **System / Tab Audio** on macOS/desktop:
1. **Recommended:** Double-click `web/start-local-controller.command` (or run `python3 -m http.server 8080 --directory web --bind 127.0.0.1` and open `http://localhost:8080`).
2. Enter `esp32-dmx.local` (or your ESP32's IP) in the top-right address box and click **Connect** (status turns green **`Live`**).
3. Click **System / Tab Audio**, and in the browser picker choose a **Chrome Tab** (with **"Also share tab audio"** checked) or **Entire Screen** (with **"Also share system audio"** checked).

*(Alternative: in Chrome, open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, add `http://esp32-dmx.local` or `http://<esp32-ip>`, set Enabled, and relaunch.)*

---

### Following Spotify

1. Play music in the **Spotify app** on your Mac (not the web player) and open the controller with `web/start-local-controller.command`.
2. The first time, macOS asks whether Terminal may control Spotify. Click **OK**. It is only used to read the song and position.
3. Click **System / Tab Audio**, choose **Entire Screen** and turn on **"Also share system audio"**.

Spotify does not offer its song analysis to new apps, so the light learns a song while it plays. The first play follows the music live plus the lyrics; from the second play on, drops are planned ahead. Only the song name and singer are sent to the lyrics service (lrclib.net). Turn off **Find by itself** to stop that.

### Light Reaction modes
**Light Reaction** sets how the light follows the beat. **Auto Mix** moves through all seven modes to suit the music, changing about every 16 beats, and uses the full color spectrum. Pick a single mode to stay on it.

When the beat slows down or the music goes quiet, every mode switches to slow fades with no strobe or snare flash. Normal effects return when the beat picks up.

- **Repeating beat:** the light gets trippier the longer the same pattern goes on. Set how much with **Trippy on repeating beats**.
- **Fast repeated beat ("nananana"):** Auto Mix and Party flash nonstop with spinning colors until it ends (at most 3 s).
- **Sound suddenly drops by 80%:** the light goes completely dark until the sound returns.

> **Warning:** strobe and fast color changes can trigger seizures in people with photosensitive epilepsy. Warn guests, or pick a Light Reaction without strobe such as Rainbow Groove and set **Trippy on repeating beats** to 0.

---

## Built-in ESP32 Effects (25)

All effect buttons toggle ON/OFF on click:

- **Chill:** Rainbow, Color Fade, Breathe, Ocean, Aurora, Sunset, Sunrise, Warm White, Candle
- **Party:** Party Jump, Disco, Club Strobe, Strobe, Police, Neon Cyber, Sparkle, Heartbeat
- **Nature:** Fire, Lava, Lightning, Ice, Matrix
- **Holiday:** Rasta, Halloween, Christmas

---

## Network API Reference

### HTTP Endpoints (Port 80, CORS enabled)
| Method & Path | Description |
| --- | --- |
| `GET /` | Serves gzipped single-file web controller UI |
| `GET /api/dmx` | Returns current JSON state: `{"ver","hz","fast","fx","sp","c":[...],"names":"..."}` |
| `POST /api/msg` | HTTP fallback for binary control protocol (`d=csv,bytes`) |
| `POST /api/ota` | Multipart firmware `.bin` upload & automatic reboot |
| `GET /api/wifi` | Returns current Wi-Fi mode (`STA`/`AP`), SSID, saved SSID, and IP |
| `GET /api/wifi/scan` | Scans nearby Wi-Fi networks (`[{"s","r","e"},...]`) |
| `POST /api/wifi` | Saves `ssid` + `pass` to NVS and reboots |
| `POST /api/wifi/reset` | Clears saved Wi-Fi credentials and reboots into AP mode |

### WebSocket Binary Protocol (Port 81, up to 5 concurrent clients)
| Opcode (`byte[0]`) | Payload | Action |
| --- | --- | --- |
| `1` | `[1, stopFx, ch1..ch8]` | Set DMX channels 1–8 (`stopFx=1` exits active effect) |
| `5` | `[5]` | WebSocket only: this page takes control. While it keeps sending, other pages are ignored and get `[5]` back |
| `2` | `[2, mode, decay, glow]` | Start / configure legacy ESP32 Beat Mode (`mode 0..6`) |
| `3` | `[3, flags, strength, bass, mid, high]` | Stream legacy audio frame (`flags`: `1=kick`, `2=snare`, `4=hat`, `8=strobe burst`) |
| `6` | `[6, trip, build, msHi, msLo]` | Beat show extras: trippiness, build-up to a drop (`255` = dark), ms between beats |
| `7` | `[7, fast]` | DMX speed: `0` standard, `1` fast |
| `4` | `[4, effectId, speed]` | Select built-in effect (`0=none`, `1..25=effects`, `speed 1..100`) |

---

## Troubleshooting

- **Webpage shows `HTTP` instead of `Live`:** WebSocket port `81` is reconnecting (check that your device and ESP32 are on the same Wi-Fi subnet). Control still works over HTTP fallback.
- **No audio captured in System / Tab Audio:** Make sure **"Also share tab audio"** / **"Also share system audio"** is toggled ON in the browser share dialog, and that the page is opened via `http://localhost:8080` (using `start-local-controller.command`).
- **Cannot reach `esp32-dmx.local`:** Check the IP address printed on Serial (`115200` baud) or in your router's DHCP table, or connect directly to the `ESP32-DMX` AP if Wi-Fi fails.
