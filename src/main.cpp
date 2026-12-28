#include <Arduino.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <SHA1Builder.h>
#include <Update.h>
#include <WebServer.h>
#include <WiFi.h>
#include <base64.h>
#include <driver/uart.h>
#include <rom/ets_sys.h>
#include "fw_version.h"
#include "web_ui.h"

// ===================== Hardware (MAX485) =====================
// VCC->5V, GND->GND, DI->GPIO17, DE+RE->GPIO4 (or 3.3V), RO->NC
constexpr int DMX_TX_PIN = 17;
constexpr int DMX_EN_PIN = 4;
constexpr uart_port_t DMX_UART = UART_NUM_2;

// CH1 Brightness, CH2 R, CH3 G, CH4 B, CH5 Flicker/Strobe, CH6-8 Aux
constexpr int NUM_CH = 8;
constexpr uint16_t STROBE_MS = 320;  // length of one beat strobe burst
constexpr uint16_t FADE_MS = 450;  // crossfade when switching effects

constexpr const char *AP_SSID = "ESP32-DMX";
constexpr const char *AP_PASS = "12345678";
constexpr const char *MDNS_HOST = "esp32-dmx";

// ===================== Effects =====================
// Order must match EFFECT_NAMES. The web UI reads names from /api/dmx.
enum EffectId : uint8_t {
  EFF_NONE, EFF_RAINBOW, EFF_FADE, EFF_PULSE, EFF_OCEAN, EFF_AURORA, EFF_SUNSET,
  EFF_SUNRISE, EFF_WARM, EFF_CANDLE, EFF_PARTY, EFF_DISCO, EFF_CLUB, EFF_STROBE,
  EFF_POLICE, EFF_CYBER, EFF_SPARKLE, EFF_HEARTBEAT, EFF_FIRE, EFF_LAVA,
  EFF_LIGHTNING, EFF_ICE, EFF_MATRIX, EFF_RASTA, EFF_HALLOWEEN, EFF_XMAS,
  EFF_BEAT  // audio-reactive mode driven by the browser (always last)
};
static const char *const EFFECT_NAMES[] = {
  "none", "rainbow", "fade", "pulse", "ocean", "aurora", "sunset",
  "sunrise", "warm", "candle", "party", "disco", "club", "strobe",
  "police", "cyber", "sparkle", "heartbeat", "fire", "lava",
  "lightning", "ice", "matrix", "rasta", "halloween", "xmas",
  "beat"
};
constexpr uint8_t EFFECT_COUNT = sizeof(EFFECT_NAMES) / sizeof(EFFECT_NAMES[0]);
static_assert(EFFECT_COUNT == EFF_BEAT + 1, "EFFECT_NAMES out of sync");

// Beat modes (must match <select id="bm"> values in web/index.html)
enum BeatMode : uint8_t { BM_JUMP, BM_RANDOM, BM_PUNCH, BM_STROBE, BM_WARMCOOL, BM_SPECTRUM, BM_GROOVE };

struct BeatIn {
  uint8_t mode = BM_JUMP, decay = 35, glow = 30;    // decay 0..100, glow 0..255
  uint8_t str = 0, bass = 0, mid = 0, high = 0;     // latest audio frame
  uint16_t kSeq = 0, sSeq = 0, hSeq = 0, tSeq = 0;  // kick / snare / hat / strobe event counters
  uint32_t lastMs = 0;                              // last audio frame time
};

// ===================== Shared State =====================
static Preferences prefs;
static WebServer server(80);
static NetworkServer wsServer(81);
static portMUX_TYPE dmxMux = portMUX_INITIALIZER_UNLOCKED;

static uint8_t chVal[NUM_CH] = {255, 255, 255, 255, 0, 0, 0, 0};
static EffectId activeEff = EFF_NONE;
static uint8_t effSpeed = 50;
static BeatIn beat;
static volatile bool otaBusy = false;
static volatile bool stateDirty = false;
static volatile uint32_t lastChangeMs = 0;

static char savedSsid[33] = {0};
static char savedPass[65] = {0};
static bool staConnected = false;

// ===================== Color Helpers =====================
static const uint8_t PAL8[8][3] = {
  {255, 0, 0}, {0, 255, 40}, {0, 60, 255}, {255, 200, 0},
  {255, 0, 170}, {0, 230, 255}, {255, 70, 0}, {150, 0, 255}
};

// Smooth 0..255 -> 0..255 -> 0 S-curve wave, integer only
static uint8_t wave8(uint8_t x) {
  uint8_t h = (x < 128) ? x : (255 - x);
  if (h < 64) return uint8_t((h * h) >> 5);
  uint8_t k = 127 - h;
  return uint8_t(255 - ((k * k) >> 5));
}

static inline uint8_t scale8(uint8_t v, uint8_t s) { return uint8_t((uint16_t(v) * s + 255) >> 8); }
static inline uint8_t lerp8(uint8_t a, uint8_t b, uint8_t t) { return uint8_t(a + ((int(b) - a) * t) / 255); }

