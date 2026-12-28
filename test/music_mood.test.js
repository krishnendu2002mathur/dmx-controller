// Tests for the music mood analysis behind Beat Sync. Run: node --test test/music_mood.test.js
// WEB_DIR can point at another copy of web/ to compare versions.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const WEB = path.resolve(process.env.WEB_DIR || path.join(__dirname, '..', 'web'));
const MM = require(path.join(WEB, 'music_mood.js'));

const HOPS = [10.67, 33]; // live audio frames vs. slow ones

const analyzer = (style) => { const m = new MM.MusicStateAnalyzer(style); return { step: (f) => ({ analysis: m.update(f) }) }; };

// Plays sections of synthetic frames; returns state changes and the beatRate trace
function play(d, hop, sections) {
  let t = 1000, nextBeat = 0, n = 0, state = '';
  const states = [], rates = [];
  for (const s of sections) {
    const t0 = t, period = 60000 / (s.bpm || s.predictedBpm || 120);
    while (t < t0 + s.ms) {
      const u = (t - t0) / s.ms;
      const beat = !!(s.bpm || s.predictedBpm) && t >= nextBeat;
      if (beat) { n++; nextBeat = Math.max(nextBeat + period, t + period / 2); }
      const mix = (a, b) => (b == null ? a : a + (b - a) * u);
      const { analysis } = d.step({
        energy: mix(s.energy, s.energyEnd), bass: mix(s.bass, s.bassEnd), mid: s.mid ?? 0.4, high: 0.3,
        beat, beatPredicted: beat && !s.bpm, snare: beat && !!s.bpm && n % 2 === 0,
        beatStrength: beat ? 0.55 : 0, punch: s.punch ?? 0.4, flux: beat ? 0.4 : 0.1,
        flatness: 0.2, audioActive: true, timestamp: t
      });
      if (analysis.state !== state) {
        state = analysis.state;
        states.push({ section: s.name, atMs: t - t0, state });
      }
      rates.push(analysis.beatRate);
      t += hop;
    }
  }
  return { states, rates };
}

const GROOVE = { name: 'groove', ms: 14000, bpm: 120, energy: 0.40, bass: 0.42 };
const PEAK = { name: 'peak', ms: 14000, bpm: 120, energy: 0.8, bass: 0.8, punch: 0.5 };

for (const hop of HOPS) {
  test(`beatRate measures ~2 beats/s at 120 BPM (${hop} ms frames)`, () => {
    const { rates } = play(analyzer(), hop, [GROOVE]);
    const tail = rates.slice(-Math.round(4000 / hop));
    const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
    assert.ok(mean > 1.7 && mean < 2.6, `mean ${mean}`);
  });

  test(`groove comes back right after a short breakdown (${hop} ms frames)`, () => {
    const { states } = play(analyzer(), hop, [
      PEAK, { name: 'break', ms: 3000, energy: 0.25, bass: 0.1, mid: 0.3, punch: 0.1 }, { ...GROOVE, name: 'return' }
    ]);
    assert.ok(states.some(s => s.section === 'break' && s.state === 'BREAKDOWN'));
    const back = states.find(s => s.section === 'return');
    assert.equal(back?.state, 'GROOVE');
    assert.ok(back.atMs < 1000, `took ${back.atMs} ms`);
  });

  test(`Beat Lock predictions do not delay a vocal breakdown (${hop} ms frames)`, () => {
    const { states } = play(analyzer(), hop, [
      PEAK, { name: 'vocal', ms: 6000, predictedBpm: 120, energy: 0.5, bass: 0.06, mid: 0.5, punch: 0.1 }
    ]);
    const bd = states.find(s => s.section === 'vocal');
    assert.equal(bd?.state, 'BREAKDOWN');
    assert.ok(bd.atMs < 1300, `took ${bd.atMs} ms`);
  });

  test(`a fade-out with the beat still playing reaches OUTRO (${hop} ms frames)`, () => {
    const { states } = play(analyzer(), hop, [
      GROOVE, { name: 'fade', ms: 14000, bpm: 120, energy: 0.40, energyEnd: 0.03, bass: 0.42, bassEnd: 0.02 }
    ]);
    assert.equal(states.at(-1).state, 'OUTRO');
  });
}

// Drives the analyzer (and Auto Mix) with a steady level and a changing beat
function beats(sections, hop = 10.67) {
  const d = analyzer(), mixer = new MM.BeatMixer(), frames = [];
  let t = 1000, next = t, n = 0;
  for (const s of sections) {
    const t0 = t;
    while (t < t0 + s.ms) {
      const bpm = s.bpmEnd ? s.bpm + (s.bpmEnd - s.bpm) * (t - t0) / s.ms : s.bpm;
      const hit = !!bpm && t >= next;
      if (hit) { n++; next = t + 60000 / bpm; }
      const snareOnly = hit && s.rock && n % 2 === 0;
      const { analysis: a } = d.step({
        energy: 0.5, bass: 0.6, mid: 0.4, high: 0.3, beat: hit && !snareOnly, snare: hit && n % 2 === 0,
        beatStrength: hit ? 0.9 : 0, punch: 0.5, flux: 0.2, audioActive: true, timestamp: t
      });
      mixer.update(a, hit && !snareOnly, t);
      frames.push({ section: s.name, atMs: t - t0, hit, calm: a.calm, noStrobe: a.noStrobe, mode: mixer.mode, hue: mixer.hue });
      t += hop;
    }
  }
  return frames;
}
const FAST = { name: 'fast', ms: 20000, bpm: 124 };

