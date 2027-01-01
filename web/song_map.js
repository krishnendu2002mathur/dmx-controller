/* ============================================================================
 * SongMap - what a whole song looks like: loudness and bass for every 0.2 s of it.
 *   MP3 files:  filled in one go from the decoded file.
 *   Spotify:    filled while the song plays, then remembered for the next time.
 * plan() turns it into sections and drops; cue() says what is happening and what comes next.
 * ============================================================================ */
(function (root) {
  'use strict';

  const CELL = 0.2;           // seconds
  const MAX_CELLS = 9000;     // 30 minutes
  const SIDE = 20;            // cells compared before and after a point (4 s)
  const CHANGE_DB = 3;        // a new section
  const DROP_DB = 5;          // a drop: this much louder...
  const DROP_LEVEL = -7;      // ...and close to the loudest parts of the song
  const SPACING = 35;         // cells between two section changes (7 s)
  const MIN_KNOWN = 0.25;     // share of the song needed before planning anything
  const BUILD_S = 6;          // the build-up before a drop
  const DARK_S = 0.35;        // darkness right before it

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const toByte = (db) => Math.round(clamp(db, -90, 10) * 2) + 181; // 1..201, 0 = not heard yet
  const toDb = (b) => (b - 181) / 2;
  const pack = (a) => { let s = ''; for (const v of a) s += String.fromCharCode(v); return btoa(s); };
  const unpack = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  class SongMap {
    constructor(duration) {
      this.duration = duration;
      this.size = clamp(Math.ceil(duration / CELL), 1, MAX_CELLS);
      this.full = new Uint8Array(this.size);
      this.bass = new Uint8Array(this.size);
      this.known = 0;
      this.forget();
    }

    get coverage() { return this.known / this.size; }

    // One live audio frame at `pos` seconds. Kept aside until confirm(), because right after someone
    // seeks we still think we are at the old position.
    hear(pos, fullDb, bassDb) {
      const i = Math.floor(pos / CELL);
      if (i !== this.cur) { this._close(); this.cur = i; }
      this.n++;
      this.sumF += Math.pow(10, fullDb / 10);
      this.sumB += Math.pow(10, bassDb / 10);
    }
    _close() {
      if (this.n >= 3 && this.cur >= 0 && this.cur < this.size) {
        this.waiting.push([this.cur, toByte(10 * Math.log10(this.sumF / this.n + 1e-9)), toByte(10 * Math.log10(this.sumB / this.n + 1e-9))]);
      }
      this.n = this.sumF = this.sumB = 0;
    }
    confirm() { for (const [i, f, b] of this.waiting) this._set(i, f, b); this.waiting = []; }
    forget() { this.waiting = []; this.cur = -1; this.n = this.sumF = this.sumB = 0; }
    _set(i, f, b) { if (!this.full[i]) this.known++; this.full[i] = f; this.bass[i] = b; }

    // Fills the gaps from an earlier listen, matched for volume where the two overlap
    absorb(old) {
      if (!old || old.size !== this.size) return;
      const shift = (a, b) => {
        const d = [];
        for (let i = 0; i < this.size; i++) if (this.full[i] && old.full[i]) d.push(a[i] - b[i]);
        return d.length < 10 ? 0 : d.sort((x, y) => x - y)[d.length >> 1];
      };
      const df = shift(this.full, old.full), db = shift(this.bass, old.bass);
      for (let i = 0; i < this.size; i++) {
        if (!this.full[i] && old.full[i]) this._set(i, clamp(old.full[i] + df, 1, 201), clamp(old.bass[i] + db, 1, 201));
      }
    }

    // Whole song at once: the full mix and its bass-only version, as samples
    static fromSamples(full, bass, sampleRate) {
      const m = new SongMap(full.length / sampleRate), step = Math.round(sampleRate * CELL);
      const level = (x, a) => {
        const e = Math.min(x.length, a + step);
        let s = 0;
        for (let i = a; i < e; i++) s += x[i] * x[i];
        return toByte(10 * Math.log10(s / Math.max(1, e - a) + 1e-9));
      };
      for (let i = 0; i < m.size; i++) m._set(i, level(full, i * step), level(bass, i * step));
      return m;
    }

    save() { return JSON.stringify({ d: this.duration, f: pack(this.full), b: pack(this.bass) }); }
    static load(text) {
      try {
        const o = JSON.parse(text), m = new SongMap(+o.d), f = unpack(o.f), b = unpack(o.b);
        if (f.length !== m.size || b.length !== m.size) return null;
        for (let i = 0; i < m.size; i++) if (f[i]) m._set(i, f[i], b[i]);
        return m;
      } catch { return null; }
    }

    // Loudness and bass together, in dB below the song's own loud parts. NaN = not heard yet
    levels() {
      const rel = (a) => {
        const s = Array.from(a).filter(Boolean).sort((x, y) => x - y), top = s.length ? toDb(s[Math.floor((s.length - 1) * 0.9)]) : 0;
        return Array.from(a, (v) => (v ? clamp(toDb(v) - top, -30, 3) : NaN));
      };
      const f = rel(this.full), b = rel(this.bass);
      return f.map((v, i) => (v + b[i]) / 2);
    }

    // { sections: [{ t, end, kind: 'quiet' | 'groove' | 'peak' }], drops: [seconds] }
    plan() {
      if (this.coverage < MIN_KNOWN) return { sections: [], drops: [] };
      const L = this.levels(), n = L.length, sum = new Float64Array(n + 1), cnt = new Uint32Array(n + 1);
      for (let i = 0; i < n; i++) { const ok = L[i] === L[i]; sum[i + 1] = sum[i] + (ok ? L[i] : 0); cnt[i + 1] = cnt[i] + (ok ? 1 : 0); }
      const mean = (a, b) => {
        a = Math.max(0, a); b = Math.min(n, b);
        const c = cnt[b] - cnt[a];
        return b > a && c >= (b - a) * 0.8 ? (sum[b] - sum[a]) / c : NaN;
      };

      const jumps = [];
      for (let i = SIDE; i + SIDE <= n; i++) {
        const j = mean(i, i + SIDE) - mean(i - SIDE, i);
        if (Math.abs(j) >= CHANGE_DB) jumps.push({ i, j });
      }
      jumps.sort((a, b) => Math.abs(b.j) - Math.abs(a.j));
      const cuts = [];
      for (const c of jumps) {
        if (cuts.some((k) => Math.abs(k.i - c.i) < SPACING)) continue;
        cuts.push(c);
      }
      const drops = [];
      for (const c of cuts) {
        // The exact spot: the sharpest step close by
        let best = -1, at = c.i;
        for (let k = c.i - 8; k <= c.i + 8; k++) {
          const s = (mean(k, k + 2) - mean(k - 2, k)) * Math.sign(c.j);
          if (s > best) { best = s; at = k; }
        }
        c.at = at;
        if (c.j >= DROP_DB && mean(at, at + SIDE) >= DROP_LEVEL) drops.push(+(at * CELL).toFixed(2));
      }
      cuts.sort((a, b) => a.at - b.at);
      const edges = [0, ...cuts.map((c) => c.at), n], sections = [];
      for (let k = 0; k + 1 < edges.length; k++) {
        const lv = mean(edges[k], edges[k + 1]);
        if (lv !== lv) continue;
        sections.push({ t: +(edges[k] * CELL).toFixed(2), end: +(edges[k + 1] * CELL).toFixed(2), kind: lv < -9 ? 'quiet' : lv > -3.5 ? 'peak' : 'groove' });
      }
      return { sections, drops: drops.sort((a, b) => a - b) };
    }
  }

  // Where are we? section: index or -1; build: 0..1 on the way to a drop; dark: just before it;
  // sinceDrop: seconds since the last drop
  function cue(plan, pos) {
    let section = -1, build = 0, dark = false, sinceDrop = Infinity;
    for (let i = 0; i < plan.sections.length; i++) if (pos >= plan.sections[i].t && pos < plan.sections[i].end) section = i;
    for (const d of plan.drops) {
      const left = d - pos;
      if (left > 0 && left <= BUILD_S) { build = 1 - left / BUILD_S; dark = left <= DARK_S; }
      else if (left <= 0 && -left < sinceDrop) sinceDrop = -left;
    }
    return { section, kind: section < 0 ? '' : plan.sections[section].kind, build, dark, sinceDrop };
  }

  const exported = { SongMap, cue, CELL };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.SongMaps = exported;
})(typeof window !== 'undefined' ? window : globalThis);