static void hsv2rgb(uint16_t hDeg, uint8_t s, uint8_t v, uint8_t &r, uint8_t &g, uint8_t &b) {
  uint16_t h = hDeg % 360;
  uint8_t reg = h / 60, rem = (h % 60) * 255 / 60;
  uint8_t p = scale8(v, 255 - s);
  uint8_t q = scale8(v, 255 - scale8(s, rem));
  uint8_t t = scale8(v, 255 - scale8(s, 255 - rem));
  switch (reg) {
    case 0: r = v; g = t; b = p; break;
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    default: r = v; g = p; b = q; break;
  }
}

// Blend through a palette; pos is in 1/256 steps between entries (wraps)
static void palMix(const uint8_t pal[][3], uint8_t n, uint16_t pos, uint8_t &r, uint8_t &g, uint8_t &b) {
  uint8_t i1 = (pos >> 8) % n, i2 = (i1 + 1) % n, t = pos & 0xFF;
  r = lerp8(pal[i1][0], pal[i2][0], t);
  g = lerp8(pal[i1][1], pal[i2][1], t);
  b = lerp8(pal[i1][2], pal[i2][2], t);
}

static void jsonEsc(const char *src, char *dst, size_t max) {
  size_t o = 0;
  for (size_t i = 0; src[i] && o + 2 < max; i++) {
    uint8_t c = uint8_t(src[i]);
    if (c == '"' || c == '\\') { dst[o++] = '\\'; dst[o++] = char(c); }
    else if (c >= 0x20) dst[o++] = char(c);
  }
  dst[o] = 0;
}

