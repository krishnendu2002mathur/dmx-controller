// ESP-01S (ESP8266, 1 MB flash): stands in for the ESP32 parts that main.cpp uses, so both boards share the rest.
#pragma once
#include <Arduino.h>
#include <EEPROM.h>
#include <ESP8266WebServer.h>
#include <ESP8266WiFi.h>
#include <ESP8266mDNS.h>
#include <Hash.h>
#include <Updater.h>
#include <base64.h>
#include <coredecls.h>
#include <esp8266_peri.h>
#include "dmx_pump.h"
extern "C" {
#include <osapi.h>
#include <user_interface.h>
}

using WebServer = ESP8266WebServer;
using NetworkClient = WiFiClient;
using NetworkServer = WiFiServer;

// One core: shared data only has to be safe from the DMX timer
#define portENTER_CRITICAL(m) noInterrupts()
#define portEXIT_CRITICAL(m) interrupts()

// Settings survive power loss in one flash sector, with the same calls as the ESP32's Preferences
class Preferences {
  struct Store {
    uint32_t magic;
    uint8_t hasWifi, hasDmx;
    char ssid[33], pass[65];
    uint8_t ch[8], ui[8], fx, sp, fast;
    uint32_t crc;
  };
  static constexpr uint32_t MAGIC = 0x444D5831;  // "DMX1"
  Store s_;
  bool wifi_ = false, dirty_ = false;

  static uint32_t sum(const Store &s) { return crc32(&s, offsetof(Store, crc)); }
  uint8_t *at(const char *k, size_t &n) {
    if (!strcmp(k, "ch")) { n = sizeof(s_.ch); return s_.ch; }
    if (!strcmp(k, "ui")) { n = sizeof(s_.ui); return s_.ui; }
    n = 1;
    return !strcmp(k, "fx") ? &s_.fx : !strcmp(k, "sp") ? &s_.sp : !strcmp(k, "fast") ? &s_.fast : nullptr;
  }

 public:
  bool begin(const char *name, bool readOnly) {
    wifi_ = !strcmp(name, "wifi");
    dirty_ = false;
    EEPROM.begin(sizeof(Store));
    EEPROM.get(0, s_);
    if (s_.magic != MAGIC || s_.crc != sum(s_)) { memset(&s_, 0, sizeof(s_)); s_.magic = MAGIC; }
    if (readOnly && !(wifi_ ? s_.hasWifi : s_.hasDmx)) { EEPROM.end(); return false; }
    return true;
  }
  void end() {
    if (dirty_) {
      (wifi_ ? s_.hasWifi : s_.hasDmx) = 1;
      s_.crc = sum(s_);
      EEPROM.put(0, s_);
    }
    EEPROM.end();  // writes only if something changed
    dirty_ = false;
  }
  void clear() {
    if (wifi_) { memset(s_.ssid, 0, sizeof(s_.ssid)); memset(s_.pass, 0, sizeof(s_.pass)); }
    dirty_ = true;
  }
  size_t getString(const char *k, char *out, size_t max) {
    if (!wifi_ || !max) return 0;
    strlcpy(out, !strcmp(k, "ssid") ? s_.ssid : s_.pass, max);
    return strlen(out);
  }
  void putString(const char *k, const String &v) {
    if (!strcmp(k, "ssid")) strlcpy(s_.ssid, v.c_str(), sizeof(s_.ssid));
    else strlcpy(s_.pass, v.c_str(), sizeof(s_.pass));
    dirty_ = true;
  }
  size_t getBytesLength(const char *k) { size_t n; return at(k, n) ? n : 0; }
  void getBytes(const char *k, void *out, size_t max) { size_t n; const uint8_t *p = at(k, n); if (p) memcpy(out, p, n < max ? n : max); }
  void putBytes(const char *k, const void *in, size_t len) { size_t n; uint8_t *p = at(k, n); if (p) memcpy(p, in, len < n ? len : n); dirty_ = true; }
  uint8_t getUChar(const char *k, uint8_t) { size_t n; const uint8_t *p = at(k, n); return p ? *p : 0; }
  void putUChar(const char *k, uint8_t v) { size_t n; uint8_t *p = at(k, n); if (p) *p = v; dirty_ = true; }
};

// UART1 can only send, and only on GPIO2 - just what DMX needs
struct DmxUart {
  static void begin() { Serial1.begin(250000, SERIAL_8N2); }
  static uint32_t used() { return (U1S >> USTXC) & 0xFF; }
  static void put(uint8_t b) { U1F = b; }
  static void startFrame() {
    delayMicroseconds(50);  // the last byte has left the FIFO but may still be on the wire
    U1C0 |= (1 << UCBRK);   // break (>=88us), then mark (>=8us)
    delayMicroseconds(110);
    U1C0 &= ~(1 << UCBRK);
    delayMicroseconds(16);
  }
};
