// Plays light cues at an exact time. The page sends them ahead of the music, so Wi-Fi delays don't matter:
// what counts is the time written in the cue, not when it arrives.
// No hardware access, so test/cue_player_test.cpp can run it on a computer.
#pragma once
#include <math.h>
#include <stdint.h>
#include <string.h>

constexpr int NUM_CH = 8;  // CH1 Brightness, CH2 R, CH3 G, CH4 B, CH5 Flicker/Strobe, CH6-8 Aux

// Must match the constants in web/light_show.js
enum CueKind : uint8_t {
  CUE_HIT,     // jump to a color at full pulse, then decay
  CUE_ACCENT,  // the same with a short white flash on top (snare)
  CUE_LEVEL,   // brightness between hits
  CUE_WASH,    // fade to a color and brightness
  CUE_STROBE,  // the light's own strobe for a moment
  CUE_CANCEL,  // forget the cue with this id
  CUE_DARK,    // completely dark until the next cue
  CUE_BUMP,    // small pulse, same color
  CUE_CLEAR    // forget everything that hasn't happened yet
};

struct Cue {
  uint32_t t;  // millis() at which it happens
  uint8_t id, kind, r, g, b, lv;
  uint16_t ms;  // decay or fade time
};

struct CueStats {
  uint32_t fired = 0, tooLate = 0;       // hits played, hits dropped because they arrived too late
  uint32_t lateSum = 0;                  // ms after their time, added up
  uint16_t lateMax = 0;
  uint32_t early = 0;                    // hits that arrived before their time
  uint16_t minAhead = 65535;             // closest call among those
};

class CuePlayer {
 public:
  static constexpr int MAX = 40;
  static constexpr int32_t LATE_HIT_MS = 90;  // a flash later than this looks wrong: better none
  static constexpr uint8_t STROBE_CH = 200;
  CueStats stats;

  void reset() { n_ = 0; env_ = white_ = 0; amb_ = ambTo_ = 0.1f; strobeEnd_ = 0; strobing_ = false; lastMs_ = 0; lastCue_ = 0; cr_ = 255; cg_ = 0; cb_ = 0; fading_ = false; }

  void add(const Cue &c, uint32_t now) {
    lastCue_ = now;
    if (c.kind == CUE_CLEAR) { clearHits(); return; }
    if (c.kind == CUE_CANCEL) { drop(c.id); return; }
    if (isHit(c.kind)) {
      drop(c.id);  // the same cue again: it has moved a little
      const int32_t ahead = int32_t(c.t - now);
      if (ahead < -LATE_HIT_MS) { stats.tooLate++; return; }
      if (ahead > 0) { stats.early++; if (ahead < stats.minAhead) stats.minAhead = uint16_t(ahead); }
    }
    if (n_ == MAX) { memmove(q_, q_ + 1, sizeof(Cue) * (MAX - 1)); n_--; }
    int i = n_++;
    while (i > 0 && int32_t(q_[i - 1].t - c.t) > 0) { q_[i] = q_[i - 1]; i--; }  // keep sorted by time
    q_[i] = c;
  }

  // Milliseconds until the next hit, or -1. Lets the DMX task start a frame exactly on the hit.
  int32_t untilHit(uint32_t now) const {
    for (int i = 0; i < n_; i++) if (isHit(q_[i].kind) && int32_t(q_[i].t - now) > 0) return int32_t(q_[i].t - now);
    return -1;
  }