// ===================== Effect Engine =====================
// ms = real time, t = speed-scaled time (speed 50 == real time, smooth when speed changes)
static void renderEffect(EffectId eff, uint8_t sp, uint32_t ms, uint32_t t,
                         const uint8_t in[NUM_CH], uint8_t out[NUM_CH]) {
  static const uint8_t AURORA[3][3]  = {{0, 255, 100}, {0, 170, 255}, {130, 0, 255}};
  static const uint8_t CYBER[3][3]   = {{255, 0, 170}, {0, 235, 255}, {120, 0, 255}};
  static const uint8_t SUNSET[3][3]  = {{255, 30, 110}, {255, 90, 0}, {255, 180, 40}};
  static const uint8_t SUNRISE[4][3] = {{50, 0, 10}, {255, 35, 0}, {255, 130, 25}, {255, 215, 160}};
  static const uint8_t RASTA[3][3]   = {{255, 0, 0}, {255, 190, 0}, {0, 255, 30}};
  static const uint8_t LAVA[2][3]    = {{180, 8, 0}, {255, 90, 0}};
  static const uint8_t OCEAN[2][3]   = {{0, 30, 220}, {0, 230, 180}};
  static const uint8_t ICE[3][3]     = {{0, 80, 255}, {120, 210, 255}, {230, 245, 255}};
  static const uint8_t SPOOKY[2][3]  = {{255, 60, 0}, {120, 0, 255}};
  static const uint8_t XMAS[2][3]    = {{255, 0, 0}, {0, 255, 20}};

  static uint32_t lastStep = 0, boltEnd = 0, nextBolt = 0, glintEnd = 0, discoK = UINT32_MAX;
  static uint8_t noise = 200, discoIdx = 0;

  memcpy(out, in, NUM_CH);
  if (eff == EFF_NONE || eff >= EFF_BEAT) return;

  const uint16_t s = sp ? sp : 1;
  uint8_t r = in[1], g = in[2], b = in[3];

  switch (eff) {
    // ---------- Chill ----------
    case EFF_RAINBOW: hsv2rgb((t / 16) % 360, 255, 255, r, g, b); break;
    case EFF_FADE:    hsv2rgb((t / 50) % 360, 255, 255, r, g, b); break;
    case EFF_PULSE: {  // "Breathe" on the chosen color
      uint8_t w = wave8(uint8_t(t / 12));
      uint8_t lv = uint8_t(12 + scale8(scale8(w, w), 243));
      if (!r && !g && !b) r = g = b = 255;
      r = scale8(r, lv); g = scale8(g, lv); b = scale8(b, lv);
      break;
    }
    case EFF_OCEAN: {
      uint8_t w = wave8(uint8_t(t / 14));
      r = lerp8(OCEAN[0][0], OCEAN[1][0], w); g = lerp8(OCEAN[0][1], OCEAN[1][1], w); b = lerp8(OCEAN[0][2], OCEAN[1][2], w);
      break;
    }
    case EFF_AURORA:  palMix(AURORA, 3, (t / 12) % 768, r, g, b); break;
    case EFF_SUNSET:  palMix(SUNSET, 3, (t / 18) % 768, r, g, b); break;
    case EFF_SUNRISE: {  // slow rise then set (~80 s cycle at speed 50)
      uint32_t p = t % 80000, tri = p < 40000 ? p : 80000 - p;
      palMix(SUNRISE, 4, uint16_t(tri * 767 / 40000), r, g, b);
      break;
    }
    case EFF_WARM: r = 255; g = 150; b = 55; break;
    case EFF_CANDLE:
      if (ms - lastStep >= 4500UL / (s < 12 ? 12 : s)) { lastStep = ms; noise = uint8_t((noise * 5 + random(150, 256) * 3) >> 3); }
      r = noise; g = scale8(noise, 135); b = scale8(noise, 22);
      break;

    // ---------- Party ----------
    case EFF_PARTY: { uint8_t i = (t / 600) & 7; r = PAL8[i][0]; g = PAL8[i][1]; b = PAL8[i][2]; break; }
    case EFF_DISCO: {
      uint32_t k = t / 420;
      if (k != discoK) { discoK = k; uint8_t n; do n = random(8); while (n == discoIdx); discoIdx = n; }
      r = PAL8[discoIdx][0]; g = PAL8[discoIdx][1]; b = PAL8[discoIdx][2];
      out[4] = uint8_t(110 + s);
      break;
    }
    case EFF_CLUB: {  // software rainbow strobe: each flash a new hue
      constexpr uint32_t PER = 240;
      uint32_t k = t / PER;
      if ((t % PER) < PER * 35 / 100) hsv2rgb((k * 137) % 360, 255, 255, r, g, b);
      else r = g = b = 0;
      break;
    }
    case EFF_STROBE:
      if (!r && !g && !b) r = g = b = 255;
      out[4] = uint8_t(map(s, 1, 100, 35, 255));
      break;
    case EFF_POLICE: {
      constexpr uint32_t CYC = 560;
      uint32_t ph = t % CYC, half = CYC / 2;
      bool first = ph < half;
      uint32_t sub = ((first ? ph : ph - half) * 4) / half;
      bool on = (sub == 0 || sub == 2);
      r = (first && on) ? 255 : 0; g = 0; b = (!first && on) ? 255 : 0;
      break;
    }
    case EFF_CYBER: palMix(CYBER, 3, (t / 7) % 768, r, g, b); break;
    case EFF_SPARKLE:
      if (!r && !g && !b) { r = 0; g = 40; b = 255; }
      if (ms >= glintEnd && random(1000) < s * 2) glintEnd = ms + 45;
      if (ms < glintEnd) r = g = b = 255;
      else { r = scale8(r, 90); g = scale8(g, 90); b = scale8(b, 90); }
      break;
    case EFF_HEARTBEAT: {
      uint32_t p = (t % 1100) * 100 / 1100;
      uint8_t lv = 14;
      if (p < 14) lv = uint8_t(14 + scale8(wave8(uint8_t(p * 18)), 241));
      else if (p >= 22 && p < 36) lv = uint8_t(14 + scale8(wave8(uint8_t((p - 22) * 18)), 170));
      r = lv; g = 0; b = scale8(lv, 12);
      break;
    }

    // ---------- Nature ----------
    case EFF_FIRE:
      if (ms - lastStep >= 3500UL / (s < 12 ? 12 : s)) { lastStep = ms; noise = uint8_t((noise * 3 + random(85, 256) * 5) >> 3); }
      r = noise; g = scale8(noise, uint8_t(random(50, 110))); b = noise > 225 ? noise - 225 : 0;
      break;
    case EFF_LAVA: palMix(LAVA, 2, (t / 8) % 512, r, g, b); break;
    case EFF_LIGHTNING:
      if (ms >= nextBolt) {
        boltEnd = ms + uint32_t(random(120, 380));
        nextBolt = ms + uint32_t(random(1200, 4500)) * 50 / (s < 10 ? 10 : s);
      }
      if (ms < boltEnd && random(100) < 60) { r = g = b = 255; }
      else { r = 0; g = 6; b = 26; }
      break;
    case EFF_ICE: {
      if (ms - lastStep >= 70) { lastStep = ms; noise = uint8_t(random(175, 256)); }
      palMix(ICE, 3, (t / 9) % 768, r, g, b);
      r = scale8(r, noise); g = scale8(g, noise); b = scale8(b, noise);
      break;
    }
    case EFF_MATRIX:
      if (ms - lastStep >= 2600UL / (s < 10 ? 10 : s)) { lastStep = ms; noise = uint8_t((noise + random(15, 256)) >> 1); }
      r = 0; g = noise; b = noise >> 4;
      break;

    // ---------- Holiday ----------
    case EFF_RASTA:     palMix(RASTA, 3, (t / 11) % 768, r, g, b); break;
    case EFF_HALLOWEEN: palMix(SPOOKY, 2, (t / 10) % 512, r, g, b);
      if (random(1000) < 4) r = g = b = 0;  // spooky flicker
      break;
    case EFF_XMAS:
      palMix(XMAS, 2, (t / 9) % 512, r, g, b);
      if (ms >= glintEnd && random(1000) < 6) glintEnd = ms + 50;
      if (ms < glintEnd) r = g = b = 255;
      break;
    default: break;
  }
  out[1] = r; out[2] = g; out[3] = b;
}

