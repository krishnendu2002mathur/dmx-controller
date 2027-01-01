# Changelog

All notable changes to the **ESP32 DMX512 Controller** are documented in this file.

Each release archives a standalone, OTA-ready firmware binary in [`firmware/`](firmware/) named `esp32-dmx-v<VERSION>.bin`.

---

## How to Revert to an Older Firmware

You can revert at any time in ~10 seconds without needing a USB cable:

1. Open the ESP32 DMX web controller (`http://esp32-dmx.local` or `http://localhost:8080`).
2. Expand **Firmware Update (OTA)** near the bottom of the page.
3. Drag & drop the older binary (for example, `firmware/esp32-dmx-v1.0.0.bin`) and click **Upload & Flash**.
4. Wait ~8 seconds for the ESP32 to reboot into the previous firmware.

*(Alternatively, flash via CLI: `curl -F "fw=@firmware/esp32-dmx-v1.0.0.bin" http://esp32-dmx.local/api/ota`, or restore the source code with `git checkout v1.0.0`.)*

## How to Cut a New Versioned Firmware Build

1. Update the semantic version number in [`VERSION`](VERSION) (e.g., `1.1.1` or `1.2.0`).
2. Set the same version in `web/index.html` (`PAGE_VER`, the version label and every `?v=`); a test checks this. Add a release entry to this `CHANGELOG.md`.
3. Run `pio run` (or `~/.platformio/penv/bin/pio run`). PlatformIO automatically embeds the version into firmware (`include/fw_version.h`) and archives the new binary to `firmware/esp32-dmx-v<VERSION>.bin`.

---

## [1.8.0] - 2026-12-28

**Firmware binary:** `firmware/esp32-dmx-v1.8.0.bin`

### Added
- **Follows the Spotify app.** `start-local-controller.command` now asks the Spotify app on the Mac which song is playing and where it is. No login. The page shows the song, finds its timed lyrics by itself and keeps them in time.
- **Knows the whole song.** The light plans ahead: build-up and a moment of darkness before a big drop, a strobe on it, and a new look for each part. Every chorus gets the same look (Auto Mix).
  - MP3 files are read completely when opened.
  - Spotify songs are learned while they play, and planned from the next play on. Up to 200 songs are remembered in the browser: loudness and bass over time, not the audio.
- **Trippy on repeating beats:** the longer the same beat pattern repeats, the further the light moves into five beat-locked looks (Swirl, Afterimage, Spiral, Phasing, Three against two). A fast "nananana" goes there at once. One slider sets how much, 0 turns it off. Kick Punch keeps your own color.
- **Lyrics & Voice** from 1.7.0 is back.
- **Fast DMX** (under Firmware Update, off by default): 125 light updates a second instead of 43.
- **Automatic rollback:** a new firmware that crashes in its first 15 seconds is replaced by the previous one.

### Changed
- **ESP32 uses both cores:** light messages have their own task on core 0, so loading the page or scanning Wi-Fi no longer holds up the light. DMX output has top priority on core 1.
- Each DMX frame is drawn right before it is sent. Before, it waited behind the previous frame, up to about 20 ms.
- The ESP32 keeps its own beat clock, so patterns stay on the beat through Wi-Fi hiccups.
- Firmware is compiled for speed (`-O2`). The browser no longer downloads a page it already has.
- Removed audio analysis code that nothing used any more.

### Protocol
- `[6, trip, build, msHi, msLo]`: trippiness, build-up to a drop (`255` = dark), time between beats.
- `[7, fast]`: DMX speed. `GET /api/dmx` also returns `hz` and `fast`.

---

## [1.7.0] - 2026-12-28 (withdrawn)

**Firmware binary:** `firmware/esp32-dmx-v1.7.0.bin`

Added a lyrics and voice light mode. Removed again the same day: the source and the light went back to 1.6.0.

---

## [1.6.0] - 2026-12-28

**Firmware binary:** `firmware/esp32-dmx-v1.6.0.bin`

### Removed
- **Auto DJ** (the DJ Lighting Director card, its settings, scene clusters and Test Mode) and the strobe flag it used in opcode `1`. Beat Sync, Auto Mix, effects and manual control work exactly as before.

### Changed
- The code Beat Sync needs moved to `web/music_mood.js` and `web/mel_analyzer.js`.

---

## [1.5.0] - 2026-12-28

**Firmware binary:** `firmware/esp32-dmx-v1.5.0.bin`

