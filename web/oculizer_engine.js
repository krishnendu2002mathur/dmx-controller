/* ============================================================================
 * Oculizer-Inspired Browser Audio Feature & Adaptive Scene Clustering Engine
 * Zero external dependencies — runs completely offline in the browser at <1 ms/frame.
 *
 * Components:
 *   1. MelSpectralAnalyzer  - 24-band HTK Mel filterbank, 8 MFCCs (DCT-II),
 *                             spectral centroid, 85% rolloff, flatness, Mel flux
 *   2. OnlineSceneClusterer - 10D acoustic embedding, online 2D PCA projection,
 *                             adaptive K-Means / K-Means++ scene clustering with
 *                             semantic auto-labeling & hysteresis
 * ============================================================================ */
(function (root) {
  'use strict';

  const NUM_MEL = 24;
  const NUM_MFCC = 8;
  const FEAT_DIM = 10;

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function hzToMel(f) { return 2595 * Math.log10(1 + f / 700); }
  function melToHz(m) { return 700 * (Math.pow(10, m / 2595) - 1); }

  /* ======================== 1. MelSpectralAnalyzer ======================== */
  class MelSpectralAnalyzer {
    constructor(opts) {
      opts = opts || {};
      this.numMel = opts.numMel || NUM_MEL;
      this.numMfcc = opts.numMfcc || NUM_MFCC;
      this.fMin = opts.fMin || 40;
      this.fMax = opts.fMax || 14000;

      this._cachedSr = 0;
      this._cachedBins = 0;
      this._filters = null;
      this._binLogPos = null;
      this._dct = this._buildDct(this.numMel, this.numMfcc);

      this.mel = new Float32Array(this.numMel);
      this.prevMel = new Float32Array(this.numMel);
      this.melLog = new Float32Array(this.numMel);
      this.mfcc = new Float32Array(this.numMfcc);
      this.last = this._emptyFeatures();
    }

    reset() {
      this.mel.fill(0);
      this.prevMel.fill(0);
      this.melLog.fill(0);
      this.mfcc.fill(0);
      this.last = this._emptyFeatures();
    }

    _emptyFeatures() {
      return {
        mel: this.mel,
        mfcc: this.mfcc,
        centroid: 0.35,
        rolloff: 0.45,
        flatness: 0.2,
        spectralFlux: 0,
        subBass: 0,
        bass: 0,
        lowMid: 0,
        highMid: 0,
        brilliance: 0,
        active: false
      };
    }

    _buildDct(M, K) {
      const mat = new Float32Array(K * M);
      const scale = Math.sqrt(2 / M);
      for (let k = 0; k < K; k++) {
        for (let m = 0; m < M; m++) {
          mat[k * M + m] = scale * Math.cos((Math.PI * k * (m + 0.5)) / M);
        }
      }
      return mat;
    }

    _ensureFilters(sampleRate, numBins) {
      if (this._cachedSr === sampleRate && this._cachedBins === numBins && this._filters) return;
      this._cachedSr = sampleRate;
      this._cachedBins = numBins;

      const nyq = sampleRate * 0.5;
      const fHi = Math.min(this.fMax, nyq * 0.96);
      const melLo = hzToMel(this.fMin);
      const melHi = hzToMel(fHi);
      const hzPts = new Float32Array(this.numMel + 2);
      for (let i = 0; i < this.numMel + 2; i++) {
        hzPts[i] = melToHz(melLo + ((melHi - melLo) * i) / (this.numMel + 1));
      }

      const binHz = nyq / numBins;
      const filters = [];
      for (let m = 0; m < this.numMel; m++) {
        const fL = hzPts[m], fC = hzPts[m + 1], fR = hzPts[m + 2];
        const bStart = Math.max(1, Math.floor(fL / binHz));
        const bEnd = Math.min(numBins - 1, Math.ceil(fR / binHz));
        const len = Math.max(1, bEnd - bStart + 1);
        const w = new Float32Array(len);
        let wSum = 0;
        for (let b = bStart; b <= bEnd; b++) {
          const f = b * binHz;
          let wt = 0;
          if (f >= fL && f <= fC) wt = (f - fL) / Math.max(1e-6, fC - fL);
          else if (f > fC && f <= fR) wt = (fR - f) / Math.max(1e-6, fR - fC);
          w[b - bStart] = wt;
          wSum += wt;
        }
        if (wSum < 1e-6) {
          const mid = clamp(Math.round(fC / binHz), 1, numBins - 1);
          filters.push({ start: mid, w: new Float32Array([1]), invSum: 1 });
        } else {
          filters.push({ start: bStart, w, invSum: 1 / wSum });
        }
      }
      this._filters = filters;

      const logMin = Math.log(this.fMin);
      const logSpan = Math.max(1e-6, Math.log(fHi) - logMin);
      const pos = new Float32Array(numBins);
      for (let b = 1; b < numBins; b++) {
        pos[b] = clamp((Math.log(Math.max(this.fMin, b * binHz)) - logMin) / logSpan, 0, 1);
      }
      this._binLogPos = pos;
    }

    extractFromFreqDb(freqDb, sampleRate, songRefDb) {
      if (!freqDb || !freqDb.length || !sampleRate) return this.last;
      const numBins = freqDb.length;
      this._ensureFilters(sampleRate, numBins);

      const refDb = songRefDb != null ? songRefDb : -14;
      const floorDb = refDb - 46;
      const spanDb = 48;

      let totalPow = 0;
      let logPosWeighted = 0;
      let fluxSum = 0;
      let geomLogSum = 0;
      let arithPowSum = 0;

      // Compute 24 Mel band energies + spectral flatness + Mel flux
      for (let m = 0; m < this.numMel; m++) {
        const flt = this._filters[m];
        let pow = 0;
        for (let j = 0; j < flt.w.length; j++) {
          const db = freqDb[flt.start + j];
          const lin = db > -110 ? Math.pow(10, db / 10) : 1e-11;
          pow += lin * flt.w[j];
        }
        pow *= flt.invSum;
        const dbBand = 10 * Math.log10(pow + 1e-12);
        const norm = clamp((dbBand - floorDb) / spanDb, 0, 1);
        const diff = norm - this.prevMel[m];
        if (diff > 0) fluxSum += diff;
        this.prevMel[m] = norm;
        this.mel[m] = norm;
        this.melLog[m] = Math.log(pow + 1e-9);

        geomLogSum += Math.log(pow + 1e-11);
        arithPowSum += pow;

        const mPos = m / (this.numMel - 1);
        logPosWeighted += pow * mPos;
        totalPow += pow;
      }

      // Spectral Centroid (0..1 perceptual Mel position)
      const centroid = totalPow > 1e-10 ? clamp(logPosWeighted / totalPow, 0, 1) : 0.35;

      // 85% Spectral Rolloff across Mel bands
      let rolloff = 0.45;
      if (totalPow > 1e-10) {
        const target = totalPow * 0.85;
        let acc = 0;
        for (let m = 0; m < this.numMel; m++) {
          acc += Math.exp(this.melLog[m]);
          if (acc >= target) {
            rolloff = m / (this.numMel - 1);
            break;
          }
        }
      }

      // Spectral Flatness (Wiener entropy): 0 = pure tonal, 1 = white noise / percussive
      const arithMean = arithPowSum / this.numMel;
      const geomMean = Math.exp(geomLogSum / this.numMel);
      const flatness = arithMean > 1e-11 ? clamp(Math.pow(geomMean / arithMean, 0.45), 0, 1) : 0.15;

      // Mel Spectral Flux (normalized positive change)
      const spectralFlux = clamp(fluxSum / 4.2, 0, 1);

      // MFCCs via DCT-II on log-Mel energies
      const M = this.numMel;
      for (let k = 0; k < this.numMfcc; k++) {
        let s = 0;
        const row = k * M;
        for (let m = 0; m < M; m++) s += this._dct[row + m] * this.melLog[m];
        this.mfcc[k] = k === 0 ? clamp((s + 50) / 50, -1, 1) : clamp(s / 14, -1, 1);
      }

      // 5-band perceptual averages from the 24 Mel bands
      const avg = (a, b) => {
        let s = 0;
        for (let i = a; i < b; i++) s += this.mel[i];
        return s / Math.max(1, b - a);
      };

      this.last = {
        mel: this.mel,
        mfcc: this.mfcc,
        centroid,
        rolloff,
        flatness,
        spectralFlux,
        subBass: avg(0, 3),
        bass: avg(2, 6),
        lowMid: avg(6, 12),
        highMid: avg(12, 18),
        brilliance: avg(18, 24),
        active: totalPow > 1e-9
      };
      return this.last;
    }

    // Generates realistic synthetic 24-band Mel & spectral features for Test Mode
    synthesizeFromSim(simFrame, phase) {
      const e = clamp(simFrame.energy || 0, 0, 1);
      const bass = clamp(simFrame.bass || 0, 0, 1);
      const mid = clamp(simFrame.mid || 0, 0, 1);
      const high = clamp(simFrame.high || 0, 0, 1);
      const beat = simFrame.beat ? 0.18 : 0;
      const snare = simFrame.snare ? 0.20 : 0;
      const p = phase || 0;

      let fluxSum = 0;
      let sum = 0;
      let posW = 0;
      for (let m = 0; m < this.numMel; m++) {
        const u = m / (this.numMel - 1);
        const wB = Math.exp(-Math.pow((u - 0.10) / 0.18, 2));
        const wM = Math.exp(-Math.pow((u - 0.45) / 0.24, 2));
        const wH = Math.exp(-Math.pow((u - 0.82) / 0.22, 2));
        const ripple = 0.04 * Math.sin(p * 3.1 + m * 0.7);
        const v = clamp((bass * wB + mid * wM + high * wH) * 0.92 + (u < 0.25 ? beat : 0) + (u > 0.45 ? snare * 0.7 : 0) + ripple, 0, 1);
        const d = v - this.prevMel[m];
        if (d > 0) fluxSum += d;
        this.prevMel[m] = v;
        this.mel[m] = v;
        this.melLog[m] = Math.log(v * v + 1e-4);
        posW += v * v * u;
        sum += v * v;
      }

      const centroid = sum > 1e-4 ? clamp(posW / sum, 0, 1) : 0.35;
      const rolloff = clamp(centroid + 0.16 + high * 0.18, 0, 1);
      const flatness = clamp(0.12 + high * 0.35 + (snare > 0 ? 0.25 : 0) - Math.max(0, mid - high) * 0.18, 0.05, 0.95);
      const spectralFlux = clamp(fluxSum / 3.8 + (simFrame.beat ? 0.22 : 0), 0, 1);

      const M = this.numMel;
      for (let k = 0; k < this.numMfcc; k++) {
        let s = 0;
        const row = k * M;
        for (let m = 0; m < M; m++) s += this._dct[row + m] * this.melLog[m];
        this.mfcc[k] = k === 0 ? clamp(e, 0, 1) : clamp(s / 10, -1, 1);
      }

      this.last = {
        mel: this.mel,
        mfcc: this.mfcc,
        centroid,
        rolloff,
        flatness,
        spectralFlux,
        subBass: bass,
        bass,
        lowMid: mid,
        highMid: (mid + high) * 0.5,
        brilliance: high,
        active: simFrame.audioActive !== false
      };
      return this.last;
    }
  }

  /* ======================== 2. OnlineSceneClusterer ======================== */
  // 8 semantically distinct acoustic archetypes (10D feature prototypes)
  // Feature layout:
  //   0:energy, 1:bassRatio, 2:midRatio, 3:highRatio, 4:centroid,
  //   5:rolloff, 6:flatness, 7:flux, 8:mfcc1(slope), 9:mfcc2(curve)
  const ARCHETYPES = [
    {
      name: 'Deep Ambient',
      proto: [0.14, 0.22, 0.35, 0.14, 0.24, 0.34, 0.16, 0.08, 0.25, -0.10],
      palette: [[12, 34, 195], [0, 118, 160], [42, 18, 170], [8, 82, 145]],
      brightScale: 0.42,
      morphSpeed: 0.07,
      pulseBias: 0.25,
      breath: true
    },
    {
      name: 'Warm Vocal',
      proto: [0.28, 0.16, 0.62, 0.22, 0.40, 0.50, 0.14, 0.16, 0.05, 0.32],
      palette: [[255, 92, 26], [235, 32, 125], [255, 175, 25], [165, 30, 195]],
      brightScale: 0.62,
      morphSpeed: 0.12,
      pulseBias: 0.45,
      breath: true
    },
    {
      name: 'Driving Groove',
      proto: [0.52, 0.52, 0.44, 0.34, 0.44, 0.58, 0.34, 0.34, 0.18, 0.05],
      palette: [[0, 215, 245], [0, 238, 118], [148, 28, 255], [28, 102, 255]],
      brightScale: 0.78,
      morphSpeed: 0.20,
      pulseBias: 0.80,
      breath: false
    },
    {
      name: 'Bright Synth',
      proto: [0.68, 0.34, 0.54, 0.70, 0.72, 0.82, 0.32, 0.44, -0.35, 0.12],
      palette: [[255, 18, 168], [0, 245, 255], [255, 215, 0], [185, 24, 255]],
      brightScale: 0.92,
      morphSpeed: 0.30,
      pulseBias: 0.90,
      breath: false
    },
    {
      name: 'Heavy Drop',
      proto: [0.88, 0.82, 0.56, 0.62, 0.56, 0.76, 0.58, 0.68, 0.22, -0.22],
      palette: [[255, 14, 24], [255, 92, 0], [0, 242, 255], [255, 0, 152]],
      brightScale: 1.0,
      morphSpeed: 0.38,
      pulseBias: 1.0,
      breath: false
    },
    {
      name: 'Percussive Break',
      proto: [0.46, 0.28, 0.36, 0.64, 0.66, 0.80, 0.68, 0.58, -0.22, -0.28],
      palette: [[58, 255, 42], [0, 232, 190], [190, 255, 48], [0, 145, 255]],
      brightScale: 0.82,
      morphSpeed: 0.26,
      pulseBias: 0.88,
      breath: false
    },
    {
      name: 'Dark Bassline',
      proto: [0.64, 0.84, 0.26, 0.18, 0.22, 0.36, 0.26, 0.40, 0.55, -0.18],
      palette: [[118, 0, 255], [220, 0, 92], [58, 8, 210], [255, 24, 58]],
      brightScale: 0.84,
      morphSpeed: 0.22,
      pulseBias: 0.95,
      breath: false
    },
    {
      name: 'Euphoric Peak',
      proto: [0.82, 0.55, 0.68, 0.78, 0.78, 0.88, 0.28, 0.50, -0.28, 0.22],
      palette: [[255, 205, 0], [0, 228, 255], [255, 42, 182], [90, 255, 125]],
      brightScale: 0.98,
      morphSpeed: 0.34,
      pulseBias: 0.92,
      breath: false
    }
  ];

  // Distinct UI colors for plotting clusters on the 2D PCA scatter map
  const CLUSTER_COLORS = [
    '#4f8cff', '#ff922b', '#20e3b2', '#f06595',
    '#ff4757', '#a9e34b', '#9775fa', '#ffd43b'
  ];

  // Weights applied to the 10D acoustic distance so energy, timbre, and brightness balance well
  const FEAT_WEIGHTS = [1.45, 1.15, 0.85, 1.0, 1.25, 0.85, 0.95, 0.95, 0.75, 0.55];

  function distSqWeighted(a, b) {
    let s = 0;
    for (let i = 0; i < FEAT_DIM; i++) {
      const d = (a[i] - b[i]) * FEAT_WEIGHTS[i];
      s += d * d;
    }
    return s;
  }

  function classifyClusterProfile(c) {
    // Inspect learned 10D centroid -> assign nearest musical archetype label & palette
    let bestIdx = 0, bestD = Infinity;
    for (let i = 0; i < ARCHETYPES.length; i++) {
      const d = distSqWeighted(c, ARCHETYPES[i].proto);
      if (d < bestD) { bestD = d; bestIdx = i; }
    }
    return ARCHETYPES[bestIdx];
  }

  class OnlineSceneClusterer {
    constructor(opts) {
      opts = opts || {};
      this.k = clamp(opts.k || 5, 3, 8);
      this.adaptEnabled = opts.adaptEnabled !== false;
      this.dwellMs = opts.dwellMs || 950;
      this.bufferMax = 240; // ~60 s of acoustic history sampled every 250 ms
      this.reset(0);
    }

    setK(newK, nowMs) {
      const k = clamp(Math.round(newK), 3, 8);
      if (k === this.k) return;
      this.k = k;
      this._initClusters();
      if (this.bufCount >= this.k * 3) {
        this.recluster(nowMs || this.lastMs);
      }
    }

    reset(nowMs) {
      this.lastMs = nowMs || 0;
      this.lastSampleMs = nowMs || 0;
      this.lastPcaMs = nowMs || 0;

      // Smoothed 10D acoustic feature vector
      this.smoothFeat = new Float32Array(FEAT_DIM);
      this.hasFeat = false;

      // Rolling song history ring buffer
      this.buf = new Array(this.bufferMax);
      this.bufIdx = 0;
      this.bufCount = 0;

      // Online 2D PCA axes (initialized to Energy+Bass vs. Centroid-Flatness)
      this.mean = new Float32Array([0.45, 0.42, 0.42, 0.36, 0.45, 0.56, 0.32, 0.30, 0.05, 0.0]);
      this.pc1 = this._normalize(new Float32Array([0.65, 0.45, 0.15, 0.25, 0.20, 0.25, 0.20, 0.35, 0.0, 0.0]));
      this.pc2 = this._normalize(new Float32Array([-0.15, -0.45, 0.25, 0.48, 0.55, 0.35, -0.18, 0.05, -0.15, 0.10]));
      this.pcaScale1 = 0.65;
      this.pcaScale2 = 0.55;

      this._initClusters();
      this.activeCluster = 0;
      this.candidateCluster = 0;
      this.candidateSinceMs = nowMs || 0;
      this.confidence = 0.5;
      this.curProj = [0, 0];
      this.reclusterCount = 0;
    }

    _initClusters() {
      this.clusters = [];
      for (let i = 0; i < this.k; i++) {
        const arch = ARCHETYPES[i % ARCHETYPES.length];
        this.clusters.push({
          id: i,
          centroid: new Float32Array(arch.proto),
          anchor: new Float32Array(arch.proto),
          label: arch.name,
          profile: arch,
          uiColor: CLUSTER_COLORS[i % CLUSTER_COLORS.length],
          hits: 1,
          proj: [0, 0]
        });
      }
      this._updateClusterProjections();
      if (this.activeCluster >= this.k) this.activeCluster = 0;
    }

    _normalize(v) {
      let n = 0;
      for (let i = 0; i < v.length; i++) n += v[i] * v[i];
      n = Math.sqrt(n) || 1;
      for (let i = 0; i < v.length; i++) v[i] /= n;
      return v;
    }

    _project(vec) {
      let x = 0, y = 0;
      for (let i = 0; i < FEAT_DIM; i++) {
        const d = vec[i] - this.mean[i];
        x += d * this.pc1[i];
        y += d * this.pc2[i];
      }
      return [
        clamp(x / Math.max(0.22, this.pcaScale1), -1, 1),
        clamp(y / Math.max(0.22, this.pcaScale2), -1, 1)
      ];
    }

    _updateClusterProjections() {
      for (let i = 0; i < this.clusters.length; i++) {
        this.clusters[i].proj = this._project(this.clusters[i].centroid);
      }
    }

    // Recomputes 2D PCA principal axes from rolling song buffer via power iteration
    _updatePca() {
      const N = this.bufCount;
      if (N < 12) {
        this._updateClusterProjections();
        return;
      }

      // Compute buffer mean
      const mean = new Float32Array(FEAT_DIM);
      for (let n = 0; n < N; n++) {
        const v = this.buf[n];
        for (let i = 0; i < FEAT_DIM; i++) mean[i] += v[i];
      }
      for (let i = 0; i < FEAT_DIM; i++) mean[i] /= N;
      this.mean.set(mean);

      // Compute 10x10 covariance matrix
      const cov = new Float32Array(FEAT_DIM * FEAT_DIM);
      for (let n = 0; n < N; n++) {
        const v = this.buf[n];
        for (let i = 0; i < FEAT_DIM; i++) {
          const di = (v[i] - mean[i]) * FEAT_WEIGHTS[i];
          const row = i * FEAT_DIM;
          for (let j = i; j < FEAT_DIM; j++) {
            cov[row + j] += di * (v[j] - mean[j]) * FEAT_WEIGHTS[j];
          }
        }
      }
      for (let i = 0; i < FEAT_DIM; i++) {
        for (let j = i; j < FEAT_DIM; j++) {
          const val = cov[i * FEAT_DIM + j] / N;
          cov[i * FEAT_DIM + j] = val;
          cov[j * FEAT_DIM + i] = val;
        }
      }

      // Power iteration for PC1 (warm-started from previous pc1 for smooth non-flipping axes)
      const v1 = new Float32Array(this.pc1);
      const tmp = new Float32Array(FEAT_DIM);
      for (let it = 0; it < 10; it++) {
        tmp.fill(0);
        for (let i = 0; i < FEAT_DIM; i++) {
          let s = 0;
          const row = i * FEAT_DIM;
          for (let j = 0; j < FEAT_DIM; j++) s += cov[row + j] * v1[j];
          tmp[i] = s;
        }
        v1.set(this._normalize(tmp));
      }
      // Keep consistent sign orientation (positive correlation with energy)
      if (v1[0] < -0.05) for (let i = 0; i < FEAT_DIM; i++) v1[i] = -v1[i];
      this.pc1.set(v1);

      // Deflate covariance along PC1 and run power iteration for PC2
      let lam1 = 0;
      for (let i = 0; i < FEAT_DIM; i++) {
        let s = 0;
        for (let j = 0; j < FEAT_DIM; j++) s += cov[i * FEAT_DIM + j] * v1[j];
        lam1 += v1[i] * s;
      }
      const cov2 = new Float32Array(cov);
      for (let i = 0; i < FEAT_DIM; i++) {
        for (let j = 0; j < FEAT_DIM; j++) {
          cov2[i * FEAT_DIM + j] -= lam1 * v1[i] * v1[j];
        }
      }

      const v2 = new Float32Array(this.pc2);
      for (let it = 0; it < 10; it++) {
        tmp.fill(0);
        for (let i = 0; i < FEAT_DIM; i++) {
          let s = 0;
          const row = i * FEAT_DIM;
          for (let j = 0; j < FEAT_DIM; j++) s += cov2[row + j] * v2[j];
          tmp[i] = s;
        }
        // Orthogonalize against v1
        let dot = 0;
        for (let i = 0; i < FEAT_DIM; i++) dot += tmp[i] * v1[i];
        for (let i = 0; i < FEAT_DIM; i++) tmp[i] -= dot * v1[i];
        v2.set(this._normalize(tmp));
      }
      if (v2[4] < -0.05) for (let i = 0; i < FEAT_DIM; i++) v2[i] = -v2[i];
      this.pc2.set(v2);

      // Compute dynamic projection scales
      let max1 = 0.25, max2 = 0.25;
      for (let n = 0; n < N; n++) {
        const v = this.buf[n];
        let p1 = 0, p2 = 0;
        for (let i = 0; i < FEAT_DIM; i++) {
          const d = v[i] - mean[i];
          p1 += d * v1[i];
          p2 += d * v2[i];
        }
        if (Math.abs(p1) > max1) max1 = Math.abs(p1);
        if (Math.abs(p2) > max2) max2 = Math.abs(p2);
      }
      this.pcaScale1 = max1 * 1.12;
      this.pcaScale2 = max2 * 1.12;
      this._updateClusterProjections();
    }

    // Full K-Means++ clustering over the rolling song buffer
    recluster(nowMs) {
      const N = this.bufCount;
      const K = this.k;
      if (N < K * 2) return false;

      // K-Means++ deterministic farthest-point initialization
      const centers = [];
      // Pick first center as lowest-energy point in buffer (anchors ambient/quiet cluster)
      let firstIdx = 0, minE = Infinity;
      for (let n = 0; n < N; n++) {
        if (this.buf[n][0] < minE) { minE = this.buf[n][0]; firstIdx = n; }
      }
      centers.push(new Float32Array(this.buf[firstIdx]));

      const minDist = new Float32Array(N);
      for (let c = 1; c < K; c++) {
        let bestIdx = 0, bestD = -1;
        for (let n = 0; n < N; n++) {
          let md = Infinity;
          for (let j = 0; j < centers.length; j++) {
            const d = distSqWeighted(this.buf[n], centers[j]);
            if (d < md) md = d;
          }
          minDist[n] = md;
          if (md > bestD) { bestD = md; bestIdx = n; }
        }
        centers.push(new Float32Array(this.buf[bestIdx]));
      }

      // 12 Lloyd iterations
      const assign = new Int32Array(N);
      const sums = new Array(K);
      const counts = new Int32Array(K);
      for (let c = 0; c < K; c++) sums[c] = new Float32Array(FEAT_DIM);

      for (let it = 0; it < 12; it++) {
        counts.fill(0);
        for (let c = 0; c < K; c++) sums[c].fill(0);

        for (let n = 0; n < N; n++) {
          let bestC = 0, bestD = Infinity;
          for (let c = 0; c < K; c++) {
            const d = distSqWeighted(this.buf[n], centers[c]);
            if (d < bestD) { bestD = d; bestC = c; }
          }
          assign[n] = bestC;
          counts[bestC]++;
          for (let i = 0; i < FEAT_DIM; i++) sums[bestC][i] += this.buf[n][i];
        }

        for (let c = 0; c < K; c++) {
          if (counts[c] > 0) {
            const inv = 1 / counts[c];
            for (let i = 0; i < FEAT_DIM; i++) centers[c][i] = sums[c][i] * inv;
          }
        }
      }

      // Sort discovered clusters by energy ascending (C0 calmest -> C(k-1) hottest)
      const order = centers.map((c, idx) => ({ c, count: counts[idx], energy: c[0] }))
        .sort((a, b) => a.energy - b.energy);

      // Assign unique semantic labels & palettes based on learned centroid signatures
      const usedLabels = new Set();
      this.clusters = order.map((item, idx) => {
        const prof = classifyClusterProfile(item.c);
        let label = prof.name;
        if (usedLabels.has(label)) {
          // Pick closest unused archetype so each cluster has a distinct visual identity
          let bestArch = prof, bestD = Infinity;
          for (let a = 0; a < ARCHETYPES.length; a++) {
            if (usedLabels.has(ARCHETYPES[a].name)) continue;
            const d = distSqWeighted(item.c, ARCHETYPES[a].proto);
            if (d < bestD) { bestD = d; bestArch = ARCHETYPES[a]; }
          }
          label = bestArch.name;
          usedLabels.add(label);
          return {
            id: idx,
            centroid: item.c,
            anchor: new Float32Array(item.c),
            label,
            profile: bestArch,
            uiColor: CLUSTER_COLORS[idx % CLUSTER_COLORS.length],
            hits: Math.max(1, item.count),
            proj: [0, 0]
          };
        }
        usedLabels.add(label);
        return {
          id: idx,
          centroid: item.c,
          anchor: new Float32Array(item.c),
          label,
          profile: prof,
          uiColor: CLUSTER_COLORS[idx % CLUSTER_COLORS.length],
          hits: Math.max(1, item.count),
          proj: [0, 0]
        };
      });

      this._updatePca();
      this.reclusterCount++;
      this.candidateSinceMs = nowMs || this.lastMs;
      return true;
    }

    update(input, nowMs) {
      const dt = this.lastMs ? clamp(nowMs - this.lastMs, 1, 200) : 25;
      this.lastMs = nowMs;

      const active = input.audioActive !== false && (input.energy || 0) > 0.02;
      const raw = [
        clamp(input.energy || 0, 0, 1),
        clamp(input.bass || 0, 0, 1),
        clamp(input.mid || 0, 0, 1),
        clamp(input.high || 0, 0, 1),
        clamp(input.centroid != null ? input.centroid : (input.brightness || 0.4), 0, 1),
        clamp(input.rolloff != null ? input.rolloff : 0.5, 0, 1),
        clamp(input.flatness != null ? input.flatness : 0.25, 0, 1),
        clamp(input.spectralFlux != null ? input.spectralFlux : (input.flux || 0), 0, 1),
        clamp(input.mfcc1 != null ? input.mfcc1 : 0, -1, 1),
        clamp(input.mfcc2 != null ? input.mfcc2 : 0, -1, 1)
      ];

      // Smooth acoustic texture window (~900 ms) so clusters track musical sections, not single ticks
      const alpha = this.hasFeat ? (1 - Math.exp(-dt / 850)) : 1.0;
      this.hasFeat = true;
      for (let i = 0; i < FEAT_DIM; i++) {
        this.smoothFeat[i] += (raw[i] - this.smoothFeat[i]) * alpha;
      }

      // Record sample into rolling buffer every 250 ms while audio is active
      if (active && (nowMs - this.lastSampleMs >= 250 || this.bufCount === 0)) {
        this.lastSampleMs = nowMs;
        const copy = new Float32Array(this.smoothFeat);
        if (this.bufCount < this.bufferMax) {
          this.buf[this.bufCount++] = copy;
        } else {
          this.buf[this.bufIdx] = copy;
          this.bufIdx = (this.bufIdx + 1) % this.bufferMax;
        }
      }

      // Refresh online 2D PCA axes periodically (~1.5 s)
      if (active && nowMs - this.lastPcaMs >= 1500 && this.bufCount >= 16) {
        this.lastPcaMs = nowMs;
        this._updatePca();
      }

      // Distance to each cluster centroid
      let bestC = 0, bestD = Infinity, secondD = Infinity;
      let curD = Infinity;
      for (let c = 0; c < this.clusters.length; c++) {
        const d = distSqWeighted(this.smoothFeat, this.clusters[c].centroid);
        if (c === this.activeCluster) curD = d;
        if (d < bestD) {
          secondD = bestD;
          bestD = d;
          bestC = c;
        } else if (d < secondD) {
          secondD = d;
        }
      }

      // Soft confidence score from margin between 1st & 2nd closest clusters
      const ratio = secondD > 1e-6 ? (1 - bestD / secondD) : 1;
      this.confidence = clamp(0.35 + ratio * 0.65, 0, 1);

      // Online cluster adaptation (gently nudge winner while anchoring to avoid drift collapse)
      if (active && this.adaptEnabled) {
        const win = this.clusters[bestC];
        const lr = 0.014 * (dt / 33);
        const anchorPull = 0.002 * (dt / 33);
        for (let i = 0; i < FEAT_DIM; i++) {
          win.centroid[i] += (this.smoothFeat[i] - win.centroid[i]) * lr
            + (win.anchor[i] - win.centroid[i]) * anchorPull;
        }
        win.hits++;
        win.proj = this._project(win.centroid);
      }

      // Hysteresis + fast-track switch on strong sudden drop/breakdown
      let clusterChanged = false;
      if (bestC !== this.activeCluster) {
        if (bestC !== this.candidateCluster) {
          this.candidateCluster = bestC;
          this.candidateSinceMs = nowMs;
        }
        const dwell = nowMs - this.candidateSinceMs;
        const suddenJump = (bestD < curD * 0.52) && ((input.spectralFlux || 0) > 0.45 || Math.abs(raw[0] - this.smoothFeat[0]) > 0.22);
        if (dwell >= this.dwellMs || (suddenJump && dwell >= 220)) {
          this.activeCluster = bestC;
          clusterChanged = true;
        }
      } else {
        this.candidateCluster = bestC;
        this.candidateSinceMs = nowMs;
      }

      this.curProj = this._project(this.smoothFeat);
      const activeObj = this.clusters[this.activeCluster] || this.clusters[0];

      return {
        clusterId: activeObj.id,
        clusterLabel: activeObj.label,
        clusterColor: activeObj.uiColor,
        profile: activeObj.profile,
        confidence: this.confidence,
        clusterChanged,
        k: this.k,
        bufferCount: this.bufCount,
        curProj: this.curProj,
        clusters: this.clusters
      };
    }

    // Returns recent projected 2D points for the PCA Scene Map canvas (up to maxPts)
    getRecentProjectedPoints(maxPts) {
      const limit = Math.min(this.bufCount, maxPts || 90);
      const pts = [];
      const stride = Math.max(1, Math.floor(this.bufCount / limit));
      for (let i = 0; i < this.bufCount; i += stride) {
        const v = this.buf[i];
        // Quick nearest cluster lookup for color-coding each historical dot
        let bestC = 0, bestD = Infinity;
        for (let c = 0; c < this.clusters.length; c++) {
          const d = distSqWeighted(v, this.clusters[c].centroid);
          if (d < bestD) { bestD = d; bestC = c; }
        }
        const p = this._project(v);
        pts.push({ x: p[0], y: p[1], c: bestC });
      }
      return pts;
    }
  }

  const exported = {
    NUM_MEL,
    NUM_MFCC,
    FEAT_DIM,
    ARCHETYPES,
    CLUSTER_COLORS,
    MelSpectralAnalyzer,
    OnlineSceneClusterer
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.OculizerEngine = exported;
})(typeof window !== 'undefined' ? window : globalThis);
