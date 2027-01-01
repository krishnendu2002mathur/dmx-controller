/* ============================================================================
 * MelSpectralAnalyzer - 24-band Mel spectrum and spectral features from an FFT
 * ============================================================================ */
(function (root) {
  'use strict';

  const NUM_MEL = 24;
  const DB_TO_LN = Math.LN10 / 10;

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function hzToMel(f) { return 2595 * Math.log10(1 + f / 700); }
  function melToHz(m) { return 700 * (Math.pow(10, m / 2595) - 1); }

  /* ======================== MelSpectralAnalyzer ======================== */
  class MelSpectralAnalyzer {
    constructor(opts) {
      opts = opts || {};
      this.numMel = opts.numMel || NUM_MEL;
      this.fMin = opts.fMin || 40;
      this.fMax = opts.fMax || 14000;

      this._cachedSr = 0;
      this._cachedBins = 0;
      this._filters = null;

      this.mel = new Float32Array(this.numMel);
      this.prevMel = new Float32Array(this.numMel);
      this.last = this._emptyFeatures();
    }

    reset() {
      this.mel.fill(0);
      this.prevMel.fill(0);
      this.last = this._emptyFeatures();
    }

    _emptyFeatures() {
      return { mel: this.mel, centroid: 0.35, flatness: 0.2, spectralFlux: 0, active: false };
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
          const lin = db > -110 ? Math.exp(db * DB_TO_LN) : 1e-11;
          pow += lin * flt.w[j];
        }
        pow *= flt.invSum;
        const dbBand = 10 * Math.log10(pow + 1e-12);
        const norm = clamp((dbBand - floorDb) / spanDb, 0, 1);
        const diff = norm - this.prevMel[m];
        if (diff > 0) fluxSum += diff;
        this.prevMel[m] = norm;
        this.mel[m] = norm;
        geomLogSum += Math.log(pow + 1e-11);
        arithPowSum += pow;

        const mPos = m / (this.numMel - 1);
        logPosWeighted += pow * mPos;
        totalPow += pow;
      }

      // Spectral Centroid (0..1 perceptual Mel position)
      const centroid = totalPow > 1e-10 ? clamp(logPosWeighted / totalPow, 0, 1) : 0.35;

      // Spectral Flatness (Wiener entropy): 0 = pure tonal, 1 = white noise / percussive
      const arithMean = arithPowSum / this.numMel;
      const geomMean = Math.exp(geomLogSum / this.numMel);
      const flatness = arithMean > 1e-11 ? clamp(Math.pow(geomMean / arithMean, 0.45), 0, 1) : 0.15;

      // Mel Spectral Flux (normalized positive change)
      const spectralFlux = clamp(fluxSum / 4.2, 0, 1);

      this.last = { mel: this.mel, centroid, flatness, spectralFlux, active: totalPow > 1e-9 };
      return this.last;
    }
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { MelSpectralAnalyzer };
  else root.MelAnalyzer = { MelSpectralAnalyzer };
})(typeof window !== 'undefined' ? window : globalThis);
