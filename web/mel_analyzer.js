/* ============================================================================
 * MelSpectralAnalyzer - 24-band Mel spectrum, MFCCs and spectral features from an FFT
 * ============================================================================ */
(function (root) {
  'use strict';

  const NUM_MEL = 24;
  const NUM_MFCC = 8;

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function hzToMel(f) { return 2595 * Math.log10(1 + f / 700); }
  function melToHz(m) { return 700 * (Math.pow(10, m / 2595) - 1); }

  /* ======================== MelSpectralAnalyzer ======================== */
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

  if (typeof module !== 'undefined' && module.exports) module.exports = { MelSpectralAnalyzer };
  else root.MelAnalyzer = { MelSpectralAnalyzer };
})(typeof window !== 'undefined' ? window : globalThis);
