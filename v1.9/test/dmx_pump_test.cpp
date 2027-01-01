// c++ -std=c++17 -Iinclude test/dmx_pump_test.cpp -o /tmp/p && /tmp/p       The ESP-01S DMX output with a simulated UART
#include <stdio.h>
#include <stdlib.h>
#include <deque>
#include <vector>
#include "cue_player.h"
#include "dmx_pump.h"
static int bad = 0;
#define CHECK(x) do { if (!(x)) { printf("FAILED line %d: %s\n", __LINE__, #x); bad++; } } while (0)
static uint64_t us = 0;  // simulated time
struct Sent { uint64_t start; std::vector<uint8_t> b; };
static std::vector<Sent> wire;
struct Sim {
  static std::deque<uint64_t> fifo;  // when each byte leaves
  static uint64_t last;
  static uint32_t used() { while (!fifo.empty() && fifo.front() <= us) fifo.pop_front(); return fifo.size(); }
  static void put(uint8_t v) { CHECK(used() < 128); last = (last > us ? last : us) + 44; fifo.push_back(last); wire.back().b.push_back(v); }
  static void startFrame() { us += 50; CHECK(used() == 0 && last <= us); wire.push_back({us, {}}); us += 126; }
};
std::deque<uint64_t> Sim::fifo; uint64_t Sim::last = 0;

static void run(bool fast, int lateMaxUs) {
  us = 0; Sim::fifo.clear(); Sim::last = 0; wire.clear();
  DmxPump<Sim> p; CuePlayer c; c.reset();
  const uint8_t in[8] = {255, 0, 0, 0, 0, 1, 2, 3};
  std::vector<uint32_t> want; uint32_t t = 1000; srand(3);
  for (int i = 0; i < 200; i++) { want.push_back(t); t += 117 + rand() % 400; }
  size_t sent = 0; std::vector<uint32_t> shown; int frames = 0;
  const uint32_t end = t + 500;
  while (us / 1000 < end) {
    const uint32_t now = us / 1000;
    while (sent < want.size() && want[sent] < now + 450) { c.add(Cue{want[sent], uint8_t(sent % 250 + 1), CUE_HIT, 0, 0, 255, 255, 60}, now); sent++; }
    const uint32_t before = c.stats.fired;
    p.poll(now, fast, [&](uint32_t n) { return c.untilHit(n); }, [&](uint32_t n, bool f, uint8_t *fr) { c.render(n, f ? 28 : 48, f ? 4 : 11, in, fr + 1); frames++; });
    if (c.stats.fired != before) shown.push_back(now);
    us = (us / 1000 + 1) * 1000 + rand() % 200;  // the timer, with some jitter
    if (rand() % 400 == 0) us += 30000;           // and sometimes the chip is busy writing to flash
  }
  CHECK(c.stats.fired == want.size() && shown.size() == want.size());
  int onTime = 0;
  for (size_t i = 0; i < shown.size(); i++) { CHECK(shown[i] >= want[i]); if ((shown[i] - want[i]) * 1000 <= (uint32_t)lateMaxUs) onTime++; }
  for (size_t i = 0; i + 1 < wire.size(); i++) { CHECK(wire[i].b.size() == (fast ? 129u : 513u) && wire[i].b[0] == 0); CHECK(wire[i + 1].start - wire[i].start >= (fast ? 5800u : 22600u)); }
  const double hz = frames * 1000.0 / end;
  printf("%s: %d frames, %.1f Hz, %d of %zu hits within %d ms (30 ms stalls included), average late %.2f ms\n", fast ? "fast" : "standard", frames, hz, onTime, shown.size(), lateMaxUs / 1000, c.stats.fired ? double(c.stats.lateSum) / c.stats.fired : 0.0);
  CHECK(onTime >= int(shown.size()) * 9 / 10); CHECK(hz > (fast ? 105 : 36));
}
int main() { run(false, 2000); run(true, 2000); printf(bad ? "%d checks failed\n" : "dmx pump: all checks passed\n", bad); return bad != 0; }
