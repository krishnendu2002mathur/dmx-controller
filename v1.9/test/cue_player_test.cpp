// c++ -std=c++17 -Iinclude test/cue_player_test.cpp -o /tmp/t && /tmp/t
#include <stdio.h>
#include <stdlib.h>
#include "cue_player.h"
static int bad = 0;
#define CHECK(x) do { if (!(x)) { printf("FAILED line %d: %s\n", __LINE__, #x); bad++; } } while (0)
static const uint8_t IN[8] = {255, 9, 9, 9, 0, 1, 2, 3};
static Cue cue(uint32_t t, uint8_t id, uint8_t kind, uint8_t lv = 255, uint16_t ms = 120, uint8_t r = 0, uint8_t g = 0, uint8_t b = 255) { return Cue{t, id, kind, r, g, b, lv, ms}; }
int main() {
  uint8_t o[8];
  { // plays on time whatever order the cues arrive in, then decays
    CuePlayer p; p.reset(); uint32_t t = 1000;
    p.render(t, 48, 0, IN, o);
    p.add(cue(1500, 2, CUE_HIT, 255, 120, 0, 255, 0), t); p.add(cue(1200, 1, CUE_HIT), t);
    CHECK(p.untilHit(t) == 200);
    for (t = 1010; t < 1200; t += 10) { p.render(t, 20, 0, IN, o); CHECK(o[0] < 60); }
    p.render(1200, 20, 0, IN, o); CHECK(o[0] == 255 && o[3] == 255 && o[2] == 0);
    p.render(1320, 20, 0, IN, o); CHECK(o[0] > 80 && o[0] < 110);
    p.render(1500, 20, 0, IN, o); CHECK(o[0] == 255 && o[2] == 255 && o[3] == 0);
    CHECK(o[5] == 1 && o[7] == 3); CHECK(p.stats.fired == 2 && p.stats.lateMax == 0);
  }
  { // same id again = moved; cancel; clear; too late
    CuePlayer p; p.reset(); p.add(cue(2000, 5, CUE_HIT), 1000); p.add(cue(2040, 5, CUE_HIT), 1100); CHECK(p.size() == 1 && p.untilHit(1100) == 940);
    p.add(cue(0, 5, CUE_CANCEL), 1200); CHECK(p.size() == 0);
    p.add(cue(2000, 6, CUE_HIT), 1000); p.add(cue(2000, 7, CUE_LEVEL), 1000); p.add(cue(0, 8, CUE_CLEAR), 1000); CHECK(p.size() == 1);
    p.add(cue(1000, 9, CUE_HIT), 1000 + CuePlayer::LATE_HIT_MS + 5); CHECK(p.stats.tooLate == 1 && p.untilHit(900) == -1);
  }
  { // dips right before the next hit; dark is dark; strobe only when not blacked out
    CuePlayer p; p.reset(); p.add(cue(1000, 1, CUE_HIT, 255, 2000), 990); p.add(cue(1120, 2, CUE_HIT, 255, 2000), 990);
    p.render(1000, 48, 0, IN, o); CHECK(o[0] == 255); p.render(1090, 48, 0, IN, o); CHECK(o[0] < 110); p.render(1120, 48, 0, IN, o); CHECK(o[0] == 255);
    p.add(cue(1130, 3, CUE_DARK), 1130); p.render(1130, 48, 0, IN, o); CHECK(o[0] == 0);
    p.add(cue(1200, 4, CUE_STROBE, 255, 300), 1130); p.render(1200, 48, 0, IN, o); CHECK(o[4] == 200 && o[0] == 255);
    const uint8_t black[8] = {0}; p.render(1220, 48, 0, black, o); CHECK(o[4] == 0 && o[0] == 0); p.render(1501, 48, 0, IN, o); CHECK(o[4] == 0);
  }
  { // millis() wraps after 49 days
    CuePlayer p; p.reset(); p.add(cue(50, 1, CUE_HIT), 0xFFFFFFF0u); CHECK(p.untilHit(0xFFFFFFF0u) == 66);
    p.render(0xFFFFFFF0u, 48, 0, IN, o); CHECK(o[0] < 60); p.render(50, 48, 0, IN, o); CHECK(o[0] == 255);
  }
  { // a kick and a hi-hat 9 ms apart share one frame, the kick wins
    CuePlayer p; p.reset(); p.add(cue(1000, 1, CUE_HIT), 900); p.add(cue(1009, 2, CUE_BUMP, 90), 900); p.add(cue(1030, 3, CUE_HIT, 255, 120, 255, 0, 0), 900);
    p.render(1000, 48, 11, IN, o); CHECK(p.stats.fired == 2 && p.stats.lateMax == 0 && o[0] == 255 && o[3] == 255 && p.size() == 1);
  }
  { // never overflows
    CuePlayer p; p.reset(); srand(1);
    for (uint32_t t = 0; t < 200000; t++) { p.add(cue(t + rand() % 900, rand(), rand() % 9, rand(), rand() % 2000), t); CHECK(p.size() <= CuePlayer::MAX); if (t % 23 == 0) p.render(t, 48, 0, IN, o); }
  }
  printf(bad ? "%d checks failed\n" : "cue player: all checks passed\n", bad);
  return bad != 0;
}
