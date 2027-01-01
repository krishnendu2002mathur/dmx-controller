/* ============================================================================
 * BeatEngine - listens to the music the way a DJ does:
 *   - which drum was hit, and exactly when (kick, snare, hi-hat)
 *   - the tempo, and when the NEXT beat comes, so the light can be ready for it
 *   - which beat of the bar is the "1"
 *
 * Runs on the audio thread (AudioWorklet), so a busy page can't disturb its timing. Every event
 * carries the time of the sound itself, not the time it was noticed.
 *
 * Everything is inside beatCore() because the worklet is built from its source text.
 * ============================================================================ */
function beatCore() {
  'use strict';

  const WIN = 1024, HOP = 256;       // ~21 ms window, a new look at the sound every ~5.3 ms
  const CWIN = 4096;                 // longer window that can tell bass notes and chords apart
  const RING = 2048;                 // frames of rhythm history (~11 s)
  const EVAL = 32;                   // re-check tempo and beat position every 32 frames (~0.17 s)
  const BPM_MIN = 66, BPM_MAX = 185, BPM_LIKELY = 118;
  const DELAY_S = 0.0105;            // a drum hit shows up this long before the end of the window (measured in test/)

  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;

  function makeFFT(n) {
    const rev = new Uint32Array(n), cos = new Float32Array(n / 2), sin = new Float32Array(n / 2);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i >> b & 1) r |= 1 << (bits - 1 - b); rev[i] = r; }
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
    const win = new Float32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    const re = new Float32Array(n), im = new Float32Array(n), pow = new Float32Array(n / 2);
    // Power spectrum of the n samples in ring `x` that end just before index `end`
    return (x, end) => {
      const mask = x.length - 1;
      for (let i = 0; i < n; i++) { re[rev[i]] = x[(end - n + i) & mask] * win[i]; im[i] = 0; }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const l = j + half, tr = re[l] * cos[k] - im[l] * sin[k], ti = re[l] * sin[k] + im[l] * cos[k];
            re[l] = re[j] - tr; im[l] = im[j] - ti; re[j] += tr; im[j] += ti;
          }
        }
      }
      const g = 4 / (sum * sum);
      for (let i = 0; i < n / 2; i++) pow[i] = (re[i] * re[i] + im[i] * im[i]) * g;
      return pow;
    };
  }

  function median(a, from, to) {
    const s = Array.prototype.slice.call(a, from, to).sort((x, y) => x - y);
    return s.length ? s[s.length >> 1] : 0;
  }

  // Finds the peaks that stand out in one drum's onset curve
  class Peaks {
    constructor(floor, holdS) { this.floor = floor; this.holdS = holdS; this.reset(); }
    reset() { this.a = this.b = 0; this.mean = 0; this.ref = this.floor * 3; this.last = -1e9; }
    // Returns the strength (0..1) of a hit that peaked one frame ago, or 0
    step(o, n, fr, sens) {
      let hit = 0;
      const thr = Math.max(this.floor, this.mean * 2.2, this.ref * (0.85 - 0.45 * sens));
      if (this.b > thr && this.b >= o && this.b > this.a && (n - this.last) / fr > this.holdS) {
        this.last = n;
        hit = clamp(this.b / (this.ref * 1.15), 0.15, 1);
        // Mostly the strong hits set the scale, or weak ones would let in weaker and weaker ones
        this.ref += (this.b - this.ref) * (this.b > this.ref ? 0.35 : this.b > this.ref * 0.75 ? 0.12 : 0.02);
      }
      this.ref = Math.max(this.floor * 1.5, this.ref * (1 - 0.03 / fr)); // softer parts are heard too, after a while
      this.mean += (o - this.mean) / (1.2 * fr);
      this.a = this.b; this.b = o;
      return hit;
    }
  }

  class BeatEngine {
    constructor(sampleRate) {
      this.sr = sampleRate;
      this.fr = sampleRate / HOP;
      this.sens = 0.6;
      this.fft = makeFFT(WIN);
      this.cfft = makeFFT(CWIN);

      // Frequency bands, a third of an octave each but never narrower than one FFT bin
      const bin = sampleRate / WIN;
      this.bands = [];
      for (let lo = 1, f = 47; lo * bin < 15500;) {
        f = Math.max(f * 1.26, (lo + 0.5) * bin);
        const hi = Math.max(lo + 1, Math.round(f / bin));
        this.bands.push({ lo, hi: Math.min(hi, WIN / 2), hz: (lo + hi - 1) / 2 * bin });
        lo = hi;
      }
      const at = hz => { const i = this.bands.findIndex(b => b.hz >= hz); return i < 0 ? this.bands.length : i; };
      this.iKick = Math.max(1, at(125));
      this.iSn0 = at(1500); this.iSn1 = at(7500);
      this.iHat0 = at(8000);
      // Pitch class of every bin of the long window, 65..1000 Hz
      const cbin = sampleRate / CWIN;
      this.pc = [];
      for (let i = Math.ceil(65 / cbin); i * cbin < 1000; i++) this.pc.push([i, ((Math.round(12 * Math.log2(i * cbin / 440)) % 12) + 12) % 12]);
      this.reset();
    }

    reset() {
      const nb = this.bands.length;
      this.x = new Float32Array(8192); this.xn = 0; this.due = WIN;
      this.L = [0, 1, 2].map(() => new Float32Array(nb));
      this.K = [0, 1, 2].map(() => new Float32Array(nb));
      this.d = new Float32Array(nb);
      this.n = 0;                                   // frames so far
      this.ref = 1e-3;                              // loudness of the song, so quiet sources work as well
      this.pk = [new Peaks(0.1, 0.09), new Peaks(0.1, 0.09), new Peaks(0.12, 0.065), new Peaks(0.12, 0.11)];
      this.norm = [0.3, 0.3, 0.3, 0.3];
      this.odf = new Float32Array(RING);
      this.trk = [new Float32Array(RING), new Float32Array(RING)]; // kick and snare curves, for the bar position
      this.acf = new Float32Array(RING);
      this.P = 0; this.beatF = 0; this.beatN = 0;   // period and last beat, in frames
      this.conf = 0; this.locked = false;
      this.alt = 0; this.altN = 0; this.jumpN = 0; this.badN = 0;
      this.chr = new Float32Array(12); this.chords = [];
      this.eSum = 0; this.eN = 0; this.hSum = 0; this.eHist = [];
      this.bar = 4; this.one = 0; this.oneHeld = false; this.oneN = 0; this.heard = 0;
      this.newBar();
      this.hist = [];                               // per-beat features
      this.quiet = 0; this.drumN = 0;
      this.out = [];
    }
    newBar() { this.pos = [0, 1, 2, 3].map(() => ({ k: 0, s: 0, c: 0, j: 0, w: 0 })); }

    // Feed mono samples; t0 = time (s) of the first one. Returns the events heard, oldest first.
    push(block, t0) {
      this.out = [];
      const mask = this.x.length - 1;
      for (let i = 0; i < block.length; i++) {
        this.x[this.xn & mask] = block[i];
        this.xn++;
        if (--this.due <= 0) { this.due = HOP; this._frame(t0 + (i + 1) / this.sr); }
      }
      return this.out;
    }

    _time(frame) { return this.tEnd - (this.n - frame) / this.fr - DELAY_S; }

    _frame(tEnd) {
      this.tEnd = tEnd;
      const n = ++this.n, nb = this.bands.length, fr = this.fr;
      const p = this.fft(this.x, this.xn);

      // Loudness
      let sq = 0;
      const mask = this.x.length - 1;
      for (let i = this.xn - HOP; i < this.xn; i++) { const v = this.x[i & mask]; sq += v * v; }
      const rms = Math.sqrt(sq / HOP);
      this.ref = Math.max(3e-4, rms > this.ref ? this.ref + (rms - this.ref) * 0.15 : this.ref * (1 - 0.035 / fr));
      this.quiet = rms < 1e-3 ? this.quiet + 1 : 0;

      // How much each band grew in the last two frames. Loud and soft hits count alike (log scale).
      const cur = this.L[n % 3], old = this.L[(n + 1) % 3], d = this.d;
      for (let b = 0; b < nb; b++) {
        const { lo, hi } = this.bands[b];
        let s = 0;
        for (let i = lo; i < hi; i++) s += p[i];
        cur[b] = Math.log1p(120 * Math.sqrt(s) / this.ref);
      }
      for (let b = 0; b < nb; b++) {
        let was = old[b];
        if (b > 4) was = Math.max(was, old[b - 1], b + 1 < nb ? old[b + 1] : 0); // a singer's vibrato is not a hit
        d[b] = Math.max(0, cur[b] - was);
      }
      // Drums hit a whole range at once, notes only a few bands: the middle value tells them apart
      let kick = 0, full = 0;
      // Bass: less log-like, so a bass note under the kick doesn't look like another kick
      const kc = this.K[n % 3], ko = this.K[(n + 1) % 3];
      for (let b = 0; b < this.iKick; b++) { kc[b] = Math.log1p(Math.expm1(cur[b]) / 8); kick += Math.max(0, kc[b] - ko[b]) / this.iKick; }
      for (let b = 0; b < nb; b++) full += d[b] / nb;
      // A kick has a beater click or thump above the bass range, a bass note mostly doesn't
      const click = median(d, 3, this.iSn0);
      const body = Math.max(click, this.click1 || 0, this.click2 || 0); this.click2 = this.click1; this.click1 = click;
      kick *= 0.55 + 0.45 * Math.min(1, body / 0.15);
      const snare = median(d, this.iSn0, this.iSn1), hat = median(d, this.iHat0, nb);

      let note = 0;
      for (let b = 3; b < this.iSn0; b++) note += d[b] / (this.iSn0 - 3);
      const o = [kick, snare, hat, full];
      const settled = n > fr * 0.4;
      let mix = 0;
      for (let i = 0; i < 4; i++) {
        this.norm[i] = Math.max(0.15, o[i] > this.norm[i] ? this.norm[i] + (o[i] - this.norm[i]) * 0.3 : this.norm[i] * (1 - 0.03 / fr));
        mix += o[i] / this.norm[i] * [1, 0.7, 0.15, 0.45][i];
      }
      const r = n % RING;
      this.odf[r] = settled ? mix : 0;
      this.trk[0][r] = kick / this.norm[0];
      this.trk[1][r] = snare / this.norm[1];

      // Hiss and room noise are not music, even though they wobble
      this.env = Math.max(rms, (this.env || 0) * (1 - 1.5 / fr));
      if (settled && this.env > 0.002) {
        const hits = this.pk.map((q, i) => q.step(i < 3 ? o[i] : note, n, fr, this.sens));
        if (hits[0] > 0.5 || hits[1] > 0.5) this.drumN = n;
        // The body of a snare reaches down into the bass: only a full kick counts next to it
        if (hits[0] && !(hits[0] < 0.75 && snare > this.pk[1].ref * 0.5)) this.out.push({ e: 'on', k: 0, t: this._time(n - 1), s: hits[0] });
        if (hits[1]) { this.lastSn = n; this.out.push({ e: 'on', k: 1, t: this._time(n - 1), s: hits[1] }); }
        if (hits[2] && n - (this.lastSn || -99) > 0.05 * fr) this.out.push({ e: 'on', k: 2, t: this._time(n - 1), s: hits[2] });
        if (hits[3]) this.out.push({ e: 'on', k: 3, t: this._time(n - 1), s: hits[3] }); // a note or chord, for parts without drums
      }

      // Notes: which pitches sound during this beat
      if (n % 4 === 0 && this.xn >= CWIN) {
        const c = this.cfft(this.x, this.xn);
        for (const [i, k] of this.pc) this.chr[k] += Math.sqrt(c[i]) / this.ref;
      }
      const e = 20 * Math.log10(rms + 1e-6);
      this.eSum += rms; this.eN++;
      for (let b = this.iHat0; b < nb; b++) this.hSum += cur[b];

      if (n % EVAL === 0) { this._tempo(); this._phase(); }
      if (this.P) while (n >= this.beatF + this.P) this._beat();
      if (this.quiet > fr * 1.5) { this.locked = false; this.conf = 0; }

      if (n % 4 === 0) {
        const mel = new Array(nb);
        for (let b = 0; b < nb; b++) mel[b] = Math.round(clamp(cur[b] / 4.5, 0, 1) * 100) / 100;
        this.out.push({
          e: 'fr', t: tEnd, db: e, low: 10 * Math.log10(p[1] + p[2] + 1e-12), ref: 20 * Math.log10(this.ref), mel, iv: [this.iKick, this.iSn0, this.iHat0],
          P: this.P / fr, bt: this.P ? this._time(this.beatF) : 0, bn: this.beatN, pos: this._pos(this.beatN), bar: this.bar,
          conf: this.conf, locked: this.locked
        });
      }
    }

    // A breakdown: keep counting like a DJ would, singing and chords are not the beat
    _drumless() { return this.n - this.drumN > 1.6 * this.fr; }

    /* ---- Tempo: at which spacing does the rhythm repeat? ---- */
    _tempo() {
      const n = this.n, fr = this.fr, have = Math.min(n, RING) - 2;
      if (have < 2.6 * fr) return;
      const lagMin = 60 / BPM_MAX * fr, lagMax = 60 / BPM_MIN * fr, top = Math.min(Math.ceil(lagMax * 4) + 6, have - Math.ceil(fr));
      // Straighten the history out and take away its average
      const x = this._h || (this._h = new Float32Array(RING));
      let mean = 0;
      for (let i = 0; i < have; i++) { x[i] = this.odf[(n - i + RING * 2) % RING]; mean += x[i]; }
      mean /= have;
      for (let i = 0; i < have; i++) x[i] = Math.min(x[i] - mean, 2.5);
      const A = this.acf;
      const at = lag => { let s = 0; const m = have - lag; for (let i = 0; i < m; i++) s += x[i] * x[i + lag]; return s / m; };
      const a0 = at(0) || 1;
      for (let lag = Math.floor(lagMin) - 2; lag <= top; lag++) A[lag] = at(lag) / a0;
      this.top = top;

      const peak = (c, w) => { let m = -1; for (let i = Math.max(1, Math.round(c - w)); i <= Math.min(top, Math.round(c + w)); i++) if (A[i] > m) m = A[i]; return m; };
      const score = P => {
        let s = 0, w = 0;
        for (let k = 1; k <= 4; k++) if (P * k + 2 < top) { s += peak(P * k, 0.5 + 0.5 * k); w++; }
        const oct = Math.log2(60 * fr / P / BPM_LIKELY) / 0.6;
        return w ? s / w * Math.exp(-0.5 * oct * oct) : 0;
      };
      let best = 0, bp = 0;
      for (let P = lagMin; P <= lagMax; P += 0.5) { const s = score(P); if (s > best) { best = s; bp = P; } }
      if (!bp || best < 0.03) { this.conf *= 0.9; return; }
      bp = this._fine(bp);

      if (!this.P) { this.P = bp; this.beatF = n; this.fresh = true; return; }
      const cur = score(this.P);
      if (Math.abs(bp / this.P - 1) < 0.03) { this.P += (bp - this.P) * 0.3; this.altN = 0; }
      else {
        // Another tempo looks better: wait until it has done so for a while, a drum fill is not a new tempo
        const own = this._fine(this.P);
        if (Math.abs(own / this.P - 1) < 0.02) this.P += (own - this.P) * 0.2;
        if (Math.abs(bp / (this.alt || 1) - 1) < 0.04) this.altN++; else this.altN = 0;
        this.alt = bp;
        const wait = n < 8 * fr ? 3 : this._drumless() ? 60 : cur < best * 0.6 ? 9 : 18;
        if (this.altN >= wait && best > cur * 1.12) { this.P = bp; this.altN = 0; this.fresh = true; }
      }
    }

    // The peak four beats away gives the tempo four times more exactly
    _fine(P) {
      for (const k of [1, 2, 4]) {
        const c = P * k, w = Math.max(2, c * 0.02);
        if (c + w + 1 >= this.top) break;
        let bi = 0, bv = -9;
        for (let i = Math.round(c - w); i <= Math.round(c + w); i++) if (this.acf[i] > bv) { bv = this.acf[i]; bi = i; }
        const a = this.acf[bi - 1], b = this.acf[bi], e = this.acf[bi + 1], q = a - 2 * b + e;
        if (bv > 0.02 && b >= a && b >= e) P = (bi + (q < 0 ? clamp(0.5 * (a - e) / q, -0.5, 0.5) : 0)) / k;
      }
      return P;
    }

    /* ---- Beat position: lay the last beats on top of each other and see where the hits pile up ---- */
    _phase() {
      if (!this.P) return;
      const n = this.n, P = this.P, od = this.odf, have = Math.min(n, RING) - 4;
      const val = f => { const i = Math.floor(f), w = f - i; return od[(i + RING) % RING] * (1 - w) + od[(i + 1 + RING) % RING] * w; };
      const fold = phi => {
        let s = 0, wt = 0;
        for (let j = 0, w = 1; j < 16; j++, w *= 0.88) {
          const f = n - phi - j * P;
          if (n - f > have) break;
          s += w * (0.5 * val(f) + 0.25 * (val(f - 1.5) + val(f + 1.5))); wt += w;
        }
        return s / wt;
      };
      const F = [], m = Math.ceil(P);
      let sum = 0, bi = 0;
      for (let i = 0; i < m; i++) { F[i] = fold(i + 2); sum += F[i]; if (F[i] > F[bi]) bi = i; }
      const a = F[(bi + m - 1) % m], b = F[bi], c = F[(bi + 1) % m], q = a - 2 * b + c;
      const best = n - (bi + 2 + (q < 0 ? clamp(0.5 * (a - c) / q, -0.5, 0.5) : 0));
      const wrap = v => v - P * Math.round(v / P);
      const own = F[Math.round((((n - 2 - this.beatF) % P) + P) % P) % m] || 0, mean = sum / m;
      const err = wrap(best - this.beatF);

      if (this.fresh) { this.beatF += err; this.fresh = false; this.jumpN = 0; }
      else if (Math.abs(err) < 0.14 * P) { this.beatF += err * (this._drumless() ? 0.04 : 0.22); this.jumpN = 0; }
      else if (F[bi] > own * 1.18 && ++this.jumpN >= (n < 10 * this.fr ? 4 : this._drumless() ? 60 : 12)) { // ~2 s of proof before moving the beat
        this.beatF += err; this.jumpN = 0;
      } else {
        // Stay, but follow the nearest hits
        let li = 0, lv = -1;
        const base = n - 2 - this.beatF, w = Math.round(0.08 * P);
        for (let i = -w; i <= w; i++) { const v = F[((Math.round(base + i) % m) + m) % m] || 0; if (v > lv) { lv = v; li = i; } }
        if (lv > mean * 1.3 && !this._drumless()) this.beatF -= li * 0.12;
      }
      const now = clamp((own / (mean + 1e-6) - 1.15) / 1.6, 0, 1) * clamp(this.acf[Math.round(P)] / 0.22 + 0.25, 0, 1);
      this.conf += (now - this.conf) * 0.15;
      if (!this.locked) { if (this.conf > 0.22) this.locked = true; }
      else if (this.conf < 0.09) this.locked = false;
    }

    _pos(n) { return (((n - this.one) % this.bar) + this.bar) % this.bar; }

    /* ---- A beat has passed: what did it sound like, and where in the bar are we? ---- */
    _beat() {
      const f0 = this.beatF, fr = this.fr, w = Math.round(0.055 * fr);
      const top = tr => { let m = 0; for (let i = Math.round(f0) - w; i <= f0 + w; i++) if (i > 0 && i <= this.n) m = Math.max(m, tr[(i + RING) % RING]); return Math.min(1.2, m); };
      const k = top(this.trk[0]), s = top(this.trk[1]);
      const len = Math.hypot(...this.chr) || 1, chr = Array.from(this.chr, v => v / len);
      this.chr.fill(0);
      // Chord change on the beat before this one: the two beats before it against the two beats from it on.
      // (Beat against beat would also react to a bass that simply plays on every other beat.)
      const cs = this.chords; cs.push(chr); if (cs.length > 4) cs.shift();
      let c = 0;
      if (cs.length === 4) {
        let dot = 0, x = 0, y = 0;
        for (let i = 0; i < 12; i++) { const u = cs[0][i] + cs[1][i], v = cs[2][i] + cs[3][i]; dot += u * v; x += u * u; y += v * v; }
        c = Math.sqrt(Math.max(0, 1 - dot / Math.sqrt(x * y + 1e-9)));
      }
      const e = 20 * Math.log10(this.eSum / Math.max(1, this.eN) + 1e-6), h = this.hSum / Math.max(1, this.eN);
      this.eSum = this.eN = this.hSum = 0;
      const past = this.eHist.slice(-4), j = past.length === 4 ? clamp((e - past.reduce((x, y) => x + y) / 4) / 6, 0, 1) : 0;
      this.eHist.push(e); if (this.eHist.length > 8) this.eHist.shift();
      this.hist.push([k, s, c, h]); if (this.hist.length > 48) this.hist.shift();

      if (this.locked) this._findOne(this.beatN, k, s, c, j);
      this.beatF += this.P;
      this.beatN++;
      this.out.push({ e: 'beat', t: this._time(this.beatF), n: this.beatN, pos: this._pos(this.beatN), bar: this.bar, P: this.P / fr, conf: this.conf, locked: this.locked, db: e });
    }

    // Which beat is the "1"? Chords and bass notes change on it, the kick is strongest there, the
    // snare or clap answers on 2 and 4, and new parts of a song start on it.
    _findOne(n, k, s, c, j) {
      if (this.oneHeld) return;
      const M = this.bar, q = this.pos[n % M], a = Math.max(0.12, 1 / (q.w + 1)), z = this.pos[(n + M - 1) % M];
      q.k += (k - q.k) * a; q.s += (s - q.s) * a; z.c += (c - z.c) * a; q.j = Math.max(j, q.j * 0.93); q.w++;
      if (++this.heard < M * 2) return;
      const f = i => this.pos[(i % M + M) % M];
      const avg = key => { let v = 0; for (let i = 0; i < M; i++) v += this.pos[i][key] / M; return v; };
      const mk = avg('k'), ms = avg('s'), mc = avg('c'), mj = avg('j');
      let best = 0, bs = -99, cur = 0;
      for (let i = 0; i < M; i++) {
        let v = 2.2 * (f(i).c - mc) / (mc + 0.12) + 1.0 * (f(i).k - mk) / (mk + 0.25) + 0.9 * (f(i).j - mj);
        if (M === 4) v += 0.9 * (f(i + 1).s + f(i + 3).s - f(i).s - f(i + 2).s) / (ms * 2 + 0.3) + 0.35 * (f(i + 2).k - mk) / (mk + 0.25);
        else v += 0.7 * (ms - f(i).s) / (ms + 0.2);
        if (i === ((this.one % M) + M) % M) cur = v;
        if (v > bs) { bs = v; best = i; }
      }
      const margin = this.heard < M * 6 ? 0.1 : 0.45;
      if (best !== ((this.one % M) + M) % M && bs > cur + margin) { if (++this.oneN >= (this.heard < M * 6 ? 2 : M * 2)) { this.one = best; this.oneN = 0; } }
      else this.oneN = 0;
    }

    // The user says "this is the 1"
    tapOne(t) {
      if (!this.P) return;
      const f = this.n + (t + DELAY_S - this.tEnd) * this.fr;
      this.one = this.beatN + Math.round((f - this.beatF) / this.P);
      this.oneHeld = true;
    }
    setBar(m) { if (m !== this.bar) { this.bar = m; this.newBar(); this.heard = 0; } }
  }

  return { BeatEngine, HOP, DELAY_S };
}
if (typeof module !== 'undefined' && module.exports) module.exports = beatCore;
