// DMX output for chips without a second core (ESP8266 / ESP-01S). poll() is called about once a millisecond and
// never waits: it tops up the UART, and when a frame is out it starts the next one - exactly on a hit if one is due.
// Same behaviour as dmxTxTask() on the ESP32. Hw is the UART, so test/dmx_pump_test.cpp can run it on a computer.
#pragma once
#include <stddef.h>
#include <stdint.h>

template <class Hw>
class DmxPump {
 public:
  static constexpr size_t SLOTS_STD = 512, SLOTS_FAST = 128;
  static constexpr uint32_t STD_MS = 23, FAST_MS = 8;
  uint8_t frame[1 + SLOTS_STD] = {0};

  // untilHit(now): ms to the next hit or -1.  build(now, fast, frame): fills in the channels.
  template <class UntilHit, class Build>
  void poll(uint32_t now, bool fast, UntilHit untilHit, Build build) {
    if (pos_ < len_) { fill(); return; }
    if (Hw::used()) return;
    if (holding_) {
      if (int32_t(now - holdEnd_) < 0) return;
      holding_ = false;
    } else {
      if (fast && now - start_ < FAST_MS) return;
      const int32_t next = untilHit(now);
      if (next > 0 && uint32_t(next) <= (fast ? FAST_MS : STD_MS)) { holding_ = true; holdEnd_ = now + uint32_t(next); return; }
    }
    start_ = now;
    build(now, fast, frame);
    Hw::startFrame();  // break + mark
    pos_ = 0;
    len_ = 1 + (fast ? SLOTS_FAST : SLOTS_STD);
    fill();
  }

 private:
  size_t pos_ = 0, len_ = 0;
  uint32_t start_ = 0, holdEnd_ = 0;
  bool holding_ = false;
  void fill() { while (pos_ < len_ && Hw::used() < 126) Hw::put(frame[pos_++]); }
};
