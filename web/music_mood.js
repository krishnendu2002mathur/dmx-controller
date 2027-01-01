/* ============================================================================
 * What the music is doing, for Beat Sync:
 *   MusicStateAnalyzer - quiet, groove, build-up, peak...; spots slow and slowing beats
 *   BeatMixer          - "Auto Mix": picks the beat mode and colors to suit the music
 *   DropDetector       - sudden 80% sound drops
 * ============================================================================ */
(function (root) {
  'use strict';

  // How easily each state is reached
  const STYLES = {
    chill:      { ambientBias: 0.08,  peakThreshold: 0.74, grooveThreshold: 0.34, buildupSlope: 0.048 },
    balanced:   { ambientBias: 0.0,   peakThreshold: 0.60, grooveThreshold: 0.25, buildupSlope: 0.034 },
    party:      { ambientBias: -0.05, peakThreshold: 0.52, grooveThreshold: 0.20, buildupSlope: 0.028 },
    aggressive: { ambientBias: -0.08, peakThreshold: 0.46, grooveThreshold: 0.17, buildupSlope: 0.024 }
  };

  // Rhythm density thresholds in weighted detected events per second (120 BPM kicks = ~2.0)
  const RHYTHM_PRESENT = 0.8;
  const RHYTHM_STRONG = 1.1;
  const RHYTHM_GAP_MS = 900; // no detected kick/snare for this long = the rhythm has stopped
  // Slow-beat detection, using intervals between detected kicks/snares
  const SLOW_HIT_MS = 780;       // slower than ~77 hits/min is always slow
  const SLOWING_RATIO = 1.2;     // recent hits this much further apart than before = slowing down
  const SLOWING_MIN_MS = 520;    // ...unless they are still faster than ~115 hits/min
  const CALM_GAP_MS = 1600;      // no hits at all for this long
  const CALM_ENTER_MS = 600;
  const CALM_EXIT_MS = 400;

  function median(list) {
    const s = list.slice().sort((x, y) => x - y);
    return s.length ? s[s.length >> 1] : 0;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function smoothstep(t) { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); }
  /* ======================== MusicStateAnalyzer ======================== */
  class MusicStateAnalyzer {
    constructor(style, sensitivity) {
      this.style = STYLES[style] || STYLES.balanced;
      this.sensitivity = sensitivity || 0.55; // 0.1..1
      this.reset(0);
    }

    reset(nowMs) {
      this.state = 'AMBIENT';
      this.stateEnteredMs = nowMs || 0;
      this.lastTransitionMs = nowMs || 0;
      this.lastTransitionReason = 'Initialized in AMBIENT';
      this.lastMs = nowMs || 0;

      this.smoothEnergy = 0;
      this.fastEnergy = 0;
      this.longEnergy = 0;
      this.smoothBass = 0;
      this.smoothMid = 0;
      this.smoothHigh = 0;
      this.smoothFlux = 0;
      this.smoothBrightness = 0.5;
      this.smoothPunch = 0;
      this.beatRate = 0;       // smoothed rhythm density (kick-equivalents per second)
      this.lastHitMs = nowMs || 0; // last detected (not predicted) kick or snare
      this.hitGaps = [];           // ms between recent hits, newest last
      this.slowBeat = false;       // the beat itself is slow or slowing down
      this.lateHit = false;        // the latest hit came late: no strobe on it
      this.calm = true;            // slow beat or quiet section: slow effects only, no strobe
      this.calmSinceMs = nowMs || 0;
      this.energyTrend = 0;    // normalized slope (-1..+1)
      this.buildupScore = 0;   // 0..1 sustained anticipation progress
      this.silenceMs = 0;
      this.dropCountdownMs = 0;

      // Rolling 5-second energy history sampled every 100 ms (50 slots)
      this.hist = new Float32Array(50);
      this.histCount = 0;
      this.histIdx = 0;
      this.lastHistMs = nowMs || 0;
    }

    normalizeFrame(raw) {
      const bass = clamp(Number(raw.bass) || 0, 0, 1);
      const mid = raw.mid != null ? clamp(Number(raw.mid), 0, 1) : bass * 0.6;
      const high = raw.high != null ? clamp(Number(raw.high), 0, 1) : mid * 0.5;
      const energy = raw.energy != null
        ? clamp(Number(raw.energy), 0, 1)
        : clamp(bass * 0.48 + mid * 0.34 + high * 0.18, 0, 1);
      const sumBands = bass + mid + high;
      const brightness = raw.brightness != null
        ? clamp(Number(raw.brightness), 0, 1)
        : (sumBands > 0.01 ? clamp((high * 0.7 + mid * 0.3) / sumBands, 0, 1) : 0.4);
      const fluxRaw = raw.flux != null ? clamp(Number(raw.flux), 0, 1) : 0;
      const melFlux = raw.spectralFlux != null ? clamp(Number(raw.spectralFlux), 0, 1) : fluxRaw;
      const centroid = raw.centroid != null ? clamp(Number(raw.centroid), 0, 1) : brightness;
      return {
        energy,
        bass,
        mid,
        high,
        flux: clamp(fluxRaw * 0.55 + melFlux * 0.45, 0, 1),
        spectralFlux: melFlux,
        centroid,
        flatness: raw.flatness != null ? clamp(Number(raw.flatness), 0, 1) : 0.25,
        brightness: raw.centroid != null ? clamp(brightness * 0.45 + centroid * 0.55, 0, 1) : brightness,
        punch: raw.punch != null ? clamp(Number(raw.punch), 0, 1) : (raw.beat ? 0.65 : 0.2),
        beat: Boolean(raw.beat),
        beatPredicted: Boolean(raw.beatPredicted),
        hit: raw.hit != null ? Boolean(raw.hit) : Boolean((raw.beat && !raw.beatPredicted) || raw.snare), // a real beat (BeatGate filters out hi-hats)
        roll: Boolean(raw.roll), // fast repeated hits
        cut: Boolean(raw.cut),       // the sound just dropped away (DropDetector)
        snare: Boolean(raw.snare),
        hat: Boolean(raw.hat),
        beatStrength: clamp(Number(raw.beatStrength != null ? raw.beatStrength : (raw.beat ? 0.7 : 0)), 0, 1),
        beatConfidence: clamp(Number(raw.beatConfidence) || 0, 0, 1),
        bpm: Number(raw.bpm) || 0,
        audioActive: raw.audioActive !== false,
        timestamp: Number(raw.timestamp) || 0
      };
    }

    update(rawFrame) {
      const f = this.normalizeFrame(rawFrame);
      const now = f.timestamp;
      const dt = this.lastMs ? clamp(now - this.lastMs, 1, 200) : 20;
      this.lastMs = now;

      // Silence / stopped audio tracking
      if (!f.audioActive || f.energy < 0.025) {
        this.silenceMs += dt;
      } else {
        this.silenceMs = Math.max(0, this.silenceMs - dt * 3);
      }

      // Time-constant EMA smoothing (framerate independent)
      const aFast = 1 - Math.exp(-dt / 140);
      const aMed  = 1 - Math.exp(-dt / 550);
      const aLong = 1 - Math.exp(-dt / 3600);
      const aBass = 1 - Math.exp(-dt / 380);
      const aBeat = 1 - Math.exp(-dt / 2200);

      this.fastEnergy += (f.energy - this.fastEnergy) * aFast;
      this.smoothEnergy += (f.energy - this.smoothEnergy) * aMed;
      this.longEnergy += (f.energy - this.longEnergy) * aLong;
      this.smoothBass += (f.bass - this.smoothBass) * aBass;
      this.smoothMid += (f.mid - this.smoothMid) * aMed;
      this.smoothHigh += (f.high - this.smoothHigh) * aMed;
      this.smoothFlux += (f.flux - this.smoothFlux) * aFast;
      this.smoothBrightness += (f.brightness - this.smoothBrightness) * aMed;
      this.smoothPunch += (f.punch - this.smoothPunch) * aMed;

      // Rhythm density in events/sec. Dividing by dt keeps it independent of the frame rate.
      // Beat Lock's predicted beats are excluded: they continue after the real kick has stopped.
      const realBeat = f.beat && !f.beatPredicted;
      if (f.hit) {
        const gap = now - this.lastHitMs;
        if (gap > 180) { // a kick and snare landing together are one hit
          if (gap < 2500) this.hitGaps.push(gap);
          if (this.hitGaps.length > 32) this.hitGaps.shift();
          this.lastHitMs = now;
        }
      }
      const beatImpulse = realBeat ? 1 : (f.snare ? 0.5 : (f.hat ? 0.05 : 0));
      this.beatRate += (beatImpulse * 1000 / dt - this.beatRate) * aBeat;

      // Sample rolling history every 100 ms for trend calculation
      if (now - this.lastHistMs >= 100 || this.histCount === 0) {
        this.lastHistMs = now;
        this.hist[this.histIdx] = this.smoothEnergy;
        this.histIdx = (this.histIdx + 1) % this.hist.length;
        if (this.histCount < this.hist.length) this.histCount++;
        this.energyTrend = this._computeTrend();
      }

      // Compute sustained build-up score (energy rising + rhythmic/spectral tension)
      const p = this.style;
      const sens = 0.7 + (1 - this.sensitivity) * 0.6; // higher sensitivity = lower thresholds
      const rising = this.energyTrend > (p.buildupSlope * sens) && this.smoothEnergy > 0.22 && this.smoothEnergy < 0.88;
      const tension = this.beatRate > RHYTHM_PRESENT || this.smoothBass > 0.25 || this.smoothFlux > 0.38;
      if (rising && tension) {
        const boost = 1 + (this.smoothBrightness > 0.52 ? 0.25 : 0) + (this.smoothFlux > 0.45 ? 0.25 : 0);
        this.buildupScore = clamp(this.buildupScore + (dt * boost) / 2600, 0, 1);
      } else {
        this.buildupScore = clamp(this.buildupScore - dt / 1500, 0, 1);
      }

      // Detect musical impact / drop event (bass + transient punch + energy surge)
      const energyJump = this.fastEnergy - this.smoothEnergy;
      const isStrongImpact =
        f.audioActive &&
        ((f.beat && f.beatStrength > 0.62 && f.bass > 0.56 && (energyJump > 0.09 || f.punch > 0.58 || this.state === 'BUILD_UP')) ||
         (energyJump > 0.22 && f.bass > 0.60));

      const rhythmStopped = this.beatRate < RHYTHM_PRESENT || now - this.lastHitMs > RHYTHM_GAP_MS;

      // Vocal / pad passage detector (mid active, bass & rhythmic punch absent, tonal flatness low)
      const isVocalBreakdown =
        this.smoothBass < 0.16 && this.smoothPunch < 0.28 && rhythmStopped && this.smoothMid > 0.18 && f.flatness < 0.48;

      // State transitions with hysteresis, min-duration & cooldown
      const prevState = this.state;
      this._evaluateTransitions(f, now, p, sens, isStrongImpact, isVocalBreakdown, rhythmStopped);
      this._updateCalm(now, rhythmStopped);
      if (f.roll) { // a fast roll is never slow, even in the middle of a quiet part
        this.calm = this.slowBeat = this.lateHit = false;
        this.calmSinceMs = now;
      }

      return {
        frame: f,
        dt,
        state: this.state,
        stateChanged: this.state !== prevState,
        prevState,
        timeInStateMs: now - this.stateEnteredMs,
        smoothEnergy: this.smoothEnergy,
        fastEnergy: this.fastEnergy,
        longEnergy: this.longEnergy,
        smoothBass: this.smoothBass,
        smoothMid: this.smoothMid,
        smoothHigh: this.smoothHigh,
        smoothFlux: this.smoothFlux,
        smoothBrightness: this.smoothBrightness,
        smoothPunch: this.smoothPunch,
        beatRate: this.beatRate,
        energyTrend: this.energyTrend,
        buildupScore: this.buildupScore,
        isStrongImpact,
        isVocalBreakdown,
        slowBeat: this.slowBeat,
        calm: this.calm,
        noStrobe: this.calm || this.slowBeat || this.lateHit,
        silenceMs: this.silenceMs,
        lastTransitionReason: this.lastTransitionReason
      };
    }

    _updateCalm(now, rhythmStopped) {
      const sinceHit = now - this.lastHitMs;
      const recent = this.hitGaps.slice(-3);
      const before = this.hitGaps.slice(0, -3);
      // Medians, so one missed or extra hit does not count as a tempo change
      const cur = recent.length === 3 ? median(recent) : 0;
      const ref = before.length >= 4 ? median(before) : 0;
      const isSlow = (gap) => gap > SLOW_HIT_MS || (ref > 0 && gap > SLOWING_MIN_MS && gap > ref * SLOWING_RATIO);
      this.slowBeat = isSlow(cur);
      // Strobe is held back on the very first late hit, before the medians confirm a slowdown
      this.lateHit = isSlow(Math.max(recent.length ? recent[recent.length - 1] : 0, sinceHit));

      // A "breakdown" with a strong beat still running is not a slow part
      const quiet = (this.state === 'AMBIENT' || this.state === 'BREAKDOWN' || this.state === 'OUTRO') &&
        (rhythmStopped || this.smoothEnergy < 0.22);
      const want = this.slowBeat || quiet || sinceHit > CALM_GAP_MS;
      if (want === this.calm) this.calmSinceMs = now;
      else if (now - this.calmSinceMs >= (this.slowBeat ? 0 : want ? CALM_ENTER_MS : CALM_EXIT_MS)) {
        this.calm = want;
        this.calmSinceMs = now;
      }
    }

    _computeTrend() {
      if (this.histCount < 10) return 0;
      const half = Math.min(18, Math.floor(this.histCount / 2));
      let recent = 0, older = 0;
      for (let i = 0; i < half; i++) {
        const rIdx = (this.histIdx - 1 - i + this.hist.length) % this.hist.length;
        const oIdx = (this.histIdx - 1 - half - i + this.hist.length) % this.hist.length;
        recent += this.hist[rIdx];
        older += this.hist[oIdx];
      }
      return clamp((recent - older) / half * 2.2, -1, 1);
    }

    _setState(next, now, reason) {
      if (next === this.state) return;
      this.state = next;
      this.stateEnteredMs = now;
      this.lastTransitionMs = now;
      this.lastTransitionReason = reason;
    }

    _evaluateTransitions(f, now, p, sens, isStrongImpact, isVocalBreakdown, rhythmStopped) {
      const inState = now - this.stateEnteredMs;
      const sinceTrans = now - this.lastTransitionMs;
      const e = this.smoothEnergy;
      const b = this.smoothBass;
      const tr = this.energyTrend;

      const peakEnter = clamp(p.peakThreshold * sens, 0.38, 0.85);
      const peakExit = peakEnter - 0.14;
      const grooveEnter = clamp((p.grooveThreshold + p.ambientBias) * sens, 0.15, 0.45);
      const grooveExit = grooveEnter - 0.08;

      // Global audio-stopped / sustained silence handling -> OUTRO
      if (this.silenceMs > 2200 && this.state !== 'OUTRO' && this.state !== 'AMBIENT') {
        this._setState('OUTRO', now, 'Sustained silence / audio stopped');
        return;
      }

      // Allow immediate drop from BUILD_UP -> PEAK when strong impact occurs
      if (this.state === 'BUILD_UP' && inState > 900 && isStrongImpact && f.energy > peakEnter * 0.9) {
        this._setState('PEAK', now, 'Drop impact detected after build-up');
        this.buildupScore = 0;
        return;
      }

      // General transition cooldown to prevent flicker
      if (sinceTrans < 750) return;

      switch (this.state) {
        case 'AMBIENT':
          if (inState < 1800 && e < peakEnter) break;
          if ((this.silenceMs > 1600 || (tr < -0.06 && e < 0.14)) && this.longEnergy > 0.08) {
            this._setState('OUTRO', now, 'Gradual fade-out into outro');
          } else if (e >= peakEnter && b > 0.50 && this.beatRate > RHYTHM_STRONG) {
            this._setState('PEAK', now, 'Direct high-energy entry');
          } else if (this.buildupScore > 0.45 && e > grooveEnter) {
            this._setState('BUILD_UP', now, 'Sustained rising energy from ambient');
          } else if (e >= grooveEnter && (this.beatRate > RHYTHM_PRESENT || b > 0.28)) {
            this._setState('GROOVE', now, 'Consistent beat & moderate energy');
          }
          break;

        case 'GROOVE':
          if (inState < 1800 && !isStrongImpact) break;
          if (inState > 2000 && this.buildupScore > 0.22 && tr > p.buildupSlope * sens && this.fastEnergy > e + 0.01) {
            this._setState('BUILD_UP', now, 'Sustained energy & rhythm build-up');
          } else if (e >= peakEnter && b > 0.48 && this.buildupScore < 0.20 && (this.beatRate > RHYTHM_STRONG || isStrongImpact)) {
            this._setState('PEAK', now, 'Sustained high energy & strong bass');
          } else if (e < grooveExit && b < 0.18 && tr < -0.22) {
            this._setState('BREAKDOWN', now, 'Sudden energy & bass drop');
          } else if (tr < -0.06 && e < grooveExit && inState > 2400) { // songs often fade out with the beat still playing
            this._setState('OUTRO', now, 'Gradual energy decline from groove');
          }
          break;

        case 'BUILD_UP':
          if (e >= peakEnter && b > 0.50 && inState > 1100) {
            this._setState('PEAK', now, 'Build-up climax reached PEAK');
            this.buildupScore = 0;
          } else if (tr < -0.15 && e < grooveEnter && inState > 1800) {
            this._setState('BREAKDOWN', now, 'Build-up resolved into breakdown');
            this.buildupScore = 0;
          } else if (this.buildupScore < 0.15 && inState > 2600) {
            this._setState('GROOVE', now, 'Energy stabilized into groove');
          }
          break;

        case 'PEAK':
          if (inState < 2000) break;
          if (isVocalBreakdown || (((this.fastEnergy < peakExit - 0.18 && f.bass < 0.22) || e < peakExit - 0.14 || (b < 0.18 && rhythmStopped)) && tr < -0.04)) {
            this._setState('BREAKDOWN', now, isVocalBreakdown ? 'Vocal/pad breakdown (bass & drums dropped)' : 'Sudden energy/bass drop after peak');
          } else if (e < peakExit && tr > -0.10 && inState > 2800) {
            this._setState('GROOVE', now, 'Energy settled from peak to groove');
          }
          break;

        case 'BREAKDOWN':
          if (inState < 1800 && !isStrongImpact) break;
          if (this.buildupScore > 0.45 && tr > p.buildupSlope * sens) {
            this._setState('BUILD_UP', now, 'Energy rebuilding after breakdown');
          } else if (e >= peakEnter && b > 0.50 && isStrongImpact) {
            this._setState('PEAK', now, 'Sudden return to high energy');
          } else if (e >= grooveEnter + 0.04 && this.beatRate > RHYTHM_PRESENT) {
            this._setState('GROOVE', now, 'Rhythm returned after breakdown');
          } else if (tr < -0.08 && e < 0.14 && inState > 3200) {
            this._setState('OUTRO', now, 'Continuing fade into outro');
          } else if (e < 0.22 && inState > 3800) {
            this._setState('AMBIENT', now, 'Settled into calm ambient');
          }
          break;

        case 'OUTRO':
          if (e >= grooveEnter + 0.05 && tr > 0.05) {
            this._setState('GROOVE', now, 'Music energy resumed');
          } else if (e >= 0.06 && tr > -0.02 && this.silenceMs < 600 && inState > 3000) {
            this._setState('AMBIENT', now, 'Stabilized at low atmospheric level');
          }
          break;
      }
    }
  }

  /* ======================== BeatMixer (Beat Sync "Auto Mix") ======================== */
  // Rotates through the beat modes to suit the music. Ids match BeatMode in src/main.cpp.
  const BM = { JUMP: 0, RANDOM: 1, PUNCH: 2, PARTY: 3, WARMCOOL: 4, SPECTRUM: 5, GROOVE: 6 };
  const MIX_POOLS = {
    calm:   [BM.GROOVE, BM.PUNCH], // the two that can fade slowly with no kick
    groove: [BM.JUMP, BM.WARMCOOL, BM.SPECTRUM, BM.RANDOM, BM.PUNCH, BM.GROOVE, BM.PARTY],
    build:  [BM.SPECTRUM, BM.PUNCH, BM.RANDOM, BM.JUMP],
    peak:   [BM.PARTY, BM.RANDOM, BM.JUMP, BM.SPECTRUM, BM.PUNCH]
  };
  const MIX_BEATS = 16;       // change mode every 16 beats...
  const MIX_MIN_MS = 6000;    // ...but not faster than this
  const MIX_MAX_MS = 20000;   // ...and at least this often without a clear beat

  class BeatMixer {
    constructor() { this.reset(0); }

    reset(nowMs) {
      this.group = 'calm';
      this.mode = BM.GROOVE;
      this.sinceMs = nowMs || 0;
      this.lastMs = nowMs || 0;
      this.beats = 0;
      this.hueBeats = 0;
      this.turn = 1;
      this.rolling = false;
      this.used = new Array(7).fill(0); // turn each mode was last used
      this.used[this.mode] = 1;
      this.hue = 0;                     // color for Kick Punch, walks the whole wheel
      this.looks = {};                  // the mode and color each kind of section got in this song
      this.label = '';
      this.turnTo = '';
    }

    // The song plan says a new section starts. The same kind of section gets the same look again,
    // so every chorus is recognizable.
    enter(label) { this.turnTo = this.label = label; }

    // Returns true when the mode or the calm/normal group changed
    // rolling: fast repeated hits, drawn as Kick Punch in one held color with a nonstop strobe
    update(a, kick, nowMs, rolling) {
      if (rolling) kick = false; // the color only moves on kicks
      const dt = clamp(nowMs - this.lastMs, 0, 200);
      this.lastMs = nowMs;
      const group = a.calm ? 'calm' : (a.state === 'PEAK' ? 'peak' : (a.state === 'BUILD_UP' ? 'build' : 'groove'));
      if (kick) this.beats++;
      if (group === 'calm') this.hue = (this.hue + dt * 0.014) % 360; // full color circle in ~26 s
      else if (kick && ++this.hueBeats % 4 === 0) this.hue = (this.hue + 137.5) % 360;

      const held = nowMs - this.sinceMs;
      const calmEdge = (group === 'calm') !== (this.group === 'calm');
      const rollStart = !!rolling && !this.rolling && group !== 'calm' && this.mode !== BM.PUNCH;
      this.rolling = !!rolling;
      const planned = this.turnTo;
      this.turnTo = '';
      const due = calmEdge || rollStart || !!planned ||
        (group !== this.group && held > 2000 && (kick || held > 4000)) ||
        (kick && this.beats >= MIX_BEATS && held > MIX_MIN_MS) ||
        held > MIX_MAX_MS;
      if (!due) return false;
      if (this.rolling && this.mode === BM.PUNCH && group !== 'calm') return false; // stay until the roll ends

      // Least recently used mode in the pool, so every mode gets its turn
      let next = -1;
      for (const m of MIX_POOLS[group]) {
        if (m !== this.mode && (next < 0 || this.used[m] < this.used[next])) next = m;
      }
      if (rollStart) next = BM.PUNCH;
      else if (planned && group !== 'calm') {
        const look = this.looks[planned];
        if (look) { next = look.mode; this.hue = look.hue; }
        else {
          this.hue = (this.hue + 137.5) % 360;
          this.looks[planned] = { mode: next, hue: this.hue };
        }
      }
      this.group = group;
      this.mode = next;
      this.used[next] = ++this.turn;
      this.sinceMs = nowMs;
      this.beats = 0;
      return true;
    }

    color() {
      const ch = (n) => {
        const k = (n + this.hue / 60) % 6;
        return Math.round(255 * (1 - clamp(Math.min(k, 4 - k), 0, 1)));
      };
      return [ch(5), ch(3), ch(1)];
    }
  }

  /* ======================== DropDetector ======================== */
  // True while the sound has suddenly fallen by 80% or more (-14 dB). A normal gap between two
  // beats does not count: it must be quieter than the song's usual gaps, or last over a beat.
  const DROP_DB = 14;
  const DROP_MAX_MS = 4000; // afterwards a quiet part gets slow effects instead of darkness
  const SILENT_DB = -60;    // real silence stays dark until the sound returns

  class DropDetector {
    constructor() { this.reset(); }

    reset() {
      this.active = false;
      this.env = -120;
      this.lastMs = 0;
      this.lowSinceMs = 0;
      this.ref = -120;
      this.bins = []; // { ms, max, min } per 250 ms over the last 2.5 s
    }

    update(nowMs, db, beatGapMs) {
      const dt = this.lastMs ? clamp(nowMs - this.lastMs, 0, 200) : 0;
      this.lastMs = nowMs;
      this.env = Math.max(db, this.env - dt * 0.25); // ignores gaps of a few ms

      if (this.active) {
        const back = this.env > this.ref - DROP_DB + 4;
        if (back || (nowMs - this.sinceMs > DROP_MAX_MS && this.env > SILENT_DB)) {
          this.active = false;
          this.lowSinceMs = 0;
          this.bins = [];
        }
        return this.active;
      }

      if (!this.lowSinceMs) {
        this.ref = this.bins.length ? Math.max(...this.bins.map(b => b.max)) : -120;
        this.floor = this.bins.length > 1 ? Math.min(...this.bins.slice(0, -1).map(b => b.min)) : -120;
      }
      const low = this.bins.length >= 6 && this.ref > -45 && this.env < this.ref - DROP_DB;
      if (low) {
        if (!this.lowSinceMs) this.lowSinceMs = nowMs;
        const lowMs = nowMs - this.lowSinceMs;
        if ((lowMs >= 90 && this.env < this.floor - 6) || lowMs >= Math.max(450, (beatGapMs || 800) * 1.15)) {
          this.active = true;
          this.sinceMs = nowMs;
          return true;
        }
      } else this.lowSinceMs = 0;

      const last = this.bins[this.bins.length - 1];
      if (!last || nowMs - last.ms >= 250) {
        this.bins.push({ ms: nowMs, max: this.env, min: this.env });
        if (this.bins.length > 10) this.bins.shift();
      } else {
        last.max = Math.max(last.max, this.env);
        last.min = Math.min(last.min, this.env);
      }
      return false;
    }
  }

  const exported = { STYLES, MusicStateAnalyzer, BeatMixer, DropDetector, MIX_POOLS };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.MusicMood = exported;
})(typeof window !== 'undefined' ? window : globalThis);
