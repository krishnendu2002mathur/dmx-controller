# Changelog

All notable changes to the **ESP32 DMX512 Controller & Intelligent DJ Lighting Director** are documented in this file.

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
2. Add a release entry to this `CHANGELOG.md`.
3. Run `pio run` (or `~/.platformio/penv/bin/pio run`). PlatformIO automatically embeds the version into firmware (`include/fw_version.h`) and archives the new binary to `firmware/esp32-dmx-v<VERSION>.bin`.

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
