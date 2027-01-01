/* ============================================================================
 * BeatGate     - picks the real beats out of the kick/snare detections (hi-hats trip them too)
 * RollDetector - notices fast repeated hits ("nananana")
 * RepeatMeter  - notices when the same beat pattern goes round and round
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

  const REP_BIN_MS = 25, REP_BINS = 320; // looks at the last 8 s
  const REP_READY = 200;                 // needs 5 s first
  const REP_LAG_MIN = 12, REP_LAG_MAX = 100; // a pattern is 0.3 to 2.5 s long
  const REP_JUDGE_MS = 250;
  const REP_STOP_MS = 1500;              // no hit for this long: the beat has stopped
  const REP_HIT_DB = 3;                  // smaller steps are held notes wavering, not hits
  const REP_ON = 0.5, REP_OFF = 0.38;    // how alike the rounds must be
  const REP_RISE_MS = 6000, REP_FALL_MS = 1200;

  class RepeatMeter {
    constructor() { this.reset(); }

    reset() {
      this.hits = [0, 1, 2].map(() => new Float32Array(REP_BINS)); // kick, snare, hat
      this.count = 0;
      this.binMs = 0;
      this.judgeMs = 0;
      this.hitMs = -1e9;
      this.lastMs = 0;
      this.cur = [-120, -120, -120];
      this.prev = [-120, -120, -120];
      this.loud = -120;
      this.score = 0;
      this.repeating = false;
      this.amount = 0;    // 0..1, grows for as long as the pattern keeps repeating
    }

    // Call every audio frame with the band levels in dB. Returns amount.
    update(nowMs, db) {
      const dt = this.lastMs ? Math.min(200, nowMs - this.lastMs) : 0;
      if (!this.binMs || nowMs - this.binMs > 400) this.binMs = nowMs; // start, or after a pause
      this.lastMs = nowMs;
      for (let b = 0; b < 3; b++) this.cur[b] = Math.max(this.cur[b], db[b]);
      if (nowMs - this.binMs >= REP_BIN_MS) {
        this.loud = Math.max(this.cur[0], this.cur[1], this.loud - LOUD_DECAY * REP_BIN_MS / 1000);
        const at = this.count % REP_BINS;
        for (let b = 0; b < 3; b++) {
          const heard = this.cur[b] > Math.max(-60, this.loud - 35);
          const rise = this.cur[b] - this.prev[b];
          this.hits[b][at] = heard && rise >= REP_HIT_DB ? Math.min(12, rise) : 0;
          if (this.hits[b][at]) this.hitMs = nowMs;
          this.prev[b] = this.cur[b];
          this.cur[b] = -120;
        }
        this.count++;
        this.binMs += REP_BIN_MS;
      }
      if (this.count >= REP_READY && nowMs - this.judgeMs >= REP_JUDGE_MS) {
        this.judgeMs = nowMs;
        this.score = this._score();
        this.repeating = nowMs - this.hitMs < REP_STOP_MS && this.score > (this.repeating ? REP_OFF : REP_ON);
      }
      this.amount = Math.min(1, Math.max(0, this.amount + (this.repeating ? dt / REP_RISE_MS : -dt / REP_FALL_MS)));
      return this.amount;
    }

    // Best match between the hits and the same hits one round (and two rounds) earlier
    _score() {
      const n = Math.min(this.count, REP_BINS), first = this.count - n;
      const rows = this.hits.map((h) => {
        const at = (i) => (i < 0 || i >= n ? 0 : h[(first + i) % REP_BINS]);
        const x = new Float32Array(n);
        let mean = 0;
        for (let i = 0; i < n; i++) mean += (x[i] = at(i - 1) + 2 * at(i) + at(i + 1)); // a hit may land one bin off
        mean /= n;
        for (let i = 0; i < n; i++) x[i] -= mean;
        return x;
      });
      const alike = (lag) => {
        let c = 0, a = 1e-6, b = 1e-6;
        for (const x of rows) for (let i = lag; i < n; i++) { const u = x[i], v = x[i - lag]; c += u * v; a += u * u; b += v * v; }
        return c / Math.sqrt(a * b);
      };
      let best = 0;
      for (let lag = REP_LAG_MIN; lag <= REP_LAG_MAX; lag++) {
        const one = alike(lag);
        if (one > best) best = Math.max(best, Math.min(one, Math.max(alike(2 * lag - 1), alike(2 * lag), alike(2 * lag + 1)) + 0.1));
      }
      return best;
    }
  }

  const exported = { BeatGate, RollDetector, RepeatMeter };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.BeatHits = exported;
})(typeof window !== 'undefined' ? window : globalThis);