test('strobe stops at once and slow mode starts within 2.5 s when the beat slows', () => {
  const f = beats([FAST, { name: 'slow', ms: 12000, bpm: 70 }, { ...FAST, name: 'back' }]);
  const slow = f.filter(x => x.section === 'slow');
  // The first hit still arrives on the old beat; every later one is late
  assert.ok(slow.filter(x => x.hit).slice(1).every(x => x.noStrobe));
  assert.ok(slow.find(x => x.calm).atMs < 2500);
  assert.ok(f.find(x => x.section === 'back' && !x.calm).atMs < 2500);
});

test('a gradual slowdown is detected', () => {
  const f = beats([FAST, { name: 'ritard', ms: 12000, bpm: 124, bpmEnd: 80 }]);
  assert.ok(f.find(x => x.section === 'ritard' && x.calm).atMs < 9000);
});

test('steady and kick/snare beats are never treated as slow', () => {
  for (const s of [{ ...FAST, ms: 40000 }, { ...FAST, bpm: 120, rock: true }]) {
    assert.ok(beats([s]).filter(x => x.atMs > 2500).every(x => !x.calm && !x.noStrobe));
  }
});

test('Auto Mix uses all 7 modes and every hue, and only slow modes when calm', () => {
  const f = beats([{ ...FAST, ms: 90000 }, { name: 'slow', ms: 20000, bpm: 65 }]);
  assert.equal(new Set(f.map(x => x.mode)).size, 7);
  assert.equal(new Set(f.map(x => Math.floor(x.hue / 30))).size, 12);
  assert.ok(f.filter(x => x.calm).every(x => MM.MIX_POOLS.calm.includes(x.mode)));
});

test('Auto Mix: a fast roll holds one color and one mode until it ends', () => {
  const m = new MM.BeatMixer(), a = { calm: false, state: 'GROOVE' };
  const colors = new Set(), modes = new Set();
  for (let i = 0; i < 20; i++) m.update(a, true, 1000 + i * 484, false);
  for (let i = 0; i < 60; i++) { m.update(a, i % 2 === 0, 11000 + i * 60, true); colors.add(m.color().join()); modes.add(m.mode); }
  assert.deepEqual([colors.size, [...modes]], [1, [2]]);
  for (let i = 0; i < 60; i++) { m.update(a, true, 15000 + i * 484, false); colors.add(m.color().join()); modes.add(m.mode); }
  assert.ok(colors.size > 3 && modes.size > 3);
});

// Level in dB: a beat every 500 ms that decays by `dip` dB before the next one
function drops(sections, dip = 9) {
  const d = new MM.DropDetector(), on = [];
  let t = 1000, was = false;
  for (const s of sections) {
    const t0 = t;
    for (; t < t0 + s.ms; t += 11) {
      const db = s.db + (s.dbEnd != null ? (s.dbEnd - s.db) * (t - t0) / s.ms : 0) - dip * ((t % 500) / 500);
      const now = d.update(t, db, 500);
      if (now !== was) { on.push({ section: s.name, atMs: t - t0, on: now }); was = now; }
    }
  }
  return on;
}

test('an 80% sound drop blacks out until the music returns', () => {
  const ev = drops([{ name: 'loud', ms: 8000, db: -12 }, { name: 'drop', ms: 3000, db: -32 }, { name: 'back', ms: 4000, db: -12 }]);
  assert.deepEqual(ev.map(e => [e.section, e.on]), [['drop', true], ['back', false]]);
  assert.ok(ev[0].atMs < 300, `dark after ${ev[0].atMs} ms`);
  assert.ok(ev[1].atMs < 50, `light after ${ev[1].atMs} ms`);
});

test('beats with deep gaps, half volume and fade-outs do not black out', () => {
  assert.deepEqual(drops([{ name: 'sparse', ms: 20000, db: -12 }], 30), []);
  assert.deepEqual(drops([{ name: 'loud', ms: 8000, db: -12 }, { name: 'half', ms: 6000, db: -18 }]), []);
  assert.deepEqual(drops([{ name: 'loud', ms: 8000, db: -12 }, { name: 'fade', ms: 10000, db: -12, dbEnd: -42 }]), []);
});

test('a long quiet part gets slow effects again, silence stays dark', () => {
  const quiet = drops([{ name: 'loud', ms: 8000, db: -12 }, { name: 'quiet', ms: 9000, db: -34 }]);
  assert.deepEqual(quiet.map(e => e.on), [true, false]);
  const silent = drops([{ name: 'loud', ms: 8000, db: -12 }, { name: 'silent', ms: 9000, db: -120 }], 0);
  assert.deepEqual(silent.map(e => e.on), [true]);
});

test('page, scripts and firmware carry the same version', () => {
  const fs = require('node:fs');
  const ver = fs.readFileSync(path.join(__dirname, '..', 'VERSION'), 'utf8').trim(), html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  assert.ok(html.includes(`PAGE_VER='${ver}'`));
  const tags = [...html.matchAll(/<script src="[^"?]+(\?v=[^"]*)?"/g)].map(m => m[1]);
  assert.deepEqual(new Set(tags), new Set([`?v=${ver}`]));
});
