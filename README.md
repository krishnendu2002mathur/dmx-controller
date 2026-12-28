# ESP32 DMX512 Controller & Intelligent DJ Lighting Director

An ESP32 + MAX485 DMX512 lighting controller with an embedded web interface, low-latency WebSocket control, 25 hardware-rendered effects, Web OTA firmware updates, and an **Intelligent DJ Lighting Director** that reacts to musical structure (intros, grooves, build-ups, drops, breakdowns, and outros) from live **System / Tab Audio**, **MP3 files**, or **Microphone** input.

---

## Features

- **Hardware DMX512-A Output (`UART2`):** Lock-safe FreeRTOS TX task generating compliant DMX512 breaks (110 µs), MAB (16 µs), and 512-channel frames at ~40 Hz via a MAX485 RS-485 transceiver.
- **Intelligent DJ Lighting Director:**
  - 6-state musical state machine (**`AMBIENT`**, **`GROOVE`**, **`BUILD_UP`**, **`PEAK`**, **`BREAKDOWN`**, **`OUTRO`**) with hysteresis, minimum durations, anticipation dips, drop impact detection, and graceful silence fade-out.
  - 9 modular lighting effects (**Smooth Color Fade**, **Breathing**, **Bass Pulse**, **Groove Pulse**, **Impact Flash**, **Blackout**, **Color Morph**, **Strobe** [off by default], **Randomized Accent**) managed by a strict priority resolver.
  - 4 lighting personalities (**Chill**, **Balanced**, **Party**, **Aggressive**), 5 palette modes (**Automatic**, **Cool**, **Warm**, **Purple/Magenta**, **Custom**), Manual Override with smooth resume, and an 8-scenario **Test Mode + Debug View**.
- **Musical Audio Analysis (Background-Tab Safe):**
  - Captures **System / Tab Audio** (YouTube, Spotify Web, etc. via `getDisplayMedia`), local **MP3/audio files**, or **Microphone**.
  - Runs an `AudioWorklet` on the audio thread (never throttled in background tabs) extracting 4-band onsets (`Kick`, `Snare`, `Hi-Hat`, `Mid`), BPM + Beat Lock, and **25-second song-reference dynamic loudness**, **spectral flux**, **transient punch (crest factor)**, and **spectral brightness**.
- **25 Built-in ESP32 Effects + Smooth Crossfades:**
  - Categorized into **Chill**, **Party**, **Nature**, and **Holiday** — all rendered on the ESP32 so they continue running even when your phone or laptop disconnects.
  - All effect buttons and the **Blackout** button act as **toggle buttons** (toggling Blackout off restores your previous look/effect/DJ state).
- **Low-Latency WebSocket (`:81`) + HTTP (`:80`) + CORS:**
  - Binary WebSocket frames for smooth real-time control, with automatic HTTP fallback.
  - CORS enabled so the UI can run either directly from the ESP32 or from `http://localhost:8080` for secure-context System Audio capture.
- **Oculizer-Inspired Mel-FFT & Adaptive ML Scene Clustering (`web/oculizer_engine.js`):**
  - 24-band HTK Mel-scaled FFT filterbank (40 Hz–14 kHz), 8 MFCCs, spectral centroid, 85% rolloff, spectral flatness, and Mel spectral flux computed live in the browser with zero external dependencies.
  - Online 2D PCA projection + adaptive K-Means / K-Means++ scene clustering (`3–8` scenes) with live **2D PCA Cluster Map** and **24-Band Mel FFT** visualizer.
  - 3 Director engine modes: **Hybrid (FSM + Oculizer)**, **Pure Oculizer (Mel + K-Means)**, and **Classic FSM (v1.0)**.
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
│   └── main.cpp                        # ESP32 firmware: UART2 DMX512 TX, 25 effects, Beat Engine, HTTP :80, WS :81, OTA, NVS
├── include/
│   ├── fw_version.h                    # Auto-generated FW_VERSION macro from VERSION
│   └── web_ui.h                        # Auto-generated gzipped web UI byte array (do not edit manually)
├── web/
│   ├── index.html                      # Web controller UI, AudioWorklet + Mel-FFT analyzer, 2D PCA map, OTA & Wi-Fi settings
│   ├── oculizer_engine.js              # Oculizer-inspired 24-band Mel-FFT, MFCCs, online 2D PCA & adaptive K-Means clusterer
│   ├── dj_director.js                  # Modular Intelligent DJ Lighting Director (Hybrid / Pure Oculizer / Classic FSM)
│   └── start-local-controller.command  # macOS launcher serving web/ on http://localhost:8080 for System Audio capture
└── tools/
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
3. Enable **Auto DJ: ON** (or use legacy Beat Sync), click **System / Tab Audio**, and in the browser picker choose a **Chrome Tab** (with **"Also share tab audio"** checked) or **Entire Screen** (with **"Also share system audio"** checked).

*(Alternative: in Chrome, open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, add `http://esp32-dmx.local` or `http://<esp32-ip>`, set Enabled, and relaunch.)*