  // gapMs: how long this frame will be visible. Right before a hit the light dips, so fast hits stay separate.
  // togetherMs: hits this close behind belong to the same moment (kick + hi-hat). They go into this frame, a few ms
  // early, because the next frame would show them a whole frame late.
  void render(uint32_t now, uint32_t gapMs, uint32_t togetherMs, const uint8_t in[NUM_CH], uint8_t out[NUM_CH]) {
    float dt = lastMs_ ? float(now - lastMs_) : 20.f;
    if (dt > 200.f) dt = 200.f;
    lastMs_ = now;
    env_ *= expf(-dt / tau_);
    white_ *= expf(-dt / 45.f);
    amb_ += (ambTo_ - amb_) * (1.f - expf(-dt / ambTau_));
    if (fading_) {
      const float k = 1.f - expf(-dt / washTau_);
      cr_ += (tr_ - cr_) * k; cg_ += (tg_ - cg_) * k; cb_ += (tb_ - cb_) * k;
    }

    int done = 0;
    while (done < n_ && int32_t(now + togetherMs - q_[done].t) >= 0) apply(q_[done++], now);
    if (done) { n_ -= done; memmove(q_, q_ + done, sizeof(Cue) * n_); }

    if (now - lastCue_ > 3000) { env_ = 0; if (ambTo_ < 0.1f) ambTo_ = 0.1f; }  // the page is gone

    float lv = env_ > amb_ ? env_ : amb_;
    const int32_t next = untilHit(now);
    if (next > 0 && uint32_t(next) <= gapMs && now - hitMs_ > 60 && lv > amb_) lv = amb_ + (lv - amb_) * 0.25f;

    if (strobing_ && int32_t(now - strobeEnd_) >= 0) strobing_ = false;
    const bool strobe = strobing_ && in[0] > 0;  // never during a blackout
    if (strobe) lv = 1.f;
    const float w = white_ > 0.02f ? white_ * 0.65f : 0.f;
    out[0] = uint8_t(in[0] * (lv > 1.f ? 1.f : lv) + 0.5f);
    out[1] = mix(cr_, w); out[2] = mix(cg_, w); out[3] = mix(cb_, w);
    out[4] = strobe ? STROBE_CH : 0;
    out[5] = in[5]; out[6] = in[6]; out[7] = in[7];
  }

  int size() const { return n_; }

 private:
  Cue q_[MAX];
  int n_ = 0;
  float env_ = 0, tau_ = 150, white_ = 0, amb_ = 0.1f, ambTo_ = 0.1f, ambTau_ = 100, washTau_ = 500;
  float cr_ = 255, cg_ = 0, cb_ = 0, tr_ = 0, tg_ = 0, tb_ = 0;
  bool fading_ = false, strobing_ = false;
  uint32_t strobeEnd_ = 0, lastMs_ = 0, lastCue_ = 0, hitMs_ = 0;

  static bool isHit(uint8_t k) { return k == CUE_HIT || k == CUE_ACCENT || k == CUE_STROBE || k == CUE_BUMP; }
  static uint8_t mix(float c, float w) { return uint8_t(c + (255.f - c) * w + 0.5f); }
  void drop(uint8_t id) {
    int k = 0;
    for (int i = 0; i < n_; i++) if (!(q_[i].id == id && isHit(q_[i].kind))) q_[k++] = q_[i];
    n_ = k;
  }
  void clearHits() {
    int k = 0;
    for (int i = 0; i < n_; i++) if (!isHit(q_[i].kind)) q_[k++] = q_[i];
    n_ = k;
  }

  void apply(const Cue &c, uint32_t now) {
    const float lv = c.lv / 255.f, ms = c.ms < 20 ? 20.f : float(c.ms);
    if (isHit(c.kind)) {
      const uint32_t late = int32_t(now - c.t) > 0 ? now - c.t : 0;
      stats.fired++; stats.lateSum += late;
      if (late > stats.lateMax) stats.lateMax = uint16_t(late);
    }
    switch (c.kind) {
      case CUE_ACCENT: white_ = 1.f;  // fall through
      case CUE_HIT:
        env_ = lv; tau_ = ms; hitMs_ = now;
        cr_ = c.r; cg_ = c.g; cb_ = c.b; fading_ = false;
        break;
      case CUE_BUMP:
        if (lv > env_) { env_ = lv; tau_ = ms; hitMs_ = now; }
        break;
      case CUE_WASH:
        tr_ = c.r; tg_ = c.g; tb_ = c.b; washTau_ = ms; fading_ = true;
        ambTo_ = lv; ambTau_ = ms < 200.f ? ms : 200.f;
        break;
      case CUE_LEVEL: ambTo_ = lv; ambTau_ = ms; break;
      case CUE_STROBE: strobing_ = true; strobeEnd_ = now + c.ms; break;
      case CUE_DARK: env_ = white_ = amb_ = ambTo_ = 0; strobing_ = false; break;
      default: break;
    }
  }
};