### Changed
- **Auto DJ's light show is rewritten** (`ShowEngine` in `web/dj_director.js`). The old one could strobe for most of a normal song with the color frozen, which looks dim because the light's own strobe is dark about 80% of the time.
  - Colors jump on the beat through the whole color wheel, and keep moving when there is no beat.
  - The light stays bright between beats. The only dark moments are a sudden sound drop (at most 2.5 s, 1.5 s if quieter music continues) and a short blackout before a drop.
  - Slow music gets slow color fades and soft breathing, with no strobe or flash.
  - Strobe comes in bursts of at most 2 s with a rest in between: at the drop, regularly in loud parts, and on fast "nananana" beats. The ESP32 makes the flashes, lit half the time at full power.
  - With no music source, the light fades slowly through bright colors.
- The Flicker slider no longer affects Auto DJ. Use its Strobe button.
- A fast roll in Beat Sync flashes for at most 3 s, then needs a 5 s pause, so busy songs don't set it off nonstop.

### Fixed
- Two open controller pages no longer fight over the light. The page used last is in control, and the others say so.
- The page warns when its version differs from the ESP32's, and no longer mixes with scripts the browser cached earlier.

### Protocol
- Channel message (opcode `1`): the second byte is now flags, `1` = stop effect, `2` = strobe.
- New WebSocket message `[5]`: take control of the light. The ESP32 sends `[5]` to a page whose messages it is ignoring.

---

## [1.4.0] - 2026-12-28

**Firmware binary:** `firmware/esp32-dmx-v1.4.0.bin`

### Removed
- **Beat Pattern** and "same beat, same color" from 1.3.0. Colors change with the beat again, in Beat Sync, Auto Mix and Auto DJ.

### Added
- **Nonstop flash on fast beats:** a fast repeated beat ("nananana") holds one color and flashes until it ends, at most 8 s. Works in Auto Mix and Party, and in Auto DJ when its Strobe toggle is on.
- Auto DJ says why the light isn't moving: no music source, light held by Manual Override, or intensity set very low.

### Fixed
- **Auto DJ dim or stuck light:**
  - Calm parts were 5-20% bright with dark colors. They now glow at about 20-50% with full-strength colors.
  - Moving Brightness or Flicker no longer freezes the light. Brightness sets the show's intensity and Flicker adds flicker. Picking a color still holds the light until **Resume Auto DJ**.
  - Auto DJ no longer overwrites your own color and brightness. They come back when it turns off, when an effect starts, and after a page reload.
  - With no music source, the light stays on your own color instead of a dim glow.

---

## [1.3.0] - 2026-12-28

**Firmware binary:** `firmware/esp32-dmx-v1.3.0.bin`

### Added
- **Beat Pattern** in Beat Sync > Light Reaction: each repeating beat sound keeps its own color, so kick/snare/kick/snare (`ABAB`) shows red, green, red, green. Patterns of 1 to 8 beats are recognized and shown on the Beat Sync card. **Auto Mix** also uses it while a pattern repeats. Runs in the browser (`web/beat_pattern.js`).
- **Same beat again and again:** after 8 identical beats, Beat Pattern and Auto Mix hold one color and strobe on every beat. Auto DJ does the same when its Strobe toggle is on.
- **Sudden drop blackout:** when the sound falls by 80% or more, the light goes completely dark until it returns (at most 4 s if quiet music continues). Works in Beat Sync, and in Auto DJ when its Blackout toggle is on.

### Changed
- **Bigger strobe:** beat strobe bursts last 320 ms instead of 130 ms and run at full brightness. Auto DJ bursts are about 1.8x longer, also at full brightness.
- Slow-beat detection ignores hi-hats, and a strong beat is no longer mistaken for a slow part.

### Protocol
- Audio frame (opcode `3`) flag `8` requests a strobe burst.

---

## [1.2.0] - 2026-12-28

**Firmware binary:** `firmware/esp32-dmx-v1.2.0.bin`

### Added
- **Auto Mix** in Beat Sync > Light Reaction (default for new browsers): rotates through all 7 beat modes to suit the music, changing about every 16 beats and at section changes, with colors from the whole spectrum.

### Changed
- **Slow beats get slow effects:** when the beat slows down, stops, or the music goes quiet, Beat Sync switches to long fades with no strobe or snare flash. This applies to every Light Reaction mode. Auto DJ also blocks strobe, softens pulses and slows its color changes.

---

## [1.1.1] - 2026-12-28

**Firmware binary:** `firmware/esp32-dmx-v1.1.1.bin`