---

### Light Reaction modes
With Auto DJ **off**, **Light Reaction** sets how the light follows the beat. **Auto Mix** moves through all seven modes to suit the music, changing about every 16 beats, and uses the full color spectrum. Pick a single mode to stay on it.

When the beat slows down or the music goes quiet, every mode switches to slow fades with no strobe or snare flash. Normal effects return when the beat picks up.

---

## How to Use the DJ Lighting Director (Step-by-Step Guide)

The **DJ Lighting Director** acts like a virtual lighting operator — it listens to the music's energy, bass, drum rolls, and silence to choose moods, build tension, cut to **blackout right before drops**, and explode with flashes and full-spectrum colors on the drop.

### Quick Start (30 Seconds)
1. **Open the controller:**
   - For **System / Tab Audio** (Spotify Web, YouTube, Apple Music): double-click `web/start-local-controller.command` (opens `http://localhost:8080`), make sure the top-right badge shows green **`Live`**.
   - For **MP3 File** playback: you can open `http://esp32-dmx.local` (or the ESP32 IP) directly.
2. **Turn on Auto DJ:** In the **DJ Lighting Director** card, click **`Auto DJ: OFF`** so it turns blue (**`Auto DJ: ON`**).
3. **Start your music source:** In the **Beat Sync** card at the top, click **`System / Tab Audio`** (make sure **"Also share tab/system audio"** is checked), **`MP3 File`**, or **`Microphone`**.
   - *Tip:* When **Auto DJ: ON** is active, the Beat Sync card acts as the audio input & BPM visualizer while the DJ Director drives the PAR light.
4. **Pick a Personality:**
   - **`Chill`** — Calm lounge/dinner vibes. Lower brightness, slow full-spectrum cool/emerald fades, gentle breathing, minimal flashes, no strobe.
   - **`Balanced`** — Best all-rounder. Smooth atmospheric intros, punchy groove beats, pre-drop blackouts, and selective white drop flashes.
   - **`Party`** — High-energy house party. Faster full-spectrum color accents, frequent snare/drop flashes, stronger bass punches, and short strobe bursts (if Strobe is toggled on).
   - **`Aggressive`** — Maximum club/EDM energy. Fastest color transitions, sharpest kick punches, frequent impact flashes, and punchy strobe bursts on drops & peaks.
5. **Choose your Color Palette:**
   - **`Automatic (Full-Spectrum Moods)`** *(default)* — Uses the full RGB spectrum tailored to each musical section (blues/teals/emeralds in quiet sections → cyans/greens/purples/golds in grooves → hot oranges/magentas/limes/reds in build-ups → full vivid festival colors on drops/peaks).
   - **`Full Spectrum (All Colors)`** — Cycles through all vivid rainbow colors across every state.
   - **`Cool`**, **`Warm`**, **`Purple / Magenta`**, or **`Custom Palette`** (reveals 3 color pickers).

### Director Effect Toggles
Every effect button toggles ON (blue) or OFF (dark):
- **`Bass Pulse`** — Punches brightness on every kick/groove beat.
- **`Impact Flash`** — Fires crisp white/bright flashes on drops and strong snares.
- **`Strobe`** — Off by default for safety. Toggle ON for short, controlled DMX CH 5 strobe bursts on drops, build-up climaxes, and heavy peaks (works in `Balanced`, `Party`, and `Aggressive`).
- **`Blackout`** — Enables intentional darkness: **pre-drop hard blackouts** right before drops, dramatic blackouts on breakdowns, and occasional pauses in quiet ambient sections.
- **`Breathing`** — Smooth slow breathing during `AMBIENT` and `BREAKDOWN`.
- **`Color Morph`** — Continuous smooth color transitions through the active palette.

### Recommended Presets
| Vibe | Personality | Palette | Effect Toggles |
| --- | --- | --- | --- |
| **Lounge / Chill** | `Chill` | `Automatic` or `Cool` | Breathing, Color Morph, Blackout (`Strobe` OFF) |
| **House Party** | `Party` | `Automatic` or `Full Spectrum` | Bass Pulse, Impact Flash, Blackout, Color Morph, Breathing |
| **Club / EDM Drop** | `Aggressive` | `Full Spectrum` | All ON (including **`Strobe`**) |

### Manual Override & Blackout Toggle
- **Instant Manual Override:** While Auto DJ is running, touching any **Brightness / R / G / B** slider or color swatch immediately switches to **Manual Override: ON** so you can take full control. Click **`Resume Auto DJ`** to fade smoothly back into automatic choreography.
- **Blackout Toggle:** Clicking **`Blackout`** at the top immediately kills the light (`Blackout: ON`, red) — overriding every effect and flash. Clicking it again restores your exact previous state.
- **Test Without Music:** Expand **Test Mode & Debug View** and click **`Full Song Demo`** (or any of the 8 individual sections) to watch the PAR light walk through Intro → Groove → Build-Up → Pre-Drop Blackout → Drop Flash → Peak → Breakdown → Outro while inspecting live telemetry (`Energy`, `Bass`, `Flux`, `Punch`, `Bright`, `Trend`, and transition reasons).