// ===================== Beat Engine (runs at DMX frame rate) =====================
// The browser only sends tiny audio frames (events + band levels); all smoothing,
// decay and color logic runs here so the light is smooth regardless of Wi-Fi jitter.
static void renderBeat(const BeatIn &bi, uint32_t ms, const uint8_t in[NUM_CH], uint8_t out[NUM_CH]) {
  static uint16_t sk, ss, sh, stq;
  static bool init = false;
  static float env = 0, flash = 0, hue = 0, hueVel = 25;
  static uint8_t ci = 0, warm = 0;
  static uint32_t lastMs = 0, strobeEnd = 0;

  if (!init) { sk = bi.kSeq; ss = bi.sSeq; sh = bi.hSeq; stq = bi.tSeq; init = true; }
  float dt = lastMs ? float(ms - lastMs) : 25.f;
  if (dt > 100.f) dt = 100.f;
  lastMs = ms;

  const bool kick = bi.kSeq != sk, snare = bi.sSeq != ss, hat = bi.hSeq != sh;
  if (bi.tSeq != stq) { stq = bi.tSeq; strobeEnd = ms + STROBE_MS; }  // requested by the browser
  sk = bi.kSeq; ss = bi.sSeq; sh = bi.hSeq;

  const bool stale = (ms - bi.lastMs) > 2000;
  const float fb = stale ? 0 : bi.bass / 255.f, fm = stale ? 0 : bi.mid / 255.f, fh = stale ? 0 : bi.high / 255.f;
  const float st = bi.str / 255.f, hitLv = 0.55f + 0.45f * st;
  const float glow = bi.glow / 255.f;

  float k = dt / (70.f + bi.decay * 9.f);  // decay 70..970 ms
  env *= 1.f - (k > 1.f ? 1.f : k);
  float kf = dt / 55.f;
  flash *= 1.f - (kf > 1.f ? 1.f : kf);

  uint8_t r = in[1], g = in[2], b = in[3];
  float lvl;
  bool useBass = false;

  switch (bi.mode) {
    case BM_RANDOM:
      if (kick) { uint8_t n; do n = random(8); while (n == ci); ci = n; env = hitLv; }
      r = PAL8[ci][0]; g = PAL8[ci][1]; b = PAL8[ci][2];
      break;
    case BM_PUNCH:
      if (kick) env = hitLv;
      if (!r && !g && !b) r = g = b = 255;
      useBass = true;
      break;
    case BM_STROBE:
      if (kick) { ci = (ci + 1) & 7; env = hitLv; if (bi.str > 200) strobeEnd = ms + STROBE_MS; }
      if (snare) flash = 1.f;
      r = PAL8[ci][0]; g = PAL8[ci][1]; b = PAL8[ci][2];
      break;
    case BM_WARMCOOL:
      if (kick) { warm ^= 1; env = hitLv; }
      if (warm) { r = 255; g = 70; b = 0; } else { r = 0; g = 150; b = 255; }
      break;
    case BM_SPECTRUM:
      if (kick) env = hitLv * 0.6f;
      r = uint8_t(fb * fb * 255); g = uint8_t(fm * fm * 255); b = uint8_t(fh * fh * 255);
      useBass = true;
      break;
    case BM_GROOVE:
      if (kick) { hueVel += 70.f + 110.f * st; env = hitLv; }
      if (hat) hue += 6.f;
      hueVel += (25.f - hueVel) * (dt / 700.f);
      hue += hueVel * dt / 1000.f;
      if (hue >= 360.f) hue -= 360.f;
      hsv2rgb(uint16_t(hue), 255, 255, r, g, b);
      useBass = true;
      break;
    case BM_JUMP:
    default:
      if (kick) { ci = (ci + 1) & 7; env = hitLv; }
      r = PAL8[ci][0]; g = PAL8[ci][1]; b = PAL8[ci][2];
      break;
  }

  float e = env;
  if (useBass) { float bb = fb * fb; if (bi.mode == BM_SPECTRUM) bb = fb > fm ? (fb > fh ? fb : fh) : (fm > fh ? fm : fh); if (bb > e) e = bb; }
  lvl = glow + (1.f - glow) * e;
  if (lvl > 1.f) lvl = 1.f;

  if (flash > 0.02f) {  // snare flash toward white
    uint8_t f = uint8_t(flash * 255);
    r = lerp8(r, 255, f); g = lerp8(g, 255, f); b = lerp8(b, 255, f);
    if (lvl < flash) lvl = flash;
  }

  const bool strobing = ms < strobeEnd && in[0] > 0;  // never during a blackout
  if (strobing) lvl = 1.f;                            // strobe at full power
  out[0] = uint8_t(in[0] * lvl);
  out[1] = r; out[2] = g; out[3] = b;
  out[4] = strobing ? 200 : 0;
  out[5] = in[5]; out[6] = in[6]; out[7] = in[7];
}

