/* ============================================================================
 * LightShow - decides what the light does, the way an operator at a light desk works:
 *   - It learns the groove. A drum that came at the same place in the last bars is expected
 *     there again, so its flash is sent ahead of time and lands exactly on the hit.
 *   - Every beat of the bar has its own color. The same beat always looks the same: nothing
 *     changes while the same groove repeats.
 *   - The look changes when the MUSIC changes, on the "1". When a part comes back (the chorus),
 *     so does its look.
 *   - Kick = pulse, snare = bright accent, the "1" = strongest. No drums = slow fades.
 *
 * feed() takes the events of BeatEngine and returns cues { id, kind, t, rgb, lv, ms }.
 * t is the time (s) of the sound the cue belongs to, often still in the future.
 * ============================================================================ */
(function (root) {
  'use strict';

  // Must match CueKind in include/cue_player.h
  const HIT = 0, ACCENT = 1, LEVEL = 2, WASH = 3, STROBE = 4, CANCEL = 5, DARK = 6, BUMP = 7, CLEAR = 8;
  const DJ = 7, JUMP = 0, RANDOM = 1, PUNCH = 2, PARTY = 3, WARMCOOL = 4, SPECTRUM = 5, GROOVE = 6;

  const PAL8 = [[255, 0, 0], [0, 255, 40], [0, 60, 255], [255, 200, 0], [255, 0, 170], [0, 230, 255], [255, 70, 0], [150, 0, 255]];
  // Colors for beats 1, 2, 3, 4. Neighbours differ strongly, so every beat can be seen.
  const LOOKS = [
    [[255, 0, 0], [0, 60, 255], [255, 0, 170], [0, 230, 255]],
    [[0, 60, 255], [255, 200, 0], [150, 0, 255], [0, 255, 40]],
    [[255, 0, 170], [0, 255, 40], [255, 70, 0], [0, 60, 255]],
    [[0, 230, 255], [255, 0, 0], [0, 255, 40], [150, 0, 255]],
    [[150, 0, 255], [255, 70, 0], [0, 60, 255], [255, 200, 0]],
    [[255, 70, 0], [0, 230, 255], [255, 0, 0], [0, 255, 40]]
  ];
  const AHEAD_S = 0.45;        // how far ahead cues are sent: longer than the worst Wi-Fi hiccup
  const SAME_S = 0.045;        // two hits this close to the same place in the bar are the same hit
  const NEW_PART = 0.55;       // how different a bar must be to count as a new part of the song
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const mod = (a, m) => ((a % m) + m) % m;

  function hue(h) {
    h = mod(h, 360) / 60;
    const x = Math.round(255 * (1 - Math.abs(h % 2 - 1))), i = Math.floor(h);
    return [[255, x, 0], [x, 255, 0], [0, 255, x], [0, x, 255], [x, 0, 255], [255, 0, x]][i];
  }

  // True while the sound has suddenly fallen by 80% or more (-14 dB) for longer than the song's usual gaps
  class CutDetector {
    constructor() { this.reset(); }
    reset() { this.on = false; this.env = -120; this.low = 0; this.bins = []; this.last = 0; }
    step(t, db, P) {
      const dt = clamp(t - this.last, 0, 0.2); this.last = t;
      this.env = Math.max(db, this.env - dt * 250);
      if (this.on) {
        if (this.env > this.ref - 10 || (t - this.since > 1.5 && this.env > -60)) { this.on = false; this.low = 0; this.bins = []; }
        return this.on;
      }
      if (!this.low) {
        this.ref = this.bins.length ? Math.max(...this.bins.map(b => b.hi)) : -120;
        this.floor = this.bins.length > 1 ? Math.min(...this.bins.slice(0, -1).map(b => b.lo)) : -120;
      }
      if (this.bins.length >= 6 && this.ref > -45 && this.env < this.ref - 14) {
        if (!this.low) this.low = t;
        const d = t - this.low;
        if ((d > 0.09 && this.env < this.floor - 6) || d > Math.max(0.45, (P || 0.8) * 1.15)) { this.on = true; this.since = t; return true; }
      } else this.low = 0;
      const b = this.bins[this.bins.length - 1];
      if (!b || t - b.t >= 0.25) { this.bins.push({ t, hi: this.env, lo: this.env }); if (this.bins.length > 10) this.bins.shift(); }
      else { b.hi = Math.max(b.hi, this.env); b.lo = Math.min(b.lo, this.env); }
      return false;
    }
  }

  class LightShow {
    constructor() { this.mode = DJ; this.decay = 35; this.glow = 15; this.own = [255, 255, 255]; this.id = 0; this.reset(); }

    reset() {
      this.now = 0; this.P = 0; this.bt = 0; this.bn = 0; this.one = 0; this.M = 4; this.locked = false;
      this.hits = [[], [], []];
      this.plan = [];
      this.missed = 0; this.paused = false;
      this.drumT = -9; this.fast = undefined;
      this.bass = this.bassRef = -99; this.thinS = this.fullS = 0; this.dropAt = null; this.loud = 0; this.soft = 0;
      this.lvlT = -9; this.sentLv = -1; this.washBar = -1;
      this.cut = new CutDetector();
      this.parts = []; this.part = -1; this.partT = -9; this.look = 0; this.nextLook = 0; this.odd = null; this.follow = {};
      this.newBar();
      this.strobeT = -99; this.kickCount = 0;
      this.stats = { ahead: 0, live: 0, missed: 0 };
      this.out = [];
    }
    newBar() { this.acc = { mel: null, n: 0, r: [0, 0, 0], db: 0 }; }

    cue(kind, t, rgb, lv, ms, id) {
      if (id === undefined) id = this.id = this.id % 250 + 1;
      this.out.push({ id, kind, t, rgb: rgb || [0, 0, 0], lv: clamp(lv || 0, 0, 1), ms: clamp(Math.round(ms || 0), 0, 2040) });
      return id;
    }

    feed(m) {
      this.out = [];
      if (m.e === 'fr') this._frame(m);
      else if (m.e === 'on') this._onset(m);
      else if (m.e === 'beat') this._beat(m);
      return this.out;
    }

    beatAt(t) { return this.bn + (t - this.bt) / this.P; }
    timeOf(b) { return this.bt + (b - this.bn) * this.P; }
    get drums() { return this.now - this.drumT < Math.max(1.1, this.P * 2.6); }

    /* ---- colors ---- */
    color(b) {
      const beat = Math.floor(b + 0.2), pos = this.locked ? mod(beat - this.one, this.M) : (this.kickCount >> 2) % 4;
      switch (this.mode) {
        case JUMP: return PAL8[pos % 4];
        case RANDOM: { let c; do c = Math.floor(Math.random() * 8); while (c === this.rc); this.rc = c; return PAL8[c]; }
        case PUNCH: return this.own.some(v => v) ? this.own : [255, 255, 255];
        case WARMCOOL: return pos % 2 ? [0, 150, 255] : [255, 70, 0];
        case GROOVE: return hue(this.locked ? (b - this.one) * 45 : this.now * 40);
        default: return LOOKS[this.look][pos % 4];
      }
    }

    // One drum hit becomes one cue
    paint(k, b, t, s, id) {
      const P = this.P && this.locked ? this.P : 0.5, tau = P * 1000 * (0.1 + 0.0045 * this.decay);
      const beat = Math.round(b), on = this.locked && Math.abs(b - beat) < 0.12, one = on && mod(beat - this.one, this.M) === 0;
      const soft = 0.72 + 0.28 * this.loud;
      if (this.mode === SPECTRUM) return 0;
      // The main beats lead. Soft thumps between them (bass notes, ghost kicks) only nudge the light.
      if (k === 0 && this.locked && !on && s < 0.6) return this.cue(BUMP, t, null, this.glow / 100 + 0.12 + 0.25 * s, 90, id);
      if (k === 0) return this.cue(HIT, t, this.color(b), (one ? 1 : on || !this.locked ? 0.8 + 0.15 * s : 0.55 + 0.2 * s) * soft, one ? tau * 1.25 : tau, id);
      if (k === 1) {
        if (this.mode === DJ || this.mode === PARTY) return this.cue(ACCENT, t, this.color(b), (0.8 + 0.2 * s) * soft, tau * 0.9, id);
        return 0;
      }
      if (k === 2 && (this.mode === DJ || this.mode === PARTY) && this.loud > 0.6) return this.cue(BUMP, t, null, this.glow / 100 + 0.16 + 0.1 * s, 70, id);
      return 0;
    }

    /* ---- the groove: what is expected, and when ---- */
    heardAt(k, b) {
      const tol = SAME_S / this.P, h = this.hits[k];
      for (let i = h.length - 1; i >= 0; i--) { if (h[i].b < b - tol) return null; if (h[i].b <= b + tol) return h[i]; }
      return null;
    }

    expect(k, b) {
      const M = this.M, at = l => this.heardAt(k, b - l);
      const b1 = at(M), b2 = at(2 * M), b3 = at(3 * M);
      let use = null;
      if ([b1, b2, b3].filter(Boolean).length >= 2) use = [[b1, M], [b2, 2 * M], [b3, 3 * M]];
      else {
        const h = M / 2, a1 = at(h), a2 = at(1), a3 = at(2), a4 = at(3);
        if (a2 && a3 && a4) use = [[a2, 1], [a3, 2], [a4, 3]];
        else if (M === 4 && a1 && b1 && at(1.5 * M)) use = [[a1, h], [b1, M]];
      }
      if (!use) return null;
      use = use.filter(u => u[0]);
      return { b: use.reduce((s, [h, l]) => s + h.b + l, 0) / use.length, s: use.reduce((s, u) => s + u[0].s, 0) / use.length };
    }

    _plan() {
      const from = this.beatAt(this.now) + 0.03, to = this.beatAt(this.now + AHEAD_S), P = this.P;
      // The tempo estimate gets better all the time: move cues that are already on their way
      for (const p of this.plan) {
        const t = this.timeOf(p.b);
        if (t - this.now > 0.12 && Math.abs(t - p.t) > 0.007) { p.t = t; this.paint(p.k, p.b, t, p.s, p.id || undefined); }
      }
      if (this.paused) return;
      for (let k = 0; k < 3; k++) for (const l of [1, 2, this.M]) for (let i = this.hits[k].length - 1; i >= 0; i--) {
        const q = this.hits[k][i].b + l;
        if (q < from) break;
        if (q > to || this.plan.some(p => p.k === k && Math.abs(p.b - q) * P < 0.07)) continue;
        const x = this.expect(k, q);
        if (!x || x.b < from || this.plan.some(p => p.k === k && Math.abs(p.b - x.b) * P < 0.07)) continue;
        const t = this.timeOf(x.b);
        this.plan.push({ k, b: x.b, t, s: x.s, id: this.paint(k, x.b, t, x.s), ok: false });
        this.stats.ahead++;
      }
    }

    // Expected drums that did not come: once is a variation, twice means the drums have stopped
    _check() {
      for (const p of this.plan) if (!p.ok && !p.late && this.now - p.t > 0.075) {
        p.late = true;
        if (p.id) this.cue(CANCEL, p.t, null, 0, 0, p.id); // in time only if the speaker is slower than we are
        if (p.k < 2) {
          this.stats.missed++;
          if (++this.missed >= 2 && !this.paused) { this.paused = true; this.cue(CLEAR, this.now, null, 0, 0); this.plan = this.plan.filter(q => q.t < this.now); }
        }
      }
      while (this.plan.length && this.plan[0].t < this.now - 0.5) this.plan.shift();
    }

    _onset(m) {
      const k = m.k;
      if (k === 3) { // notes only matter while there are no drums
        if (!this.drums && this.mode !== SPECTRUM && m.s > 0.35) this.cue(BUMP, m.t, null, 0.35 + 0.4 * m.s * this.loud, 350);
        return;
      }
      if (k < 2) {
        if (!k) {
          if (this.thinS > Math.max(3, this.P * this.M * 1.6) && m.s > 0.5) this.dropAt = m;
        }
        this.drumT = m.t; this.missed = 0; this.paused = false;
        if (!k) this.kickCount++;
      }
      const lk = this.locked && this.P, b = lk ? this.beatAt(m.t) : 0;
      this.acc.r[k]++;
      const p = lk && this.plan.find(q => q.k === k && Math.abs(q.t - m.t) < 0.07);
      if (p) p.ok = true;
      else { this.paint(k, b, m.t, m.s); if (k < 2) this.stats.live++; }
      if (lk) { const h = this.hits[k]; h.push({ b, s: m.s }); if (h.length > 160) h.shift(); }
    }

    // Build-ups take the deep bass away, the drop brings it back
    _bass(m, dt) {
      this.bass = m.low > this.bass ? m.low : this.bass - 30 * dt;
      this.bassRef = Math.max(this.bass, this.bassRef - 0.05 * dt, -70);
      const thin = this.bass < this.bassRef - 9;
      if (this.bass > this.bassRef - 5) {
        if (this.dropAt && m.t - this.dropAt.t < 0.12 && this.kickCount > 7) this._drop(this.dropAt);
        this.fullS += dt;
        if (this.fullS > 0.12) this.thinS = 0; // a kick may be noticed a moment after the bass
      } else { this.fullS = 0; if (thin) this.thinS += dt; }
      if (this.dropAt && m.t - this.dropAt.t >= 0.12) this.dropAt = null;
    }
    _drop(m) {
      this.dropAt = null; this.thinS = 0;
      if ((this.mode === DJ || this.mode === PARTY) && m.t - this.strobeT > 8) { this.strobeT = m.t; this.cue(STROBE, m.t, null, 1, 350); }
      if (m.t - this.partT < 0.6) return; // the look has just changed on this very beat
      // Go to the look that followed this part last time, or to a new one
      const next = this.follow[this.part];
      if (next !== undefined && next !== this.part) { this.part = next; this.look = this.parts[next].look; }
      else this._newPart(null);
      this.odd = null; this.newBar();
    }

    /* ---- parts of the song ---- */
    _newPart(f) {
      this.look = this.nextLook % LOOKS.length; this.nextLook++;
      this.parts.push({ f, look: this.look, n: 0 });
      if (this.part >= 0) this.follow[this.part] = this.parts.length - 1;
      this.part = this.parts.length - 1; this.partT = this.now;
    }
    _differs(a, b) {
      if (!a || !b) return 9;
      let d = 0;
      for (let i = 0; i < a.mel.length; i++) d += Math.abs(a.mel[i] - b.mel[i]) / a.mel.length;
      const r = [0, 1, 2].reduce((s, i) => s + Math.min(1, Math.abs(a.r[i] - b.r[i]) / [4, 3, 10][i]), 0);
      return 2.2 * d + 0.45 * r + Math.min(1, Math.abs(a.db - b.db) / 10);
    }
    _mixIn(a, f, w) {
      for (let i = 0; i < f.mel.length; i++) a.mel[i] += (f.mel[i] - a.mel[i]) * w;
      a.r = a.r.map((v, i) => v + (f.r[i] - v) * w); a.db += (f.db - a.db) * w;
    }
    _bar() {
      const a = this.acc;
      if (a.n < 8) { this.newBar(); return; }
      const f = { mel: a.mel.map(v => v / a.n), r: a.r, db: a.db / a.n };
      this.newBar();
      if (this.part < 0) { this._newPart(f); return; }
      const cur = this.parts[this.part];
      if (cur.f && cur.n < 3) { // just started: still learning what this part sounds like
        cur.n++;
        const w = this.parts.length === 1 && cur.n < 3 ? 1 : 0.5, d0 = this._differs(cur.f, f);
        if (d0 < NEW_PART * 2 || this.parts.length === 1) { this._mixIn(cur.f, f, w); return; }
      }
      if (!cur.f) { // first bar after a drop: heard this part before?
        let bi = -1, bd = NEW_PART;
        this.parts.forEach((p, i) => { const d = this._differs(p.f, f); if (i !== this.part && d < bd) { bd = d; bi = i; } });
        if (bi >= 0) { this.parts[bi].look = cur.look; this.parts.pop(); for (const k in this.follow) if (this.follow[k] === this.part) this.follow[k] = bi; this.part = bi; }
        else cur.f = f;
        return;
      }
      const d = this._differs(cur.f, f);
      if (d < NEW_PART) { // same part: remember its average
        this.odd = null;
        this._mixIn(cur.f, f, 0.2);
        return;
      }
      // One different bar is a drum fill. Two of the same kind are a new part.
      if (!(this.odd && this._differs(this.odd, f) < NEW_PART * 1.3)) { this.odd = f; return; }
      this.odd = null;
      let bi = -1, bd = NEW_PART * 0.9;
      this.parts.forEach((p, i) => { const q = this._differs(p.f, f); if (i !== this.part && q < bd) { bd = q; bi = i; } });
      if (bi >= 0) { this.follow[this.part] = bi; this.part = bi; this.look = this.parts[bi].look; }
      else this._newPart(f);
    }

    _beat(m) {
      this._grid(m.t, m.n, m.P, m.pos, m.bar, m.locked);
      if (m.pos === 0 && m.locked) this._bar();
    }

    _grid(bt, bn, P, pos, bar, locked) {
      const one = bn - pos;
      this.bt = bt; this.bn = bn; this.P = P; this.M = bar;
      if (locked && mod(one - this.one, bar)) { // the "1" is somewhere else than we thought
        if (this.plan.length) this.cue(CLEAR, this.now, null, 0, 0);
        this.plan = [];
      }
      this.one = one;
      if (this.locked && !locked) { this.plan = []; this.hits = [[], [], []]; this.cue(CLEAR, this.now, null, 0, 0); }
      this.locked = locked;
    }

    _frame(m) {
      const dt = clamp(m.t - this.now, 0, 0.1);
      this.now = m.t;
      this.fast = this.fast === undefined ? m.db : m.db > this.fast ? m.db : this.fast + (m.db - this.fast) * Math.min(1, dt / 0.15);
      const l = clamp((this.fast - m.ref + 26) / 24, 0, 1);
      this.loud += (l - this.loud) * Math.min(1, dt / (l > this.loud ? 0.08 : 0.5));
      if (m.P) {
        // A tap on "this is the 1", a new tempo or a moved beat: what was learned no longer lines up
        if (this.P && this.locked) {
          const slip = Math.abs(m.bt - this.timeOf(m.bn)), same = Math.abs(m.P / this.P - 1) < 0.05;
          if (slip > 0.06 || !same) { this.hits = [[], [], []]; if (this.plan.length) this.cue(CLEAR, m.t, null, 0, 0); this.plan = []; }
        }
        this._grid(m.bt, m.bn, m.P, m.pos, m.bar, m.locked);
      }
      if (this.locked) { this._check(); this._plan(); }
      const a = this.acc;
      if (!a.mel) a.mel = new Array(m.mel.length).fill(0);
      for (let i = 0; i < m.mel.length; i++) a.mel[i] += m.mel[i];
      a.db += m.db; a.n++;
      this._bass(m, dt);

      const wasCut = this.cut.on, cut = this.cut.step(m.t, m.db, this.locked ? this.P : 0);
      if (cut) { if (!wasCut || m.t - this.lvlT > 0.5) { this.lvlT = m.t; this.cue(DARK, m.t, null, 0, 0); } this.sentLv = -1; this.washBar = -1; return; }
      this._ambient(m);
    }

    /* ---- between the hits ---- */
    _ambient(m) {
      const g = this.glow / 100, t = m.t;
      if (this.mode === SPECTRUM) {
        if (t - this.lvlT < 0.03) return;
        this.lvlT = t;
        const [i, j, k] = m.iv, top = (a, b) => { let v = 0; for (let x = a; x < b; x++) v = Math.max(v, m.mel[x]); return v; };
        const v = [top(0, i), top(i, j), top(j, m.mel.length)], c = v.map(x => Math.round(255 * x * x)), hi = Math.max(...v);
        this.cue(WASH, t, c, g + (1 - g) * hi * hi, 30);
        return;
      }
      if (t - this.lvlT < 0.08) return;
      if (this.drums) {
        this.washBar = -1;
        const lv = g * (0.45 + 0.55 * this.loud);
        if (Math.abs(lv - this.sentLv) > 0.015 || t - this.lvlT > 0.5) { this.lvlT = t; this.sentLv = lv; this.cue(LEVEL, t, null, lv, 120); }
        return;
      }
      // No drums: breathe with the music, one slow color change per bar
      this.lvlT = t; this.sentLv = -1;
      const secs = this.locked ? this.M * this.P : 3, bar = this.locked ? Math.floor((this.beatAt(t) - this.one) / this.M + 0.02) : Math.floor(t / 3);
      const pal = this.mode === PUNCH ? [this.color(0)] : this.mode === WARMCOOL ? [[255, 70, 0], [0, 150, 255]] : this.mode === JUMP || this.mode === RANDOM ? PAL8 : this.mode === GROOVE ? null : LOOKS[this.look];
      const rgb = pal ? pal[mod(bar, pal.length)] : this.color(this.locked ? this.beatAt(t) : 0);
      const lv = m.db < -62 ? g : Math.max(g, 0.1 + 0.6 * this.loud);
      if (bar !== this.washBar) { this.washBar = bar; this.cue(WASH, t, rgb, lv, secs * 450); }
      else this.cue(LEVEL, t, null, lv, 200);
    }
  }

  const exported = { LightShow, CutDetector, LOOKS, PAL8, KIND: { HIT, ACCENT, LEVEL, WASH, STROBE, CANCEL, DARK, BUMP, CLEAR } };
  if (typeof module !== 'undefined' && module.exports) module.exports = exported;
  else root.LightShowLib = exported;
})(typeof window !== 'undefined' ? window : globalThis);