---

## Intelligent DJ Lighting Director Architecture

Implemented in `web/dj_director.js` as 6 cleanly separated components:

1. **`LightingSettings`** — Manages personalities (`chill`, `balanced`, `party`, `aggressive`), effect toggles, palette mode, manual override, emergency blackout, and advanced timing/sensitivity controls (saved in `localStorage`).
2. **`ColorPaletteManager`** — State-specific RGB palettes with gamma-corrected smooth interpolation and seeded deterministic PRNG (`mulberry32`) for controlled palette accents.
3. **`MusicStateAnalyzer`** — Consumes normalized audio features (`energy`, `bass`, `mid`, `high`, `flux`, `brightness`, `punch`, `beat`, `snare`, `hat`, `bpm`, `beatConfidence`) and runs a hysteresis-protected 6-state machine:
   - **`AMBIENT`** (5–20% brightness, deep blue/indigo/cyan breathing, occasional short blackouts)
   - **`GROOVE`** (20–50%, purple/magenta/cyan, beat-synced rhythmic pulses)
   - **`BUILD_UP`** (progressive brightness & pulse ramp, magenta/red/orange, pre-drop anticipation dip)
   - **`PEAK`** (65–100%, saturated red/violet/magenta, strong bass pulses, selective white impact flashes, optional short strobe bursts)
   - **`BREAKDOWN`** (rapid drop + contrast blackout, deep blue/purple, detects sudden energy drops and vocal/pad-only passages)
   - **`OUTRO`** (gradual fade down to atmospheric dark blue or blackout on sustained decline/silence)
4. **`EffectEngine`** — Executes all 9 reusable effects and resolves conflicts via strict priority:
   1. Emergency / Manual Blackout
   2. Manual User Override *(smooth blend on resume)*
   3. Impact Flash
   4. Strobe Burst *(disabled by default)*
   5. State Choreography / Intentional Blackout / Anticipation Dip
   6. Bass Pulse / Groove Pulse
   7. Background Breathing / Color Morph / Color Fade
5. **`LightingDirector`** — Orchestrates state transitions, anticipation/drop handling, and includes an 8-scenario **Test Mode** (`intro`, `groove`, `buildup`, `drop`, `peak`, `breakdown`, `quiet`, `outro` + **Full Song Demo**).
6. **`LightingOutputController`** — Throttles and emits final `(brightness, r, g, b, strobe)` frames through the existing WebSocket `:81` transport.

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
| `GET /api/dmx` | Returns current JSON state: `{"fx","sp","c":[...],"names":"..."}` |
| `POST /api/msg` | HTTP fallback for binary control protocol (`d=csv,bytes`) |
| `POST /api/ota` | Multipart firmware `.bin` upload & automatic reboot |
| `GET /api/wifi` | Returns current Wi-Fi mode (`STA`/`AP`), SSID, saved SSID, and IP |
| `GET /api/wifi/scan` | Scans nearby Wi-Fi networks (`[{"s","r","e"},...]`) |
| `POST /api/wifi` | Saves `ssid` + `pass` to NVS and reboots |
| `POST /api/wifi/reset` | Clears saved Wi-Fi credentials and reboots into AP mode |

### WebSocket Binary Protocol (Port 81, up to 3 concurrent clients)
| Opcode (`byte[0]`) | Payload | Action |
| --- | --- | --- |
| `1` | `[1, stopFx, ch1..ch8]` | Set DMX channels 1–8 (`stopFx=1` exits active effect) |
| `2` | `[2, mode, decay, glow]` | Start / configure legacy ESP32 Beat Mode (`mode 0..6`) |
| `3` | `[3, flags, strength, bass, mid, high]` | Stream legacy audio frame (`flags`: `1=kick`, `2=snare`, `4=hat`) |
| `4` | `[4, effectId, speed]` | Select built-in effect (`0=none`, `1..25=effects`, `speed 1..100`) |

---

## Troubleshooting

- **Webpage shows `HTTP` instead of `Live`:** WebSocket port `81` is reconnecting (check that your device and ESP32 are on the same Wi-Fi subnet). Control still works over HTTP fallback.
- **No audio captured in System / Tab Audio:** Make sure **"Also share tab audio"** / **"Also share system audio"** is toggled ON in the browser share dialog, and that the page is opened via `http://localhost:8080` (using `start-local-controller.command`).
- **Strobe never fires in Auto DJ Mode:** Strobe is disabled by default for safety. Toggle **Strobe** ON under **Director Effect Toggles** (and use `Balanced`, `Party`, or `Aggressive` personality).
- **Cannot reach `esp32-dmx.local`:** Check the IP address printed on Serial (`115200` baud) or in your router's DHCP table, or connect directly to the `ESP32-DMX` AP if Wi-Fi fails.