// ===================== DMX512 TX Task =====================
static void dmxTxTask(void *) {
  uint8_t frame[1 + 512] = {0};
  uint8_t inCh[NUM_CH], out[NUM_CH], lastOut[NUM_CH] = {0}, fadeFrom[NUM_CH] = {0};
  EffectId prevEff = EFF_NONE;
  uint32_t fadeT0 = 0, lastMs = millis();
  bool fading = false;
  uint64_t phase = 0;  // speed-scaled time accumulator (x50)

  while (true) {
    if (otaBusy) { vTaskDelay(pdMS_TO_TICKS(50)); continue; }

    EffectId ef;
    uint8_t sp;
    BeatIn bi;
    portENTER_CRITICAL(&dmxMux);
    memcpy(inCh, chVal, NUM_CH);
    ef = activeEff;
    sp = effSpeed;
    bi = beat;
    portEXIT_CRITICAL(&dmxMux);

    const uint32_t ms = millis();
    phase += uint64_t(ms - lastMs) * (sp ? sp : 1);
    lastMs = ms;

    if (ef != prevEff) {
      memcpy(fadeFrom, lastOut, NUM_CH);
      fadeT0 = ms;
      fading = (ef != EFF_BEAT);  // beat mode must react instantly
      prevEff = ef;
    }

    if (ef == EFF_BEAT) renderBeat(bi, ms, inCh, out);
    else renderEffect(ef, sp, ms, uint32_t(phase / 50), inCh, out);

    if (fading) {
      uint32_t e = ms - fadeT0;
      if (e >= FADE_MS) fading = false;
      else {
        uint8_t tt = uint8_t(e * 255 / FADE_MS);
        for (int i = 0; i < 4; i++) out[i] = lerp8(fadeFrom[i], out[i], tt);
      }
    }
    memcpy(lastOut, out, NUM_CH);
    memcpy(frame + 1, out, NUM_CH);

    // DMX break (>=88us) + mark-after-break (>=8us), then start code + 512 slots
    uart_wait_tx_done(DMX_UART, pdMS_TO_TICKS(50));
    uart_set_line_inverse(DMX_UART, UART_SIGNAL_TXD_INV);
    ets_delay_us(110);
    uart_set_line_inverse(DMX_UART, UART_SIGNAL_INV_DISABLE);
    ets_delay_us(16);
    uart_write_bytes(DMX_UART, reinterpret_cast<const char *>(frame), sizeof(frame));
    vTaskDelay(pdMS_TO_TICKS(2));
  }
}

