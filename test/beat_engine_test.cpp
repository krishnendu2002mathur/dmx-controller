// Runs the ESP32's Beat Sync renderer on a computer. Started by test/beat_engine.test.js.
#include "../include/beat_engine.h"
#include <initializer_list>
#include <stdio.h>
#include <string.h>

static int failed = 0;
#define CHECK(ok, ...) do { if (!(ok)) { failed++; printf("FAIL line %d: ", __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

static BeatIn bi;
static uint32_t ms = 1000;
static uint8_t in[NUM_CH] = {255, 255, 0, 0, 0, 7, 8, 9}, out[NUM_CH];

struct Result { int jumps = 0, dark = 0, frames = 0, strobe = 0; float light = 0; bool hues[12] = {}; int hueCount() { int n = 0; for (bool h : hues) n += h; return n; } };

static int hueOf(const uint8_t *c) {
  int r = c[1], g = c[2], b = c[3], mx = r > g ? (r > b ? r : b) : (g > b ? g : b), mn = r < g ? (r < b ? r : b) : (g < b ? g : b), d = mx - mn;
  if (d < 40) return -1;
  float h = mx == r ? 60.f * (g - b) / d : mx == g ? 120 + 60.f * (b - r) / d : 240 + 60.f * (r - g) / d;
  return int(h + 360) % 360;
}

// A steady beat for a while; the page repeats the show message every 100 ms
static Result play(uint32_t len, uint8_t trip, uint8_t build, int frameMs = 23, bool wifi = true, int jitter = 0) {
  Result res;
  const uint32_t t0 = ms, period = 484;
  uint32_t next = ms;
  int last = -1;
  while (ms - t0 < len) {
    if (wifi && ms >= next) { bi.kSeq++; bi.str = 180; next += period + (jitter ? rand() % (2 * jitter) - jitter : 0); }
    if (wifi) { bi.lastMs = ms; bi.showMs = ms; bi.trip = trip; bi.build = build; bi.periodMs = period; bi.bass = 150; }
    renderBeat(bi, ms, in, out);
    CHECK(out[5] == 7 && out[6] == 8 && out[7] == 9, "aux channels changed");
    const int h = hueOf(out);
    if (h >= 0) {
      res.hues[h / 30] = true;
      int d = last < 0 ? 0 : abs(h - last); if (d > 180) d = 360 - d;
      if (d > 60) res.jumps++;
      last = h;
    }
    res.light += out[0]; res.dark += out[0] == 0; res.strobe += out[4] > 0; res.frames++;
    ms += frameMs;
  }
  res.light /= res.frames;
  return res;
}

int main() {
  bi.mode = BM_PUNCH; bi.decay = 35; bi.glow = 76;
  Result r = play(10000, 0, 0);
  CHECK(r.hueCount() == 1, "without trip Kick Punch keeps its color, got %d hues", r.hueCount());
  const float normal = r.light;

  for (int frame : {8, 23}) {
    r = play(20000, 255, 0, frame, true, 15);
    CHECK(r.hueCount() == 12, "trip at %d ms frames uses %d of 12 hues", frame, r.hueCount());
    CHECK(r.jumps > 20 * 1.5 && r.jumps < 20 * 6, "trip at %d ms frames: %d color jumps in 20 s", frame, r.jumps);
    CHECK(r.dark == 0 && r.light > normal, "trip must not be dimmer: %.0f vs %.0f", r.light, normal);
    CHECK(r.strobe == 0, "trip alone must not strobe");
  }

  // Wi-Fi hiccup of 1.2 s: the patterns keep running; after 3 s the show ends and the color is the user's again
  r = play(1200, 255, 0, 23, false);
  CHECK(r.jumps + r.hueCount() > 2, "trip froze when messages stopped");
  play(4000, 255, 0, 23, false);
  CHECK(out[1] == 255 && out[2] < 8 && out[3] < 8, "trip did not end: %d %d %d", out[1], out[2], out[3]);

  r = play(3000, 0, 200);
  CHECK(r.dark == 0 && r.light > 60, "build-up is lit");
  bi.tSeq++;
  r = play(300, 0, BUILD_DARK);
  CHECK(r.dark == r.frames && r.strobe == 0, "right before the drop it is dark, no strobe");
  bi.tSeq++;
  r = play(200, 0, 0);
  CHECK(r.strobe == r.frames && r.light == 255, "the drop strobes at full power");

  in[0] = 0; bi.tSeq++;
  r = play(3000, 255, 100);
  CHECK(r.dark == r.frames && r.strobe == 0, "a blackout stays dark through everything");

  // The beat clock follows a real tempo it was told slightly wrong
  BeatClock c;
  float worst = 0;
  for (int i = 0; i < 200; i++) {
    for (int t = 0; t < 484; t += 11) c.step(11, t == 0, 500);
    if (i > 20) { const float off = fabsf(c.beats - roundf(c.beats)); if (off > worst) worst = off; }
  }
  CHECK(worst < 0.12f, "beat clock drifts by %.2f beats", worst);

  printf(failed ? "%d checks failed\n" : "ok\n", failed);
  return failed ? 1 : 0;
}
