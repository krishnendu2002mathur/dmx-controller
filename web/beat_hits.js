/* ============================================================================
 * BeatGate     - picks the real beats out of the kick/snare detections (hi-hats trip them too)
 * RollDetector - notices fast repeated hits ("nananana")
 * ============================================================================ */
(function (root) {
  'use strict';

  const SAME_HIT_MS = 180;  // a kick and snare landing together are one hit
  const ARM_MS = 35;        // an onset flag may come a frame or two before the full level
  const HIT_RANGE = 14;     // beats are at most this many dB below the loudest recent ones
  const LOUD_DECAY = 3;     // dB/s, so softer sections are picked up too

  class BeatGate {
    constructor() { this.reset(); }

    reset() {
      this.lastHitMs = -1e9;
      this.lastMs = 0;
      this.armedMs = -1e9;
      this.loud = -120;     // level of recent beats, dB
      this.gaps = [];       // ms between recent beats
    }

    // Typical time between beats, 0 until known
    get gapMs() {
      const g = this.gaps.slice().sort((a, b) => a - b);
      return g.length < 3 ? 0 : g[g.length >> 1];
    }

    // Call every audio frame with "a kick or snare was detected" (not Beat Lock's guesses) and the
    // band levels in dB. Returns true on the frame a real beat starts.
    step(nowMs, onset, bandsDb) {
      const level = Math.max(bandsDb[0], bandsDb[1]);
      this.loud = Math.max(level, this.loud - LOUD_DECAY * Math.min(200, nowMs - this.lastMs) / 1000);
      this.lastMs = nowMs;
      if (onset) this.armedMs = nowMs;
      const gap = nowMs - this.lastHitMs;
      if (gap < SAME_HIT_MS || nowMs - this.armedMs > ARM_MS || level <= -50 || level <= this.loud - HIT_RANGE) return false;
      if (gap < 2500) this.gaps.push(gap);
      if (this.gaps.length > 8) this.gaps.shift();
      this.lastHitMs = nowMs;
      return true;
    }
  }

  const ROLL_MIN_MS = 50, ROLL_MAX_MS = 200;
  const ROLL_RISE = 5;       // dB jump that starts a hit
  const ROLL_RANGE = 11;     // at most this many dB below the loudest recent sound
  const ROLL_HITS = 5;       // intervals to look at
  const ROLL_LIMIT_MS = 3000; // longer than this is the song's normal texture, not a roll
  const ROLL_REST_MS = 5000;  // busy songs keep looking like a roll: wait for a real pause before the next one
  const ROLL_WARMUP_MS = 1500; // learn how loud the song is first
  const ROLL_BANDS = [0, 1, 3]; // kick, snare, mid

  class RollDetector {
    constructor() { this.reset(); }

    reset() {
      this.active = false;
      this.loud = -120;
      this.lastMs = 0;
      this.startMs = 0;
      this.sinceMs = 0;
      this.lastRollMs = -1e9;
      this.p1 = [-120, -120, -120, -120];
      this.p2 = [-120, -120, -120, -120];
      this.bands = this.p1.map(() => ({ ms: -1e9, peak: -120, hits: [] }));
    }

    // Call every audio frame with the 4 band levels in dB. Returns true during a roll.
    update(nowMs, db) {
      const dt = Math.min(200, nowMs - this.lastMs);
      this.lastMs = nowMs;
      this.loud = Math.max(db[0], db[1], db[3], this.loud - LOUD_DECAY * dt / 1000);

      if (!this.startMs && this.loud > -45) this.startMs = nowMs;
      const ready = this.startMs && nowMs - this.startMs > ROLL_WARMUP_MS;

      let rolling = false;
      for (const i of ROLL_BANDS) {
        const b = this.bands[i], gap = nowMs - b.ms;
        const rise = db[i] - Math.min(this.p1[i], this.p2[i]);
        if (rise > ROLL_RISE && gap >= ROLL_MIN_MS - 5) {
          b.hits.push({ gap, loud: b.peak > this.loud - ROLL_RANGE });
          if (b.hits.length > ROLL_HITS) b.hits.shift();
          b.ms = nowMs;
          b.peak = db[i];
        } else b.peak = Math.max(b.peak, db[i]);
        if (ready && this._isRoll(b, nowMs)) rolling = true;
      }
      this.p2 = this.p1;
      this.p1 = db.slice(0, 4);

      if (rolling) {
        if (nowMs - this.lastRollMs > ROLL_REST_MS) this.sinceMs = nowMs;
        this.lastRollMs = nowMs;
      }
      this.active = rolling && nowMs - this.sinceMs < ROLL_LIMIT_MS;
      return this.active;
    }

    _isRoll(b, nowMs) {
      if (b.hits.length < ROLL_HITS) return false;
      const gaps = b.hits.map(h => h.gap).sort((x, y) => x - y), mid = gaps[gaps.length >> 1];
      if (mid < ROLL_MIN_MS || mid > ROLL_MAX_MS || nowMs - b.ms > mid * 2.2) return false;
      const even = b.hits.filter(h => h.loud && Math.abs(h.gap - mid) < mid * 0.35).length;
      return even >= ROLL_HITS - 1; // one uneven or masked hit is fine
    }
  }

  const exported = { BeatGate, RollDetector };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.BeatHits = exported;
})(typeof window !== 'undefined' ? window : globalThis);