### Fixed
- **DJ Director beat rate:** now measured in real events per second, independent of frame rate. It previously stayed near 0.07 at 120 BPM while the state rules needed 0.22–0.30, so several transitions could never trigger from live audio. Beat Lock's predicted beats no longer count as rhythm. This affects all engine modes, including `Classic FSM`.
- **Blackout** keeps the audio source running, so turning it off resumes Auto DJ or Beat Sync without re-sharing the tab. MP3 playback now continues during a blackout.
- **Saved color scenes** now hold while Auto DJ is on (as Manual Override; click `Resume Auto DJ` to return) and also clear an active blackout.
- **Ambient blackouts** are rolled once per 11 s window instead of on every frame, so each personality's blackout chance takes effect.

### Added
- Regression tests for the director: `node --test test/director.test.js`.

---

## [1.1.0] - 2026-12-28

**Firmware binary:** `firmware/esp32-dmx-v1.1.0.bin`

### Added
- **Oculizer-Inspired Browser Audio & ML Scene Engine (`web/oculizer_engine.js`):**
  - **24-Band Mel-Scaled FFT Filterbank** (40 Hz – 14 kHz, HTK Mel scale) computed live from a 2048-point FFT `AnalyserNode` synced with the background-safe `AudioWorklet` audio clock.
  - **Rich Spectral Feature Extraction:** 8-coefficient MFCCs (DCT-II of log-Mel energies), Spectral Centroid, 85% Spectral Rolloff, Mel Spectral Flux, Spectral Flatness (tonal vs. percussive/noisy separation), and 5-band spectral energy ratios.
  - **Online PCA (2D Projection) + Adaptive K-Means Scene Clustering:** Learns and clusters incoming music into `K` configurable lighting scenes (`3–8`, default `5`), pre-seeded with acoustic archetypes (`Deep Ambient`, `Warm Vocal`, `Driving Groove`, `Bright Synth`, `Heavy Drop`) so it works immediately on beat 1 while continuously adapting to the song.
  - **K-Means++ Re-Clustering & Reset Controls:** Run full K-Means++ over the rolling song acoustic buffer on demand to cleanly separate verses, choruses, breakdowns, and drops, or reset to default archetypes.
- **3 DJ Director Operating Modes:**
  - `Hybrid (FSM + Oculizer)` *(default)*: Combines the 6-state musical FSM (pre-drop blackouts, drops, breakdowns) with Oculizer's Mel-FFT features and adaptive K-Means scene cluster palettes.
  - `Pure Oculizer (Mel + K-Means)`: Lighting driven directly by learned K-Means scene clusters and continuous Mel-spectral reactivity.
  - `Classic FSM`: Preserves the exact original `v1.0.0` 6-state DJ Director behavior.
- **New Live Visualizers in Web UI:**
  - Toggleable **24-Band Mel FFT** / **4-Band Beats** visualizer with live spectral centroid indicator.
  - Live **2D PCA Scene Cluster Map** showing rolling acoustic points, cluster centroids, active cluster tag + confidence, and live audio cursor.
  - Upgraded **Test Mode** simulator with synthetic Mel/spectral/MFCC signatures so Oculizer clustering can be tested without live audio.
- **Firmware Versioning & Automated Archiving:**
  - Added `VERSION` file, `tools/release_firmware.py` PlatformIO pre/post build script, `FW_VERSION` reporting via Serial & `/api/dmx`, and version badge in the web UI header & OTA card.

---

## [1.0.0] - 2026-12-27

**Firmware binary:** `firmware/esp32-dmx-v1.0.0.bin` · **Git tag:** `v1.0.0`

### Baseline Features
- ESP32 + MAX485 hardware DMX512-A output (`UART2`, ~40 Hz) with 25 built-in ESP32 effects and smooth crossfades.
- Browser-side 4-band `AudioWorklet` Beat Sync (Kick, Snare, Hi-Hat, Mid) with BPM detection and Beat Lock.
- Intelligent DJ Lighting Director (`web/dj_director.js`) with 6-state FSM (`AMBIENT`, `GROOVE`, `BUILD_UP`, `PEAK`, `BREAKDOWN`, `OUTRO`), 9 prioritized effects, 4 personalities, 5 palette modes, Manual Override, Blackout toggle, and 8-scenario Test Mode.
- Low-latency binary WebSocket (`:81`) + HTTP (`:80`) with CORS, Wi-Fi Manager, mDNS (`esp32-dmx.local`), NVS state persistence, and Web OTA updates.