static void initDmx() {
  pinMode(DMX_EN_PIN, OUTPUT);
  digitalWrite(DMX_EN_PIN, HIGH);
  uart_config_t cfg = {};
  cfg.baud_rate = 250000;
  cfg.data_bits = UART_DATA_8_BITS;
  cfg.parity = UART_PARITY_DISABLE;
  cfg.stop_bits = UART_STOP_BITS_2;
  cfg.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
  cfg.source_clk = UART_SCLK_DEFAULT;
  uart_driver_install(DMX_UART, 256, 1024, 0, nullptr, 0);
  uart_param_config(DMX_UART, &cfg);
  uart_set_pin(DMX_UART, DMX_TX_PIN, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
  xTaskCreatePinnedToCore(dmxTxTask, "dmxTx", 4096, nullptr, 2, nullptr, 1);
}

// ===================== Binary Control Protocol =====================
// Same messages over WebSocket (port 81, binary) or HTTP POST /api/msg (d=csv bytes):
//  [1, stopFx, c1..c8]           set channels (stopFx=1 -> manual mode)
//  [2, mode, decay, glow]        start / update beat mode
//  [3, flags, str, bass, mid, hi] audio frame (flags: 1=kick 2=snare 4=hat 8=strobe burst)
//  [4, effectId, speed]          select effect (+speed)
//  [5]                           WebSocket only: this page takes control (see wsAllowed)
static void processMsg(const uint8_t *d, size_t n) {
  if (!n) return;
  const uint32_t now = millis();
  portENTER_CRITICAL(&dmxMux);
  switch (d[0]) {
    case 1:
      if (n >= 2 + NUM_CH) {
        memcpy(chVal, d + 2, NUM_CH);
        if (d[1]) activeEff = EFF_NONE;
        stateDirty = true; lastChangeMs = now;
      }
      break;
    case 2:
      if (n >= 4) {
        beat.mode = d[1]; beat.decay = d[2] > 100 ? 100 : d[2]; beat.glow = d[3];
        beat.lastMs = now;
        activeEff = EFF_BEAT;
        if (!chVal[0]) chVal[0] = 255;
      }
      break;
    case 3:
      if (n >= 6) {
        if (d[1] & 1) beat.kSeq++;
        if (d[1] & 2) beat.sSeq++;
        if (d[1] & 4) beat.hSeq++;
        if (d[1] & 8) beat.tSeq++;
        beat.str = d[2]; beat.bass = d[3]; beat.mid = d[4]; beat.high = d[5];
        beat.lastMs = now;
      }
      break;
    case 4:
      if (n >= 3) {
        activeEff = d[1] < EFF_BEAT ? EffectId(d[1]) : EFF_NONE;
        effSpeed = d[2] < 1 ? 1 : (d[2] > 100 ? 100 : d[2]);
        if (activeEff != EFF_NONE && !chVal[0]) chVal[0] = 255;
        stateDirty = true; lastChangeMs = now;
      }
      break;
  }
  portEXIT_CRITICAL(&dmxMux);
}

// ===================== Minimal WebSocket Server (port 81, up to 5 clients) =====================
constexpr int WS_MAX = 5;
struct WsConn {
  NetworkClient c;
  bool up = false;
  size_t len = 0;
  uint32_t toldMs = 0;
  uint8_t rx[256];
};
static WsConn wsc[WS_MAX];
static uint8_t wsEvict = 0;

static bool wsHandshake(NetworkClient &c) {
  char req[768];
  size_t n = 0;
  const uint32_t t0 = millis();
  while (millis() - t0 < 800 && n < sizeof(req) - 1) {
    while (c.available() && n < sizeof(req) - 1) req[n++] = char(c.read());
    req[n] = 0;
    if (strstr(req, "\r\n\r\n")) break;
    delay(1);
  }
  const char *k = strstr(req, "Sec-WebSocket-Key:");
  if (!k) return false;
  k += 18;
  while (*k == ' ') k++;
  char key[64];
  size_t i = 0;
  while (k[i] && k[i] != '\r' && i < 30) { key[i] = k[i]; i++; }
  key[i] = 0;
  strcat(key, "258EAFA5-E914-47DA-95CA-C5AB0DC85B11");

  SHA1Builder sha;
  uint8_t dig[20];
  sha.begin();
  sha.add(reinterpret_cast<const uint8_t *>(key), strlen(key));
  sha.calculate();
  sha.getBytes(dig);
  String acc = base64::encode(dig, 20);

  c.print("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ");
  c.print(acc);
  c.print("\r\n\r\n");
  return true;
}

static void wsSend(WsConn &w, uint8_t op, const uint8_t *p, size_t n) {
  uint8_t h[2] = {uint8_t(0x80 | op), uint8_t(n)};
  w.c.write(h, 2);
  if (n) w.c.write(p, n);
}

static void wsDrop(WsConn &w) { w.up = false; w.len = 0; w.c.stop(); }

// Two open pages must not fight over the light. The page that last took control ([5]) keeps it while it
// is sending; messages from other pages are dropped and answered with [5] so they can say so.
static WsConn *wsOwner = nullptr;
static uint32_t wsOwnerMs = 0;

static bool wsAllowed(WsConn &w, const uint8_t *p, size_t n) {
  const uint32_t now = millis();
  if (n && p[0] == 5) { wsOwner = &w; wsOwnerMs = now; return false; }
  if (&w == wsOwner) { wsOwnerMs = now; return true; }
  if (!wsOwner || !wsOwner->up || now - wsOwnerMs > 3000) return true;
  if (now - w.toldMs > 1000) {
    w.toldMs = now;
    const uint8_t busy = 5;
    wsSend(w, 0x2, &busy, 1);
  }
  return false;
}

static void wsService(WsConn &w) {
  if (!w.up) return;
  if (!w.c.connected()) { wsDrop(w); return; }

  int av = w.c.available();
  while (av > 0 && w.len < sizeof(w.rx)) {
    int rd = w.c.read(w.rx + w.len, min(size_t(av), sizeof(w.rx) - w.len));
    if (rd <= 0) break;
    w.len += rd;
    av -= rd;
  }

  size_t pos = 0;
  while (w.len - pos >= 2) {
    const uint8_t op = w.rx[pos] & 0x0F;
    const bool masked = w.rx[pos + 1] & 0x80;
    size_t len = w.rx[pos + 1] & 0x7F, hdr = 2;
    if (len == 126) {
      if (w.len - pos < 4) break;
      len = (size_t(w.rx[pos + 2]) << 8) | w.rx[pos + 3];
      hdr = 4;
    } else if (len == 127) { wsDrop(w); return; }
    if (masked) hdr += 4;
    if (hdr + len > sizeof(w.rx)) { wsDrop(w); return; }
    if (w.len - pos < hdr + len) break;

    uint8_t *pl = w.rx + pos + hdr;
    if (masked) { const uint8_t *m = pl - 4; for (size_t i = 0; i < len; i++) pl[i] ^= m[i & 3]; }

    if (op == 0x1 || op == 0x2) { if (wsAllowed(w, pl, len)) processMsg(pl, len); }
    else if (op == 0x8) { wsSend(w, 0x8, nullptr, 0); wsDrop(w); return; }
    else if (op == 0x9) wsSend(w, 0xA, pl, len < 125 ? len : 125);
    pos += hdr + len;
  }
  if (pos) { memmove(w.rx, w.rx + pos, w.len - pos); w.len -= pos; }
}

static void wsPoll() {
  if (wsServer.hasClient()) {
    NetworkClient nc = wsServer.accept();
    if (nc) {
      int slot = -1;
      for (int i = 0; i < WS_MAX; i++) if (!wsc[i].up) { slot = i; break; }
      if (slot < 0) { slot = wsEvict; wsEvict = (wsEvict + 1) % WS_MAX; wsDrop(wsc[slot]); }
      WsConn &w = wsc[slot];
      if (wsOwner == &w) wsOwner = nullptr;
      w.c = nc;
      w.c.setNoDelay(true);
      w.len = 0;
      w.up = wsHandshake(w.c);
      if (!w.up) w.c.stop();
    }
  }
  for (auto &w : wsc) wsService(w);
}

// ===================== HTTP Handlers =====================
static void handleRoot() {
  server.sendHeader("Content-Encoding", "gzip");
  server.sendHeader("Cache-Control", "no-cache");
  server.send_P(200, "text/html", reinterpret_cast<const char *>(INDEX_HTML_GZ), INDEX_HTML_GZ_LEN);
}

static void handleGetDmx() {
  uint8_t c[NUM_CH], sp;
  EffectId ef;
  portENTER_CRITICAL(&dmxMux);
  memcpy(c, chVal, NUM_CH);
  ef = activeEff;
  sp = effSpeed;
  portEXIT_CRITICAL(&dmxMux);

  char buf[576];
  int o = snprintf(buf, sizeof(buf), "{\"ver\":\"%s\",\"fx\":\"%s\",\"sp\":%u,\"c\":[%u,%u,%u,%u,%u,%u,%u,%u],\"names\":\"",
                   FW_VERSION, EFFECT_NAMES[ef], sp, c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]);
  for (uint8_t i = 0; i < EFFECT_COUNT && o < int(sizeof(buf)) - 16; i++)
    o += snprintf(buf + o, sizeof(buf) - o, "%s%s", i ? "," : "", EFFECT_NAMES[i]);
  snprintf(buf + o, sizeof(buf) - o, "\"}");
  server.send(200, "application/json", buf);
}

