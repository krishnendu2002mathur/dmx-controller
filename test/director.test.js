// Regression tests for the DJ Lighting Director. Run: node --test test/director.test.js
// WEB_DIR can point at another copy of web/ to compare versions.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const WEB = path.resolve(process.env.WEB_DIR || path.join(__dirname, '..', 'web'));
globalThis.OculizerEngine = require(path.join(WEB, 'oculizer_engine.js'));
const DJ = require(path.join(WEB, 'dj_director.js'));

const HOPS = [10.67, 33]; // live audio frames vs. the Test Mode ticker

function director(personality = 'balanced') {
  const d = new DJ.LightingDirector({});
  d.settings.enabled = true;
  d.settings.engineMode = 'classic';
  d.settings.personality = personality;
  return d;
}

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
    const { rates } = play(director(), hop, [GROOVE]);
    const tail = rates.slice(-Math.round(4000 / hop));
    const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
    assert.ok(mean > 1.7 && mean < 2.6, `mean ${mean}`);
  });

  test(`groove comes back right after a short breakdown (${hop} ms frames)`, () => {
    const { states } = play(director(), hop, [
      PEAK, { name: 'break', ms: 3000, energy: 0.25, bass: 0.1, mid: 0.3, punch: 0.1 }, { ...GROOVE, name: 'return' }
    ]);
    assert.ok(states.some(s => s.section === 'break' && s.state === 'BREAKDOWN'));
    const back = states.find(s => s.section === 'return');
    assert.equal(back?.state, 'GROOVE');
    assert.ok(back.atMs < 1000, `took ${back.atMs} ms`);
  });

  test(`Beat Lock predictions do not delay a vocal breakdown (${hop} ms frames)`, () => {
    const { states } = play(director(), hop, [
      PEAK, { name: 'vocal', ms: 6000, predictedBpm: 120, energy: 0.5, bass: 0.06, mid: 0.5, punch: 0.1 }
    ]);
    const bd = states.find(s => s.section === 'vocal');
    assert.equal(bd?.state, 'BREAKDOWN');
    assert.ok(bd.atMs < 1300, `took ${bd.atMs} ms`);
  });

  test(`a fade-out with the beat still playing reaches OUTRO (${hop} ms frames)`, () => {
    const { states } = play(director(), hop, [
      GROOVE, { name: 'fade', ms: 14000, bpm: 120, energy: 0.40, energyEnd: 0.03, bass: 0.42, bassEnd: 0.02 }
    ]);
    assert.equal(states.at(-1).state, 'OUTRO');
  });
}

test('ambient blackouts follow each personality\'s blackoutChance', () => {
  for (const [name, p] of Object.entries(DJ.PERSONALITIES)) {
    const d = director(name);
    let count = 0;
    const orig = d.effects.triggerBlackout.bind(d.effects);
    d.effects.triggerBlackout = (now, dur, fade, reason) => {
      if (reason === 'Ambient pause') count++;
      return orig(now, dur, fade, reason);
    };
    const ms = 40 * 60000;
    play(d, 33, [{ name: 'quiet', ms, energy: 0.08, bass: 0.04, mid: 0.1 }]);
    const rate = count / (ms / 11000);
    assert.ok(Math.abs(rate - p.blackoutChance) < 0.13, `${name}: ${rate.toFixed(2)} vs ${p.blackoutChance}`);
  }
});

// Drives the analyzer (and Auto Mix) with a steady level and a changing beat
function beats(sections, hop = 10.67) {
  const d = director(), mixer = new DJ.BeatMixer(), frames = [];
  let t = 1000, next = t, n = 0;
  for (const s of sections) {
    const t0 = t;
    while (t < t0 + s.ms) {
      const bpm = s.bpmEnd ? s.bpm + (s.bpmEnd - s.bpm) * (t - t0) / s.ms : s.bpm;
      const hit = !!bpm && t >= next;
      if (hit) { n++; next = t + 60000 / bpm; }
      const snareOnly = hit && s.rock && n % 2 === 0;
      const a = d.analyzer.update({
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

test('no strobe burst while the beat is slow, even when forced', () => {
  const d = director('aggressive');
  d.settings.effects.strobe = true;
  d.effects.slowBeat = true;
  assert.equal(d.effects.triggerStrobeBurst(99999, 300, 200, true), false);
});

test('Auto Mix uses all 7 modes and every hue, and only slow modes when calm', () => {
  const f = beats([{ ...FAST, ms: 90000 }, { name: 'slow', ms: 20000, bpm: 65 }]);
  assert.equal(new Set(f.map(x => x.mode)).size, 7);
  assert.equal(new Set(f.map(x => Math.floor(x.hue / 30))).size, 12);
  assert.ok(f.filter(x => x.calm).every(x => DJ.MIX_POOLS.calm.includes(x.mode)));
});
