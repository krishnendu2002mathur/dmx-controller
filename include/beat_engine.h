// Colors and the Beat Sync renderer. No hardware access, so test/beat_engine_test.cpp can run it on a computer.
#pragma once
#include <math.h>
#include <stdint.h>
#ifndef ARDUINO
#include <stdlib.h>
static inline long random(long n) { return rand() % n; }
#endif

constexpr int NUM_CH = 8;            // CH1 Brightness, CH2 R, CH3 G, CH4 B, CH5 Flicker/Strobe, CH6-8 Aux
constexpr uint16_t STROBE_MS = 320;  // length of one beat strobe burst

// Beat modes (must match <select id="bm"> values in web/index.html)
enum BeatMode : uint8_t { BM_JUMP, BM_RANDOM, BM_PUNCH, BM_STROBE, BM_WARMCOOL, BM_SPECTRUM, BM_GROOVE };

constexpr uint8_t BUILD_DARK = 255;

struct BeatIn {
  uint8_t mode = BM_JUMP, decay = 35, glow = 30;    // decay 0..100, glow 0..255
  uint8_t str = 0, bass = 0, mid = 0, high = 0;     // latest audio frame
  uint16_t kSeq = 0, sSeq = 0, hSeq = 0, tSeq = 0;  // kick / snare / hat / strobe event counters
  uint32_t lastMs = 0;                              // last audio frame time
  uint8_t trip = 0;                                 // how psychedelic, grows while a beat pattern repeats
  uint8_t build = 0;                                // on the way to a known drop: 1..254, BUILD_DARK = right before it
  uint16_t periodMs = 0;                            // time between beats, 0 = unknown
  uint32_t showMs = 0;                              // when trip/build were last sent
};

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

// ===================== Beat Clock + Trippy Look =====================
static inline float frac(float x) { return x - floorf(x); }

// Counts beats here on the ESP32, so patterns stay on the beat between messages and through Wi-Fi hiccups.
// Every kick pulls it gently back into step.
struct BeatClock {
  static constexpr float WRAP = 240.f;  // a whole number of rounds for every pattern below
  float beats = 0;
  void step(float dt, bool kick, uint16_t periodMs) {
    beats += dt / float(periodMs >= 250 && periodMs <= 1500 ? periodMs : 500);
    if (kick) {
      const float off = beats - roundf(beats);  // -0.5..0.5
      beats -= fabsf(off) < 0.3f ? off * 0.4f : off;
    }
    if (beats >= WRAP) beats -= WRAP;
    if (beats < 0) beats = 0;
  }
};

// Five looks, 8 beats each, all locked to the beat. Colors flip at most twice per beat.
static float tripLook(float beats, float amount, uint8_t rgb[3]) {
  const uint32_t n = uint32_t(beats);
  const float f = beats - n;
  float hue = 0, lv = 1.f;
  switch ((n / 8) % 5) {
    case 0:  // Swirl: the color wheel spins, faster the longer the beat repeats, and lurches on every beat
      hue = beats * (amount > 0.8f ? 180.f : 90.f) + 50.f * sinf(f * 6.2832f);
      lv = 1.f - 0.45f * f;
      break;
    case 1:  // Afterimage: a color on the beat, its opposite off the beat
      hue = n * 47.f + (f >= 0.5f ? 180.f : 0.f);
      lv = 1.f - 0.5f * frac(f * 2.f);
      break;
    case 2:  // Spiral: every half beat jumps by the golden angle, so colors never line up
      hue = uint32_t(beats * 2.f) * 137.5f;
      lv = 1.f - 0.6f * frac(beats * 2.f);
      break;
    case 3: {  // Phasing: red, green and blue swing at different speeds and drift through each other
      const float c[3] = {0.5f + 0.5f * sinf(beats * 6.2832f), 0.5f + 0.5f * sinf(beats * 4.7124f), 0.5f + 0.5f * sinf(beats * 3.1416f + 2.f)};
      float top = c[0] > c[1] ? c[0] : c[1];
      if (c[2] > top) top = c[2];
      if (top < 0.05f) top = 0.05f;
      for (int i = 0; i < 3; i++) rgb[i] = uint8_t(255.f * c[i] * c[i] / (top * top));
      return 0.7f + 0.3f * (1.f - f);
    }
    default: {  // Three against two: triplet colors over the straight beat
      const uint32_t step = uint32_t(beats * 1.5f);
      hue = (n / 4) * 60.f + (step % 3) * 120.f;
      lv = 1.f - 0.5f * frac(beats * 1.5f);
      break;
    }
  }
  hsv2rgb(uint16_t(fmodf(hue + 360.f, 360.f)), 255, 255, rgb[0], rgb[1], rgb[2]);
  return lv;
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
  static BeatClock clock;
  static float trip = 0;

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

  // Repeating beat: slide from the normal look into the trippy one
  clock.step(dt, kick, bi.periodMs);
  const bool planned = !stale && ms - bi.showMs < 1500;  // the page keeps repeating these while they apply
  const float want = planned ? bi.trip / 255.f : 0.f;
  trip += (want - trip) * (1.f - expf(-dt / (want > trip ? 200.f : 400.f)));
  if (trip > 0.02f) {
    uint8_t tc[3];
    const float tl = glow + (1.f - glow) * tripLook(clock.beats, trip, tc);
    const uint8_t mix = uint8_t(trip * 255);
    r = lerp8(r, tc[0], mix); g = lerp8(g, tc[1], mix); b = lerp8(b, tc[2], mix);
    lvl += (tl - lvl) * trip;
  }

  if (flash > 0.02f) {  // snare flash toward white
    uint8_t f = uint8_t(flash * 255);
    r = lerp8(r, 255, f); g = lerp8(g, 255, f); b = lerp8(b, 255, f);
    if (lvl < flash) lvl = flash;
  }

  // A drop is coming: pulses get faster and whiter, then darkness, then the drop hits
  const uint8_t build = planned ? bi.build : 0;
  if (build == BUILD_DARK) { lvl = 0; strobeEnd = 0; }
  else if (build) {
    const float x = build / 254.f, pulse = frac(clock.beats * (x < 0.5f ? 1.f : (x < 0.8f ? 2.f : 4.f)));
    const uint8_t white = uint8_t(x * x * 200);
    r = lerp8(r, 255, white); g = lerp8(g, 255, white); b = lerp8(b, 255, white);
    lvl = (0.3f + 0.7f * x) * (1.f - 0.8f * pulse);
  }

  const bool strobing = ms < strobeEnd && in[0] > 0;  // never during a blackout
  if (strobing) lvl = 1.f;                            // strobe at full power
  out[0] = uint8_t(in[0] * lvl);
  out[1] = r; out[2] = g; out[3] = b;
  out[4] = strobing ? 200 : 0;
  out[5] = in[5]; out[6] = in[6]; out[7] = in[7];
}
