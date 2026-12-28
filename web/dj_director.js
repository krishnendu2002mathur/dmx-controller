/* ============================================================================
 * Intelligent DJ Lighting Director for Single RGB LED PAR Fixture
 * Modular components:
 *   1. LightingSettings       - Personalities, user prefs, effect toggles
 *   2. ColorPaletteManager    - State palettes, smooth interpolation, seeded PRNG
 *   3. MusicStateAnalyzer     - Normalized input, EMA smoothing, trends, 6-state FSM
 *   4. EffectEngine           - 9 reusable effects + priority-based resolver
 *   5. LightingDirector       - Choreography, anticipation/drop, 8 test scenarios
 *   6. LightingOutputController - Smooth output scaling & hardware callback bridge
 * ============================================================================ */
(function (root) {
  'use strict';

  const STATES = ['AMBIENT', 'GROOVE', 'BUILD_UP', 'PEAK', 'BREAKDOWN', 'OUTRO'];

  const PERSONALITIES = {
    chill: {
      label: 'Chill',
      brightScale: 0.72,
      minBright: 0.04,
      ambientBias: 0.08,
      peakThreshold: 0.74,
      grooveThreshold: 0.34,
      buildupSlope: 0.048,
      transitionScale: 1.55,
      pulseScale: 0.55,
      flashThreshold: 0.90,
      flashCooldownMs: 4200,
      blackoutChance: 0.45,
      allowStrobe: false,
      paletteBias: 'cool'
    },
    balanced: {
      label: 'Balanced',
      brightScale: 1.0,
      minBright: 0.05,
      ambientBias: 0.0,
      peakThreshold: 0.60,
      grooveThreshold: 0.25,
      buildupSlope: 0.034,
      transitionScale: 0.92,
      pulseScale: 1.20,
      flashThreshold: 0.62,
      flashCooldownMs: 1300,
      strobeCooldownMs: 2800,
      blackoutChance: 0.30,
      allowStrobe: true,
      paletteBias: 'auto'
    },
    party: {
      label: 'Party',
      brightScale: 1.12,
      minBright: 0.08,
      ambientBias: -0.05,
      peakThreshold: 0.52,
      grooveThreshold: 0.20,
      buildupSlope: 0.028,
      transitionScale: 0.70,
      pulseScale: 1.45,
      flashThreshold: 0.50,
      flashCooldownMs: 750,
      strobeCooldownMs: 1800,
      blackoutChance: 0.22,
      allowStrobe: true,
      paletteBias: 'auto'
    },
    aggressive: {
      label: 'Aggressive',
      brightScale: 1.20,
      minBright: 0.06,
      ambientBias: -0.08,
      peakThreshold: 0.46,
      grooveThreshold: 0.17,
      buildupSlope: 0.024,
      transitionScale: 0.52,
      pulseScale: 1.65,
      flashThreshold: 0.42,
      flashCooldownMs: 420,
      strobeCooldownMs: 1200,
      blackoutChance: 0.25,
      allowStrobe: true,
      paletteBias: 'auto'
    }
  };

  const STATE_PALETTES = {
    AMBIENT:   [[10, 32, 170], [0, 115, 130], [20, 145, 95], [58, 18, 175], [8, 78, 155]],
    GROOVE:    [[0, 210, 245], [0, 235, 110], [155, 25, 255], [240, 18, 165], [25, 95, 255], [255, 185, 0]],
    BUILD_UP:  [[240, 16, 150], [255, 95, 0], [255, 215, 0], [95, 255, 20], [255, 22, 22], [185, 25, 255]],
    PEAK:      [[255, 14, 24], [0, 240, 255], [15, 255, 65], [255, 0, 155], [255, 210, 0], [35, 85, 255], [255, 95, 0], [185, 0, 255]],
    BREAKDOWN: [[8, 28, 145], [0, 88, 115], [46, 14, 140], [10, 110, 80]],
    OUTRO:     [[38, 18, 140], [0, 72, 105], [10, 24, 120], [4, 12, 65]]
  };

  const OVERRIDE_PALETTES = {
    spectrum: [[255, 0, 20], [255, 105, 0], [255, 225, 0], [20, 255, 55], [0, 235, 245], [20, 85, 255], [175, 0, 255], [255, 0, 155]],
    cool:     [[8, 42, 220], [0, 195, 245], [0, 235, 130], [65, 25, 220]],
    warm:     [[255, 20, 12], [255, 95, 10], [255, 205, 15], [245, 15, 105]],
    purple:   [[95, 12, 215], [185, 20, 255], [245, 15, 155], [55, 15, 175]]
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
  function hexToRgb(hex) {
    if (!hex || hex.length < 7) return [255, 255, 255];
    return [parseInt(hex.slice(1, 3), 16) || 0, parseInt(hex.slice(3, 5), 16) || 0, parseInt(hex.slice(5, 7), 16) || 0];
  }
  function makeRng(seed) {
    let s = (seed >>> 0) || 0x9e3779b9;
    return function () {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ======================== 1. LightingSettings ======================== */
  class LightingSettings {
    constructor(storage) {
      this.storage = storage || null;
      this.enabled = false;
      this.engineMode = 'hybrid'; // hybrid | oculizer | classic
      this.personality = 'balanced';
      this.intensity = 0.85;
      this.paletteMode = 'auto'; // auto | cool | warm | purple | custom
      this.customColors = ['#ff1a66', '#6622ff', '#00ccff'];
      this.oculizer = {
        clusters: 5,
        adapt: true,
        melReactivity: 0.72
      };
      this.effects = {
        bassPulse: true,
        impactFlash: true,
        strobe: false,      // disabled by default for safety
        blackout: true,
        breathing: true,
        colorMorph: true
      };
      this.manualOverride = {
        active: false,
        color: [255, 255, 255],
        brightness: 1.0,
        strobe: 0
      };
      this.emergencyBlackout = false;
      this.advanced = {
        sensitivity: 0.55,          // 0.1..1.0
        transitionMs: 1800,         // 400..5000
        minBlackoutMs: 320,         // 150..2000
        pulseIntensity: 0.70,       // 0.1..1.0
        flashDurationMs: 150,       // 60..400
        maxBrightness: 1.0,         // 0.2..1.0
        effectIntensity: 0.85,      // 0.2..1.0
        anticipationWindowMs: 1400  // 500..3500
      };
      this.load();
    }

    getPersonality() {
      return PERSONALITIES[this.personality] || PERSONALITIES.balanced;
    }

    load() {
      if (!this.storage) return;
      try {
        const raw = this.storage.getItem('dmx_dj_settings');
        if (!raw) return;
        const d = JSON.parse(raw);
        if (typeof d.engineMode === 'string' && (d.engineMode === 'hybrid' || d.engineMode === 'oculizer' || d.engineMode === 'classic')) this.engineMode = d.engineMode;
        if (typeof d.personality === 'string' && PERSONALITIES[d.personality]) this.personality = d.personality;
        if (typeof d.intensity === 'number') this.intensity = clamp(d.intensity, 0.05, 1);
        if (typeof d.paletteMode === 'string') this.paletteMode = d.paletteMode;
        if (Array.isArray(d.customColors) && d.customColors.length === 3) this.customColors = d.customColors;
        if (d.oculizer) Object.assign(this.oculizer, d.oculizer);
        if (d.effects) Object.assign(this.effects, d.effects);
        if (d.advanced) Object.assign(this.advanced, d.advanced);
      } catch (e) {}
    }

    save() {
      if (!this.storage) return;
      try {
        this.storage.setItem('dmx_dj_settings', JSON.stringify({
          engineMode: this.engineMode,
          personality: this.personality,
          intensity: this.intensity,
          paletteMode: this.paletteMode,
          customColors: this.customColors,
          oculizer: this.oculizer,
          effects: this.effects,
          advanced: this.advanced
        }));
      } catch (e) {}
    }
  }

  /* ======================== 2. ColorPaletteManager ======================== */
  class ColorPaletteManager {
    constructor(settings, seed) {
      this.settings = settings;
      this.rng = makeRng(seed || 1337);
    }

    resetSeed(seed) {
      this.rng = makeRng(seed || 1337);
    }

    getPalette(state, clusterProfile) {
      const mode = this.settings.paletteMode;
      if (mode === 'custom') return this.settings.customColors.map(hexToRgb);
      if (mode !== 'auto' && OVERRIDE_PALETTES[mode]) return OVERRIDE_PALETTES[mode];
      const p = this.settings.getPersonality();
      if (clusterProfile && clusterProfile.palette && this.settings.engineMode !== 'classic') {
        if (p.paletteBias === 'cool' && state === 'AMBIENT') return OVERRIDE_PALETTES.cool;
        return clusterProfile.palette;
      }
      if (p.paletteBias === 'cool' && (state === 'AMBIENT' || state === 'GROOVE')) {
        return OVERRIDE_PALETTES.cool;
      }
      return STATE_PALETTES[state] || STATE_PALETTES.AMBIENT;
    }

    // Perceptually smooth RGB interpolation (gamma 2.0 space avoids muddy midpoints)
    interpolate(c1, c2, t, out) {
      const s = smoothstep(t);
      const o = out || [0, 0, 0];
      for (let i = 0; i < 3; i++) {
        const a = (c1[i] / 255) ** 2;
        const b = (c2[i] / 255) ** 2;
        o[i] = Math.round(Math.sqrt(clamp(lerp(a, b, s), 0, 1)) * 255);
      }
      return o;
    }

    samplePalette(state, phase, out, clusterProfile) {
      const pal = this.getPalette(state, clusterProfile);
      const n = pal.length;
      const p = ((phase % n) + n) % n;
      const i1 = Math.floor(p);
      const i2 = (i1 + 1) % n;
      return this.interpolate(pal[i1], pal[i2], p - i1, out);
    }

    pickAccentColor(state, avoidIndex, clusterProfile) {
      const pal = this.getPalette(state, clusterProfile);
      if (pal.length <= 1) return { color: pal[0], index: 0 };
      let idx = Math.floor(this.rng() * pal.length);
      if (idx === avoidIndex) idx = (idx + 1) % pal.length;
      return { color: pal[idx], index: idx };
    }
  }

  /* ======================== 3. MusicStateAnalyzer ======================== */
  class MusicStateAnalyzer {
    constructor(settings) {
      this.settings = settings;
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
      this.recentPeakEnergy = 0;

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
        rolloff: raw.rolloff != null ? clamp(Number(raw.rolloff), 0, 1) : clamp(centroid + 0.15, 0, 1),
        flatness: raw.flatness != null ? clamp(Number(raw.flatness), 0, 1) : 0.25,
        mfcc1: raw.mfcc1 != null ? clamp(Number(raw.mfcc1), -1, 1) : 0,
        mfcc2: raw.mfcc2 != null ? clamp(Number(raw.mfcc2), -1, 1) : 0,
        brightness: raw.centroid != null ? clamp(brightness * 0.45 + centroid * 0.55, 0, 1) : brightness,
        punch: raw.punch != null ? clamp(Number(raw.punch), 0, 1) : (raw.beat ? 0.65 : 0.2),
        beat: Boolean(raw.beat),
        beatPredicted: Boolean(raw.beatPredicted),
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
      this.recentPeakEnergy = Math.max(this.smoothEnergy, this.recentPeakEnergy * Math.exp(-dt / 8000));

      // Rhythm density in events/sec. Dividing by dt keeps it independent of the frame rate.
      // Beat Lock's predicted beats are excluded: they continue after the real kick has stopped.
      const realBeat = f.beat && !f.beatPredicted;
      if (realBeat || f.snare) {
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
      const p = this.settings.getPersonality();
      const sens = 0.7 + (1 - this.settings.advanced.sensitivity) * 0.6; // higher sensitivity = lower thresholds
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

      // Pre-drop anticipation dip detection during sustained build-up
      const anticipationDip =
        this.state === 'BUILD_UP' &&
        this.buildupScore > 0.55 &&
        (f.energy < this.smoothEnergy * 0.72 || (this.smoothBass < 0.18 && this.smoothMid > 0.28));

      // State transitions with hysteresis, min-duration & cooldown
      const prevState = this.state;
      this._evaluateTransitions(f, now, p, sens, isStrongImpact, isVocalBreakdown, rhythmStopped);
      this._updateCalm(now);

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
        anticipationDip,
        slowBeat: this.slowBeat,
        calm: this.calm,
        noStrobe: this.calm || this.slowBeat || this.lateHit,
        silenceMs: this.silenceMs,
        lastTransitionReason: this.lastTransitionReason
      };
    }

    _updateCalm(now) {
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

      const quiet = this.state === 'AMBIENT' || this.state === 'BREAKDOWN' || this.state === 'OUTRO';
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

  /* ======================== 4. EffectEngine ======================== */
  class EffectEngine {
    constructor(settings, palettes) {
      this.settings = settings;
      this.palettes = palettes;
      this.reset(0);
    }

    reset(nowMs) {
      // Smooth Color Fade (Effect 1)
      this.fade = { from: [10, 26, 155], to: [10, 26, 155], current: [10, 26, 155], startMs: nowMs || 0, durMs: 1800 };
      // Breathing (Effect 2)
      this.breathPhase = 0;
      // Bass Pulse (Effect 3)
      this.bassPulseVal = 0;
      this.bassPulseTarget = 0;
      // Groove Pulse (Effect 4)
      this.groovePulseVal = 0;
      // Impact Flash (Effect 5)
      this.flash = { active: false, startMs: 0, durMs: 150, color: [255, 255, 255], lastMs: -99999 };
      // Blackout (Effect 6)
      this.blackout = { active: false, startMs: 0, durMs: 0, fadeMs: 180, lastMs: -99999, reason: '' };
      // Color Morph (Effect 7)
      this.morphPhase = 0;
      // Strobe (Effect 8)
      this.strobe = { active: false, endMs: 0, freq: 180, lastMs: -99999 };
      // Randomized Accent (Effect 9)
      this.accent = { color: null, index: -1, endMs: 0 };
      // Set by the director each frame: slow or quiet music blocks strobe and flashes
      this.calm = false;
      this.slowBeat = false;
      this.noStrobe = false;
      // Smooth manual-override exit blend
      this.resumeBlend = { active: false, fromRgb: [0, 0, 0], fromBright: 0, startMs: 0, durMs: 650 };
      this._wasManual = false;
      this.lastOut = { r: 0, g: 0, b: 0, brightness: 0, strobe: 0, activeEffects: [], primaryEffect: 'Idle' };
    }

    // Effect 1: Smooth Color Fade (avoids restarting if target is unchanged)
    setTargetColor(rgb, nowMs, durMs) {
      const t = this.fade.to;
      if (Math.abs(t[0] - rgb[0]) < 4 && Math.abs(t[1] - rgb[1]) < 4 && Math.abs(t[2] - rgb[2]) < 4) return;
      this.fade.from = this.fade.current.slice();
      this.fade.to = rgb.slice();
      this.fade.startMs = nowMs;
      this.fade.durMs = Math.max(120, durMs || this.settings.advanced.transitionMs);
    }

    // Effect 3: Bass Pulse trigger
    triggerBassPulse(intensity) {
      if (!this.settings.effects.bassPulse) return;
      const cap = clamp(intensity * this.settings.advanced.pulseIntensity * this.settings.advanced.effectIntensity, 0, 1);
      this.bassPulseTarget = Math.max(this.bassPulseTarget, cap);
    }

    // Effect 4: Groove Pulse trigger
    triggerGroovePulse(intensity) {
      if (!this.settings.effects.bassPulse) return;
      const cap = clamp(intensity * this.settings.advanced.pulseIntensity * 0.65, 0, 0.75);
      this.groovePulseVal = Math.max(this.groovePulseVal, cap);
    }

    // Effect 5: Impact Flash trigger (force=true bypasses cooldown for drop impacts)
    triggerImpactFlash(nowMs, color, durMs, force) {
      if (!this.settings.effects.impactFlash) return false;
      if (this.calm && !force) return false;
      const p = this.settings.getPersonality();
      if (!force && nowMs - this.flash.lastMs < p.flashCooldownMs) return false;
      this.flash.active = true;
      this.flash.startMs = nowMs;
      this.flash.durMs = durMs || this.settings.advanced.flashDurationMs;
      this.flash.color = color ? color.slice() : [255, 252, 248];
      this.flash.lastMs = nowMs;
      return true;
    }

    // Effect 6: Intentional Blackout trigger
    triggerBlackout(nowMs, durMs, fadeMs, reason) {
      if (!this.settings.effects.blackout) return false;
      const minDur = this.settings.advanced.minBlackoutMs;
      this.blackout.active = true;
      this.blackout.startMs = nowMs;
      this.blackout.durMs = Math.max(minDur, durMs);
      this.blackout.fadeMs = fadeMs != null ? fadeMs : 160;
      this.blackout.lastMs = nowMs;
      this.blackout.reason = reason || 'Intentional blackout';
      return true;
    }

    cancelBlackout() {
      this.blackout.active = false;
    }

    // Effect 8: Short Strobe burst trigger (safety-gated)
    triggerStrobeBurst(nowMs, durMs, freq, force) {
      if (!this.settings.effects.strobe) return false;
      if (this.slowBeat || (this.noStrobe && !force)) return false;
      const p = this.settings.getPersonality();
      if (!p.allowStrobe) return false;
      const cd = p.strobeCooldownMs || 2800;
      if (!force && nowMs - this.strobe.lastMs < cd) return false;
      this.strobe.active = true;
      this.strobe.endMs = nowMs + clamp(durMs || 280, 120, 480);
      this.strobe.freq = clamp(freq || 195, 90, 240);
      this.strobe.lastMs = nowMs;
      return true;
    }

    // Effect 9: Controlled palette-constrained accent
    triggerAccent(state, nowMs, durMs, clusterProfile) {
      const pick = this.palettes.pickAccentColor(state, this.accent.index, clusterProfile);
      this.accent.color = pick.color;
      this.accent.index = pick.index;
      this.accent.endMs = nowMs + (durMs || 1800);
      this.setTargetColor(pick.color, nowMs, Math.min(700, this.settings.advanced.transitionMs * 0.5));
    }

    // Centralized priority resolver
    resolve(nowMs, dt, plan) {
      const activeList = [];
      let primary = 'Idle';
      const effInt = this.settings.advanced.effectIntensity;

      // Priority 1: Emergency / Manual Blackout
      if (this.settings.emergencyBlackout) {
        this.lastOut = { r: 0, g: 0, b: 0, brightness: 0, strobe: 0, activeEffects: ['Emergency Blackout'], primaryEffect: 'Blackout' };
        return this.lastOut;
      }

      // Priority 2: Manual User Override (with smooth exit resume)
      const mo = this.settings.manualOverride;
      if (mo.active) {
        this._wasManual = true;
        this.lastOut = {
          r: mo.color[0], g: mo.color[1], b: mo.color[2],
          brightness: clamp(mo.brightness, 0, 1),
          strobe: mo.strobe || 0,
          activeEffects: ['Manual Override'],
          primaryEffect: 'Manual Override'
        };
        return this.lastOut;
      } else if (this._wasManual) {
        this._wasManual = false;
        this.resumeBlend.active = true;
        this.resumeBlend.fromRgb = [this.lastOut.r, this.lastOut.g, this.lastOut.b];
        this.resumeBlend.fromBright = this.lastOut.brightness;
        this.resumeBlend.startMs = nowMs;
      }

      // Advance background Effect 7 (Color Morph) & Effect 1 (Smooth Color Fade)
      let baseColor = this.fade.current;
      if (this.settings.effects.colorMorph && plan.morphSpeed > 0 && nowMs >= this.accent.endMs) {
        this.morphPhase += (dt / 1000) * plan.morphSpeed;
        const morphed = this.palettes.samplePalette(plan.state, this.morphPhase, null, plan.clusterProfile);
        this.setTargetColor(morphed, nowMs, plan.transitionMs);
        activeList.push('Color Morph');
      } else if (nowMs < this.accent.endMs) {
        activeList.push('Palette Accent');
      }

      const fadeT = clamp((nowMs - this.fade.startMs) / this.fade.durMs, 0, 1);
      this.fade.current = this.palettes.interpolate(this.fade.from, this.fade.to, fadeT, this.fade.current);
      baseColor = this.fade.current;
      if (fadeT < 0.99) activeList.push('Color Fade');

      // Base brightness + Effect 2 (Breathing)
      let bright = plan.baseBrightness;
      if (this.settings.effects.breathing && plan.breathDepth > 0) {
        this.breathPhase += (dt / 1000) * plan.breathSpeed * Math.PI * 2;
        const s = (Math.sin(this.breathPhase) + 1) * 0.5;
        bright = lerp(plan.breathMin, plan.breathMax, s);
        activeList.push('Breathing');
        primary = 'Breathing';
      }

      // Effect 3 (Bass Pulse) & Effect 4 (Groove Pulse) — smooth attack/decay without clobbering color
      const attack = 1 - Math.exp(-dt / 26);
      const decay = Math.exp(-dt / (plan.pulseDecayMs || 240));
      this.bassPulseVal += (this.bassPulseTarget - this.bassPulseVal) * attack;
      this.bassPulseTarget *= decay;
      this.groovePulseVal *= Math.exp(-dt / 300);

      const pulseBoost = Math.max(this.bassPulseVal, this.groovePulseVal) * effInt;
      if (pulseBoost > 0.03) {
        bright = clamp(bright + pulseBoost * (1 - bright * 0.35), 0, 1);
        activeList.push(this.bassPulseVal >= this.groovePulseVal ? 'Bass Pulse' : 'Groove Pulse');
        primary = this.bassPulseVal >= this.groovePulseVal ? 'Bass Pulse' : 'Groove Pulse';
      }

      // Apply anticipation dip if choreography requested it
      if (plan.anticipationDim < 0.99) {
        bright *= plan.anticipationDim;
        activeList.push('Anticipation Dip');
        primary = 'Anticipation Dip';
      }

      let outR = baseColor[0], outG = baseColor[1], outB = baseColor[2];
      let outStrobe = 0;

      // Priority 5: Active Intentional Blackout (blocks lower-priority modulation)
      if (this.blackout.active) {
        const el = nowMs - this.blackout.startMs;
        if (el >= this.blackout.durMs) {
          this.blackout.active = false;
        } else {
          const fm = this.blackout.fadeMs;
          let factor = 0;
          if (fm > 0 && el < fm) factor = 1 - el / fm;
          else if (fm > 0 && el > this.blackout.durMs - fm) factor = (el - (this.blackout.durMs - fm)) / fm;
          bright *= clamp(factor, 0, 1);
          activeList.push('Blackout');
          primary = 'Blackout';
        }
      }

      // Priority 4: Strobe burst (only if enabled & not in blackout)
      if (!this.blackout.active && this.strobe.active) {
        if (nowMs >= this.strobe.endMs) {
          this.strobe.active = false;
        } else {
          outStrobe = this.strobe.freq;
          activeList.push('Strobe Burst');
          primary = 'Strobe Burst';
        }
      }

      // Priority 3: Impact Flash (overrides color/brightness briefly, smooth release)
      if (this.flash.active) {
        const el = nowMs - this.flash.startMs;
        if (el >= this.flash.durMs) {
          this.flash.active = false;
        } else {
          const k = 1 - smoothstep(el / this.flash.durMs);
          outR = Math.round(lerp(outR, this.flash.color[0], k));
          outG = Math.round(lerp(outG, this.flash.color[1], k));
          outB = Math.round(lerp(outB, this.flash.color[2], k));
          bright = Math.max(bright, lerp(bright, 1.0, k));
          activeList.push('Impact Flash');
          primary = 'Impact Flash';
        }
      }

      if (primary === 'Idle' && activeList.length) primary = activeList[0];

      // Master intensity & max brightness caps
      bright = clamp(bright * this.settings.intensity, 0, this.settings.advanced.maxBrightness);

      // Smooth blend when resuming from Manual Override
      if (this.resumeBlend.active) {
        const rt = (nowMs - this.resumeBlend.startMs) / this.resumeBlend.durMs;
        if (rt >= 1) {
          this.resumeBlend.active = false;
        } else {
          const s = smoothstep(rt);
          outR = Math.round(lerp(this.resumeBlend.fromRgb[0], outR, s));
          outG = Math.round(lerp(this.resumeBlend.fromRgb[1], outG, s));
          outB = Math.round(lerp(this.resumeBlend.fromRgb[2], outB, s));
          bright = lerp(this.resumeBlend.fromBright, bright, s);
        }
      }

      this.lastOut = {
        r: clamp(Math.round(outR), 0, 255),
        g: clamp(Math.round(outG), 0, 255),
        b: clamp(Math.round(outB), 0, 255),
        brightness: bright,
        strobe: outStrobe,
        activeEffects: activeList,
        primaryEffect: primary
      };
      return this.lastOut;
    }
  }

  /* ======================== 5. LightingDirector ======================== */
  const TEST_SCENARIOS = {
    intro:     { label: '1. Quiet Vocal Intro',     durMs: 6000, energy: 0.14, bass: 0.08, mid: 0.28, high: 0.15, bpm: 0 },
    groove:    { label: '2. Medium Groove',         durMs: 6000, energy: 0.42, bass: 0.44, mid: 0.40, high: 0.35, bpm: 120 },
    buildup:   { label: '3. Rising Build-Up',       durMs: 6000, energy: 0.32, energyEnd: 0.78, bass: 0.30, bassEnd: 0.68, mid: 0.55, high: 0.50, bpm: 128, accel: true },
    drop:      { label: '4. Bass Impact / Drop',    durMs: 4000, energy: 0.90, bass: 0.92, mid: 0.78, high: 0.80, bpm: 128, impactStart: true },
    peak:      { label: '5. Sustained Peak',        durMs: 6000, energy: 0.82, bass: 0.80, mid: 0.74, high: 0.70, bpm: 128 },
    breakdown: { label: '6. Sudden Breakdown',      durMs: 5000, energy: 0.16, bass: 0.08, mid: 0.30, high: 0.18, bpm: 0 },
    quiet:     { label: '7. Quiet Instrumental',    durMs: 5000, energy: 0.12, bass: 0.06, mid: 0.22, high: 0.14, bpm: 0 },
    outro:     { label: '8. Gradual Outro',         durMs: 6000, energy: 0.26, energyEnd: 0.01, bass: 0.15, bassEnd: 0.0, mid: 0.20, high: 0.10, bpm: 0 }
  };
  const JOURNEY_ORDER = ['intro', 'groove', 'buildup', 'drop', 'peak', 'breakdown', 'quiet', 'outro'];

  class LightingDirector {
    constructor(opts) {
      opts = opts || {};
      this.settings = new LightingSettings(opts.storage);
      this.palettes = new ColorPaletteManager(this.settings, opts.seed || 1337);
      this.analyzer = new MusicStateAnalyzer(this.settings);
      this.effects = new EffectEngine(this.settings, this.palettes);
      this.output = new LightingOutputController(opts.onOutput);
      const Oc = root.OculizerEngine || (typeof require === 'function' ? null : null);
      this.clusterer = Oc ? new Oc.OnlineSceneClusterer({
        k: this.settings.oculizer.clusters,
        adaptEnabled: this.settings.oculizer.adapt
      }) : null;
      this.simMel = Oc ? new Oc.MelSpectralAnalyzer() : null;
      this.lastAnalysis = null;
      this.lastCluster = null;
      this.lastBeatAccentMs = 0;
      this.lastAmbientRollMs = 0;
      this.preDropBlackoutDone = false;
      this.sim = { active: false, key: null, journey: false, journeyIdx: 0, startMs: 0, lastBeatMs: 0 };
    }

    reset(nowMs) {
      this.palettes.resetSeed(1337);
      this.analyzer.reset(nowMs || 0);
      this.effects.reset(nowMs || 0);
      if (this.clusterer) this.clusterer.reset(nowMs || 0);
      if (this.simMel) this.simMel.reset();
      this.lastCluster = null;
      this.lastBeatAccentMs = nowMs || 0;
      this.lastAmbientRollMs = nowMs || 0;
      this.preDropBlackoutDone = false;
    }

    recluster(nowMs) {
      return this.clusterer ? this.clusterer.recluster(nowMs) : false;
    }

    resetClusters(nowMs) {
      if (this.clusterer) this.clusterer.reset(nowMs || 0);
    }

    setClusterCount(k, nowMs) {
      this.settings.oculizer.clusters = clamp(Math.round(k), 3, 8);
      if (this.clusterer) this.clusterer.setK(this.settings.oculizer.clusters, nowMs);
      this.settings.save();
    }

    startScenario(key, nowMs) {
      if (key === 'journey') {
        this.sim = { active: true, key: JOURNEY_ORDER[0], journey: true, journeyIdx: 0, startMs: nowMs, lastBeatMs: 0 };
      } else if (TEST_SCENARIOS[key]) {
        this.sim = { active: true, key, journey: false, journeyIdx: 0, startMs: nowMs, lastBeatMs: 0 };
      }
      this.settings.enabled = true;
      this.settings.manualOverride.active = false;
    }

    stopScenario() {
      this.sim.active = false;
      this.sim.journey = false;
      this.sim.key = null;
    }

    generateSimulatedFrame(nowMs) {
      const sc = TEST_SCENARIOS[this.sim.key];
      if (!sc) return null;
      let el = nowMs - this.sim.startMs;
      if (el >= sc.durMs) {
        if (this.sim.journey) {
          this.sim.journeyIdx = (this.sim.journeyIdx + 1) % JOURNEY_ORDER.length;
          this.sim.key = JOURNEY_ORDER[this.sim.journeyIdx];
          this.sim.startMs = nowMs;
          el = 0;
        } else {
          this.sim.startMs = nowMs;
          el = 0;
        }
      }
      const cur = TEST_SCENARIOS[this.sim.key];
      const u = clamp(el / cur.durMs, 0, 1);
      const energy = cur.energyEnd != null ? lerp(cur.energy, cur.energyEnd, u) : cur.energy;
      const bass = cur.bassEnd != null ? lerp(cur.bass, cur.bassEnd, u) : cur.bass;
      let beat = false;
      let beatStrength = 0;
      if (cur.impactStart && el < 120) {
        beat = true;
        beatStrength = 1.0;
      } else if (cur.bpm > 0) {
        const mult = cur.accel ? lerp(1, 2.0, u) : 1;
        const period = 60000 / (cur.bpm * mult);
        if (nowMs - this.sim.lastBeatMs >= period) {
          this.sim.lastBeatMs = nowMs;
          beat = true;
          beatStrength = clamp(bass + 0.2, 0.35, 1.0);
        }
      }
      const baseFrame = {
        energy: clamp(energy + (beat ? 0.12 : 0), 0, 1),
        bass: clamp(bass + (beat ? 0.16 : 0), 0, 1),
        mid: cur.mid,
        high: cur.high,
        beat,
        snare: beat && Math.floor(el / 500) % 2 === 1,
        beatStrength,
        beatConfidence: cur.bpm > 0 ? 0.85 : 0.1,
        bpm: cur.bpm,
        audioActive: energy > 0.02,
        timestamp: nowMs
      };
      if (this.simMel) {
        const mf = this.simMel.synthesizeFromSim(baseFrame, nowMs / 1000);
        baseFrame.centroid = mf.centroid;
        baseFrame.rolloff = mf.rolloff;
        baseFrame.flatness = mf.flatness;
        baseFrame.spectralFlux = mf.spectralFlux;
        baseFrame.flux = mf.spectralFlux;
        baseFrame.mfcc1 = mf.mfcc[1] || 0;
        baseFrame.mfcc2 = mf.mfcc[2] || 0;
      }
      return baseFrame;
    }

    step(rawFrame) {
      const a = this.analyzer.update(rawFrame);
      this.lastAnalysis = a;
      const now = a.frame.timestamp;
      const p = this.settings.getPersonality();
      const transMs = this.settings.advanced.transitionMs * p.transitionScale * (a.calm ? 1.6 : 1);
      this.effects.calm = a.calm;
      this.effects.slowBeat = a.slowBeat;
      this.effects.noStrobe = a.noStrobe;
      if (a.slowBeat) this.effects.strobe.active = false;

      // Update Oculizer online PCA + K-Means scene clusterer
      let cl = null;
      if (this.clusterer) {
        this.clusterer.adaptEnabled = !!this.settings.oculizer.adapt;
        cl = this.clusterer.update(a.frame, now);
        this.lastCluster = cl;
      }
      const useCluster = cl && this.settings.engineMode !== 'classic';
      const clusterProfile = useCluster ? cl.profile : null;

      // React to state transitions or learned scene-cluster shifts
      if (this.settings.engineMode === 'oculizer' && cl) {
        if (cl.clusterChanged) {
          const pal = this.palettes.getPalette(a.state, clusterProfile);
          this.effects.setTargetColor(pal[0], now, Math.min(900, transMs * 0.55));
          if (a.isStrongImpact && this.settings.personality !== 'chill') {
            this.effects.triggerImpactFlash(now, [255, 255, 255], this.settings.advanced.flashDurationMs);
          }
        }
      } else {
        if (a.stateChanged) {
          this._onStateEnter(a, now, p, transMs, clusterProfile);
        } else if (useCluster && cl.clusterChanged && a.state !== 'BUILD_UP') {
          const pal = this.palettes.getPalette(a.state, clusterProfile);
          this.effects.setTargetColor(pal[0], now, Math.min(1200, transMs * 0.7));
        }
      }

      // Build choreography plan (Pure Oculizer vs. Hybrid/Classic FSM)
      const plan = (this.settings.engineMode === 'oculizer' && cl)
        ? this._choreographOculizer(a, cl, now, p, transMs)
        : this._choreograph(a, now, p, transMs, clusterProfile);

      if (a.calm) { // slow music: long soft pulses and slower color drift
        plan.morphSpeed *= 0.6;
        plan.pulseDecayMs = Math.max(plan.pulseDecayMs, 480);
      }

      // Resolve prioritized effects
      const out = this.effects.resolve(now, a.dt, plan);

      // Emit to hardware output controller when enabled (or manual/emergency override active)
      if (this.settings.enabled || this.settings.emergencyBlackout) {
        this.output.emit(out, now);
      }

      return { analysis: a, cluster: cl, output: out };
    }

    _onStateEnter(a, now, p, transMs, clusterProfile) {
      const pal = this.palettes.getPalette(a.state, clusterProfile);
      if (a.state === 'PEAK') {
        // Cancel any pre-drop blackout immediately so the drop hits at 100% with zero lag!
        this.effects.cancelBlackout();
        this.preDropBlackoutDone = false;
        this.effects.setTargetColor(pal[0], now, Math.min(220, transMs * 0.2));
        if (a.prevState === 'BUILD_UP' || a.isStrongImpact || this.settings.personality !== 'chill') {
          this.effects.triggerImpactFlash(now, [255, 255, 255], Math.max(180, this.settings.advanced.flashDurationMs * 1.3), true);
          if (this.settings.effects.strobe && (a.prevState === 'BUILD_UP' || a.frame.bass > 0.60)) {
            this.effects.triggerStrobeBurst(now, 340, 210, true);
          }
        }
      } else if (a.state === 'BREAKDOWN') {
        this.preDropBlackoutDone = false;
        this.effects.setTargetColor(pal[0], now, 500);
        this.effects.triggerBlackout(now, Math.max(500, this.settings.advanced.minBlackoutMs), 180, 'Breakdown contrast');
      } else if (a.state === 'BUILD_UP') {
        this.preDropBlackoutDone = false;
        this.effects.setTargetColor(pal[0], now, transMs * 0.65);
      } else if (a.state === 'OUTRO') {
        this.preDropBlackoutDone = false;
        this.effects.setTargetColor(pal[0], now, transMs * 1.2);
      } else {
        this.preDropBlackoutDone = false;
        this.effects.setTargetColor(pal[0], now, transMs);
      }
    }

    // Pure Oculizer choreography: driven by learned K-Means scene cluster + Mel-FFT reactivity
    _choreographOculizer(a, cl, now, p, transMs) {
      const f = a.frame;
      const prof = cl.profile;
      const react = clamp(this.settings.oculizer.melReactivity, 0.1, 1.0);
      const silenceFade = a.silenceMs > 1800 ? clamp(1 - (a.silenceMs - 1800) / 3500, 0, 1) : 1;

      // Combine learned cluster intensity profile with live Mel energy & spectral centroid
      const melEnergy = clamp(a.smoothEnergy * 0.72 + f.spectralFlux * 0.28, 0, 1);
      const baseB = clamp(
        lerp(0.10, (0.14 + melEnergy * 0.68) * prof.brightScale, react) * p.brightScale * silenceFade,
        silenceFade < 0.05 ? 0 : p.minBright,
        0.86
      );

      const plan = {
        state: a.state,
        clusterProfile: prof,
        baseBrightness: baseB,
        breathDepth: (prof.breath && a.smoothEnergy < 0.30 && silenceFade > 0.2) ? 1 : 0,
        breathMin: clamp(0.05 * p.brightScale, 0.03, 0.14),
        breathMax: clamp(0.24 * prof.brightScale * p.brightScale, 0.12, 0.34),
        breathSpeed: 0.10 + f.centroid * 0.06,
        morphSpeed: (prof.morphSpeed * (0.65 + f.spectralFlux * 1.15 * react)) / p.transitionScale,
        transitionMs: transMs * lerp(1.1, 0.65, f.spectralFlux),
        pulseDecayMs: lerp(260, 130, prof.pulseBias),
        anticipationDim: 1.0
      };

      if (f.beat && silenceFade > 0.5) {
        const pwr = (0.35 + f.bass * 0.60) * prof.pulseBias * p.pulseScale;
        this.effects.triggerBassPulse(pwr);
        if (now - this.lastBeatAccentMs > (2600 - prof.pulseBias * 900) * p.transitionScale && f.beatStrength > 0.45) {
          this.lastBeatAccentMs = now;
          this.effects.triggerAccent(a.state, now, 1400, prof);
        }
      }
      if ((a.isStrongImpact || (f.snare && f.spectralFlux > 0.48)) && this.settings.personality !== 'chill') {
        if (f.beatStrength >= p.flashThreshold || f.spectralFlux > 0.65) {
          this.effects.triggerImpactFlash(now, [255, 252, 248]);
        }
      }
      if (this.settings.effects.strobe && prof.pulseBias >= 0.90 && a.isStrongImpact && f.bass > 0.68) {
        this.effects.triggerStrobeBurst(now, 240, 205);
      }
      return plan;
    }

    _choreograph(a, now, p, transMs, clusterProfile) {
      const f = a.frame;
      const plan = {
        state: a.state,
        clusterProfile: clusterProfile || null,
        baseBrightness: 0.15,
        breathDepth: 0,
        breathMin: 0.06,
        breathMax: 0.18,
        breathSpeed: 0.12,
        morphSpeed: 0.08,
        transitionMs: transMs,
        pulseDecayMs: 240,
        anticipationDim: 1.0
      };

      switch (a.state) {
        case 'AMBIENT':
          plan.baseBrightness = clamp(0.11 * p.brightScale, p.minBright, 0.22);
          plan.breathDepth = 1;
          plan.breathMin = clamp(0.05 * p.brightScale, 0.03, 0.12);
          plan.breathMax = clamp(0.20 * p.brightScale, 0.10, 0.26);
          plan.breathSpeed = 0.10;
          plan.morphSpeed = 0.06;
          // Occasional intentional atmospheric blackout: one roll per 11 s window, not one per frame
          if (a.timeInStateMs > 5500 && now - this.lastAmbientRollMs > 11000 && a.smoothEnergy < 0.14) {
            this.lastAmbientRollMs = now;
            if (this.palettes.rng() < p.blackoutChance) {
              this.effects.triggerBlackout(now, 650, 260, 'Ambient pause');
            }
          }
          break;

        case 'GROOVE':
          // Slightly lower resting floor so beat punches pop visibly on the PAR
          plan.baseBrightness = clamp((0.18 + a.smoothEnergy * 0.24) * p.brightScale, 0.14, 0.48);
          plan.morphSpeed = 0.16 / p.transitionScale;
          plan.pulseDecayMs = 210;
          if (f.beat) {
            this.effects.triggerGroovePulse((0.40 + a.smoothEnergy * 0.50) * p.pulseScale);
            if (f.bass > 0.45) this.effects.triggerBassPulse((0.45 + f.bass * 0.45) * p.pulseScale);
            if (now - this.lastBeatAccentMs > 2800 * p.transitionScale && f.beatStrength > 0.48) {
              this.lastBeatAccentMs = now;
              this.effects.triggerAccent('GROOVE', now, 1800, clusterProfile);
            }
          }
          if (f.snare && this.settings.personality !== 'chill' && f.energy > 0.35) {
            this.effects.triggerImpactFlash(now, [255, 240, 255], Math.round(this.settings.advanced.flashDurationMs * 0.75));
          }
          break;

        case 'BUILD_UP': {
          const prog = clamp(Math.max(a.buildupScore, a.timeInStateMs / 4800), 0, 1);
          plan.baseBrightness = clamp(lerp(0.24, 0.78, prog) * p.brightScale, 0.20, 0.85);
          plan.morphSpeed = lerp(0.22, 0.55, prog) / p.transitionScale;
          plan.pulseDecayMs = lerp(210, 95, prog);
          if (f.beat || (prog > 0.40 && f.snare) || (prog > 0.68 && f.hat)) {
            this.effects.triggerBassPulse(lerp(0.45, 0.95, prog) * p.pulseScale);
          }
          if (prog > 0.55 && f.snare && this.settings.personality !== 'chill') {
            this.effects.triggerImpactFlash(now, [255, 220, 245], 95);
          }
          if (this.settings.effects.strobe && prog > 0.62 && prog < 0.82 && f.snare) {
            this.effects.triggerStrobeBurst(now, 180, 215);
          }
          // Pre-drop HARD BLACKOUT right before the drop for dramatic contrast!
          const readyForPreDrop = a.timeInStateMs > Math.max(450, this.settings.advanced.anticipationWindowMs * 0.35);
          if (!this.preDropBlackoutDone && readyForPreDrop && (a.anticipationDip || prog >= 0.58)) {
            this.preDropBlackoutDone = true;
            this.effects.triggerBlackout(now, 420, 25, 'Pre-drop blackout');
          } else if (a.anticipationDip && readyForPreDrop) {
            plan.anticipationDim = 0.0;
          }
          break;
        }

        case 'PEAK':
          // Dynamic 45-68% floor so kicks & flashes slam dramatically to 100%!
          plan.baseBrightness = clamp((0.46 + a.smoothEnergy * 0.26) * p.brightScale, 0.42, 0.78);
          plan.morphSpeed = 0.34 / p.transitionScale;
          plan.pulseDecayMs = 145;
          if (f.beat) {
            this.effects.triggerBassPulse(clamp((0.70 + f.bass * 0.40) * p.pulseScale, 0.50, 1.0));
            if (now - this.lastBeatAccentMs > 1600 * p.transitionScale && f.beatStrength > 0.52) {
              this.lastBeatAccentMs = now;
              this.effects.triggerAccent('PEAK', now, 1200, clusterProfile);
            }
          }
          if ((a.isStrongImpact || f.snare) && (f.beatStrength >= p.flashThreshold || f.snare)) {
            this.effects.triggerImpactFlash(now, [255, 252, 248]);
          }
          if (this.settings.effects.strobe && (f.beat || f.snare) && (f.bass > 0.68 || a.smoothEnergy > 0.72)) {
            this.effects.triggerStrobeBurst(now, 260, 205);
          }
          break;

        case 'BREAKDOWN':
          plan.baseBrightness = clamp(lerp(0.06, 0.18, clamp(a.timeInStateMs / 4000, 0, 1)) * p.brightScale, 0.04, 0.22);
          plan.breathDepth = 1;
          plan.breathMin = 0.04;
          plan.breathMax = 0.16;
          plan.breathSpeed = 0.09;
          plan.morphSpeed = 0.05;
          break;

        case 'OUTRO': {
          const fadeOut = clamp(1 - a.timeInStateMs / 5500, 0, 1);
          plan.baseBrightness = clamp(0.18 * fadeOut * p.brightScale, 0, 0.20);
          plan.morphSpeed = 0.03;
          if (a.silenceMs > 3800 && fadeOut < 0.05) {
            plan.baseBrightness = 0;
          }
          break;
        }
      }
      return plan;
    }
  }

  /* ======================== BeatMixer (Beat Sync "Auto Mix") ======================== */
  // Rotates through all 7 ESP32 beat modes to suit the music. Mode ids match BeatMode in src/main.cpp.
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
      this.used = new Array(7).fill(0); // turn each mode was last used
      this.used[this.mode] = 1;
      this.hue = 0;                     // color for Kick Punch, walks the whole wheel
    }

    // Returns true when the mode or the calm/normal group changed
    update(a, kick, nowMs) {
      const dt = clamp(nowMs - this.lastMs, 0, 200);
      this.lastMs = nowMs;
      const group = a.calm ? 'calm' : (a.state === 'PEAK' ? 'peak' : (a.state === 'BUILD_UP' ? 'build' : 'groove'));
      if (kick) this.beats++;
      if (group === 'calm') this.hue = (this.hue + dt * 0.014) % 360; // full color circle in ~26 s
      else if (kick && ++this.hueBeats % 4 === 0) this.hue = (this.hue + 137.5) % 360;

      const held = nowMs - this.sinceMs;
      const calmEdge = (group === 'calm') !== (this.group === 'calm');
      const due = calmEdge ||
        (group !== this.group && held > 2000 && (kick || held > 4000)) ||
        (kick && this.beats >= MIX_BEATS && held > MIX_MIN_MS) ||
        held > MIX_MAX_MS;
      if (!due) return false;

      // Least recently used mode in the pool, so every mode gets its turn
      let next = -1;
      for (const m of MIX_POOLS[group]) {
        if (m !== this.mode && (next < 0 || this.used[m] < this.used[next])) next = m;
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

  /* ======================== 6. LightingOutputController ======================== */
  class LightingOutputController {
    constructor(onEmit) {
      this.onEmit = onEmit || null;
      this.lastSentMs = 0;
      this.lastSent = [-1, -1, -1, -1, -1];
    }

    emit(out, nowMs) {
      if (!this.onEmit) return;
      const br = clamp(Math.round(out.brightness * 255), 0, 255);
      const cur = [br, out.r, out.g, out.b, out.strobe || 0];
      const changed =
        Math.abs(cur[0] - this.lastSent[0]) >= 2 ||
        Math.abs(cur[1] - this.lastSent[1]) >= 2 ||
        Math.abs(cur[2] - this.lastSent[2]) >= 2 ||
        Math.abs(cur[3] - this.lastSent[3]) >= 2 ||
        cur[4] !== this.lastSent[4];
      if (!changed && (nowMs - this.lastSentMs) < 250) return;
      if ((nowMs - this.lastSentMs) < 28 && cur[0] !== 0 && cur[4] === this.lastSent[4]) return;
      this.lastSentMs = nowMs;
      this.lastSent = cur;
      this.onEmit(cur[0], cur[1], cur[2], cur[3], cur[4]);
    }
  }

  const exported = {
    STATES,
    PERSONALITIES,
    TEST_SCENARIOS,
    JOURNEY_ORDER,
    LightingSettings,
    ColorPaletteManager,
    MusicStateAnalyzer,
    EffectEngine,
    LightingDirector,
    LightingOutputController,
    BeatMixer,
    MIX_POOLS
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.DJDirector = exported;
})(typeof window !== 'undefined' ? window : globalThis);
