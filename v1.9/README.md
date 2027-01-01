# DMX controller v1.9

One code base, two boards. Effects, Beat Sync, web page, settings and protocol are the same on both.

| | ESP32 | ESP-01S |
|---|---|---|
| Build | `pio run -e esp32dev` | `pio run -e esp01s` |
| Result | `../firmware/esp32-dmx-v1.9.0.bin` | `../firmware/esp01s-dmx-v1.9.0.bin` |
| MAX485 DI | GPIO17 | **GPIO2** |
| MAX485 DE + RE | GPIO4 (or 3.3V) | **3.3V** (always sending) |
| MAX485 VCC / GND | 5V / GND | 5V / GND (shared with the ESP-01S) |

The PlatformIO compiler for the ESP-01S is Intel-only on a Mac. On Apple chips it needs Rosetta or a Linux container.

## ESP-01S

- Power it with **3.3 V, 300 mA or more**. 5 V destroys it, and the 3.3 V pin of many USB adapters is too weak.
- First upload: USB-serial adapter at 3.3 V, TX to RX, RX to TX, **GPIO0 to GND while it powers up**, then
  `pio run -e esp01s -t upload --upload-port /dev/cu.usbserial-XXXX`. Take GPIO0 off GND and power it again.
- It starts as Wi-Fi `ESP32-DMX` (password `12345678`). Open http://192.168.4.1 and enter your Wi-Fi. Later updates work from the web page.
- It uses the same name as the ESP32 (`esp32-dmx.local`), so don't run both in one Wi-Fi under that name; use the IP address.
- Different inside: one core, so DMX is sent from a 1 ms timer (`include/dmx_pump.h`). The ESP8266 cannot go back to the
  previous firmware by itself after a crash, as the ESP32 can.

## Tests

`node --test test/sync.test.js`, and the two `test/*_test.cpp` files (the command is in their first line).