static void handleMsg() {
  uint8_t b[16];
  size_t n = 0;
  const String &a = server.arg("d");
  const char *p = a.c_str();
  while (*p && n < sizeof(b)) {
    long v = strtol(p, const_cast<char **>(&p), 10);
    b[n++] = uint8_t(v < 0 ? 0 : (v > 255 ? 255 : v));
    if (*p == ',') p++;
    else break;
  }
  processMsg(b, n);
  server.send(200, "text/plain", "OK");
}

static void handleOtaDone() {
  server.sendHeader("Connection", "close");
  if (!Update.hasError()) {
    server.send(200, "text/plain", "OK");
    delay(350);
    ESP.restart();
  } else {
    otaBusy = false;
    server.send(500, "text/plain", Update.errorString());
  }
}

static void handleOtaUpload() {
  HTTPUpload &u = server.upload();
  if (u.status == UPLOAD_FILE_START) { otaBusy = true; Update.begin(UPDATE_SIZE_UNKNOWN); }
  else if (u.status == UPLOAD_FILE_WRITE) Update.write(u.buf, u.currentSize);
  else if (u.status == UPLOAD_FILE_END) Update.end(true);
  else if (u.status == UPLOAD_FILE_ABORTED) { Update.abort(); otaBusy = false; }
}

static void handleGetWifi() {
  char sEsc[68], aEsc[40], svEsc[68], ip[20], out[272];
  jsonEsc(staConnected ? WiFi.SSID().c_str() : AP_SSID, sEsc, sizeof(sEsc));
  jsonEsc(AP_SSID, aEsc, sizeof(aEsc));
  jsonEsc(savedSsid, svEsc, sizeof(svEsc));
  IPAddress a = staConnected ? WiFi.localIP() : WiFi.softAPIP();
  snprintf(ip, sizeof(ip), "%u.%u.%u.%u", a[0], a[1], a[2], a[3]);
  snprintf(out, sizeof(out), "{\"mode\":\"%s\",\"ssid\":\"%s\",\"ap\":\"%s\",\"saved\":\"%s\",\"ip\":\"%s\"}",
           staConnected ? "STA" : "AP", sEsc, aEsc, svEsc, ip);
  server.send(200, "application/json", out);
}

static void handleWifiScan() {
  int n = WiFi.scanNetworks();
  String json = "[";
  bool first = true;
  for (int i = 0; i < n; i++) {
    String s = WiFi.SSID(i);
    if (s.isEmpty()) continue;
    char esc[68], item[112];
    jsonEsc(s.c_str(), esc, sizeof(esc));
    snprintf(item, sizeof(item), "%s{\"s\":\"%s\",\"r\":%ld,\"e\":%s}", first ? "" : ",", esc,
             long(WiFi.RSSI(i)), WiFi.encryptionType(i) == WIFI_AUTH_OPEN ? "false" : "true");
    json += item;
    first = false;
  }
  json += "]";
  WiFi.scanDelete();
  server.send(200, "application/json", json);
}

static void handlePostWifi() {
  String ssid = server.arg("ssid");
  ssid.trim();
  if (ssid.isEmpty()) { server.send(400, "text/plain", "SSID required"); return; }
  prefs.begin("wifi", false);
  prefs.putString("ssid", ssid);
  prefs.putString("pass", server.arg("pass"));
  prefs.end();
  server.send(200, "text/plain", "Saved! Rebooting...");
  delay(350);
  ESP.restart();
}

static void handleResetWifi() {
  prefs.begin("wifi", false);
  prefs.clear();
  prefs.end();
  server.send(200, "text/plain", "Reset! Rebooting into AP mode...");
  delay(350);
  ESP.restart();
}

// ===================== Persistence (restore last look after power loss) =====================
static void loadState() {
  if (!prefs.begin("dmx", true)) return;
  if (prefs.getBytesLength("ch") == NUM_CH) prefs.getBytes("ch", chVal, NUM_CH);
  uint8_t f = prefs.getUChar("fx", 0);
  activeEff = f < EFF_BEAT ? EffectId(f) : EFF_NONE;
  effSpeed = prefs.getUChar("sp", 50);
  prefs.end();
}

static void saveStateIfIdle() {
  if (!stateDirty || millis() - lastChangeMs < 4000) return;
  uint8_t c[NUM_CH], sp;
  EffectId f;
  portENTER_CRITICAL(&dmxMux);
  memcpy(c, chVal, NUM_CH);
  f = activeEff;
  sp = effSpeed;
  stateDirty = false;
  portEXIT_CRITICAL(&dmxMux);
  prefs.begin("dmx", false);
  prefs.putBytes("ch", c, NUM_CH);
  prefs.putUChar("fx", f == EFF_BEAT ? 0 : f);
  prefs.putUChar("sp", sp);
  prefs.end();
}

// ===================== Wi-Fi =====================
static void setupWiFi() {
  prefs.begin("wifi", true);
  prefs.getString("ssid", savedSsid, sizeof(savedSsid));
  prefs.getString("pass", savedPass, sizeof(savedPass));
  prefs.end();

  if (savedSsid[0]) {
    WiFi.mode(WIFI_STA);
    WiFi.setHostname(MDNS_HOST);
    WiFi.setSleep(false);  // lower, steadier latency for live control
    WiFi.begin(savedSsid, savedPass);
    Serial.printf("Connecting '%s'", savedSsid);
    const uint32_t t0 = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t0 < 12000) { delay(250); Serial.print('.'); }
    Serial.println();
    if (WiFi.status() == WL_CONNECTED) {
      staConnected = true;
      Serial.printf("IP: http://%s\n", WiFi.localIP().toString().c_str());
      if (MDNS.begin(MDNS_HOST)) {
        MDNS.addService("http", "tcp", 80);
        Serial.printf("mDNS: http://%s.local\n", MDNS_HOST);
      }
      return;
    }
  }
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(AP_SSID, AP_PASS);
  WiFi.setSleep(false);
  staConnected = false;
  Serial.printf("AP '%s' -> http://%s\n", AP_SSID, WiFi.softAPIP().toString().c_str());
}

void setup() {
  Serial.begin(115200);
  delay(150);
  loadState();
  initDmx();
  Serial.printf("ESP32 DMX512 v%s | DMX TX ready (TX=%d, EN=%d)\n", FW_VERSION, DMX_TX_PIN, DMX_EN_PIN);
  setupWiFi();

  server.enableCORS(true);  // lets the page also run from http://localhost (for system-audio capture)
  server.on("/", HTTP_GET, handleRoot);
  server.on("/api/dmx", HTTP_GET, handleGetDmx);
  server.on("/api/msg", HTTP_POST, handleMsg);
  server.on("/api/ota", HTTP_POST, handleOtaDone, handleOtaUpload);
  server.on("/api/wifi", HTTP_GET, handleGetWifi);
  server.on("/api/wifi", HTTP_POST, handlePostWifi);
  server.on("/api/wifi/scan", HTTP_GET, handleWifiScan);
  server.on("/api/wifi/reset", HTTP_POST, handleResetWifi);
  server.begin();
  wsServer.begin();
  wsServer.setNoDelay(true);
  Serial.println("HTTP :80 + WebSocket :81 ready");
}

void loop() {
  server.handleClient();
  wsPoll();
  saveStateIfIdle();
  delay(1);
}
