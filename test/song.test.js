// Tests for whole-song planning, repeating beats and lyrics. Run: node --test test/song.test.js
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { SongMap, cue } = require('../web/song_map.js');
const { RepeatMeter } = require('../web/beat_hits.js');
const { BeatMixer } = require('../web/music_mood.js');
const Lyrics = require('../web/lyrics.js');

// [seconds, full dB, bass dB]
const SONG = [[20, -26, -45], [40, -15, -18], [20, -24, -48], [40, -11, -13], [20, -28, -40]];
const at = (pos) => { let t = 0; for (const s of SONG) { if (pos < (t += s[0])) return s; } return SONG.at(-1); };
const wobble = (pos) => 1.5 * Math.sin(pos * 13) - 6 * ((pos % 0.5) / 0.5);
function listen(from, to, gain = 0, map = new SongMap(140)) {
  for (let t = from; t < to; t += 0.0107) { const [, f, b] = at(t); map.hear(t, f + gain + wobble(t) / 3, b + gain + wobble(t)); }
  map.confirm();
  return map;
}
const nearDrop = (plan, s) => plan.drops.some((d) => Math.abs(d - s) <= 0.4);

test('one listen finds the parts and the drops', () => {
  const p = listen(0, 140).plan();
  assert.equal(p.sections.length, 5, JSON.stringify(p));
  assert.ok(nearDrop(p, 20) && nearDrop(p, 80) && p.drops.length === 2, JSON.stringify(p.drops));
  assert.equal(p.sections[2].kind, 'quiet');
  assert.equal(p.sections[3].kind, 'peak');
});

test('two half listens at different volumes make one plan, also after saving', () => {
  const second = listen(60, 140, -8);
  second.absorb(listen(0, 75));
  assert.ok(second.coverage > 0.97);
  const p = SongMap.load(second.save()).plan();
  assert.ok(nearDrop(p, 20) && nearDrop(p, 80) && p.drops.length === 2, JSON.stringify(p));
});

test('an unknown, steady or broken song has no drops', () => {
  assert.deepEqual(new SongMap(140).plan(), { sections: [], drops: [] });
  const flat = new SongMap(60);
  for (let t = 0; t < 60; t += 0.0107) flat.hear(t, -12 + wobble(t) / 3, -15 + wobble(t));
  flat.confirm();
  assert.deepEqual(flat.plan().drops, []);
  assert.equal(SongMap.load('{"d":5,"f":"x"}'), null);
});

test('what was heard right before a seek is thrown away', () => {
  const m = new SongMap(140);
  for (let t = 0; t < 1; t += 0.01) m.hear(t, -10, -10);
  m.forget(); m.confirm();
  assert.equal(m.known, 0);
});

test('an MP3 gives the same plan at once', () => {
  const rate = 4000, n = 140 * rate, full = new Float32Array(n), bass = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const [, f, b] = at(i / rate), x = Math.SQRT2 * Math.sin(i * 0.3);
    full[i] = x * 10 ** (f / 20); bass[i] = x * 10 ** (b / 20);
  }
  const p = SongMap.fromSamples(full, bass, rate).plan();
  assert.ok(nearDrop(p, 20) && nearDrop(p, 80) && p.drops.length === 2, JSON.stringify(p));
});

test('cue: build-up, darkness, then the drop', () => {
  const p = { sections: [{ t: 0, end: 30, kind: 'quiet' }, { t: 30, end: 60, kind: 'peak' }], drops: [30] };
  assert.equal(cue(p, 20).build, 0);
  assert.ok(cue(p, 27).build > 0.4 && !cue(p, 27).dark);
  assert.ok(cue(p, 29.8).dark);
  const hit = cue(p, 30.1);
  assert.ok(!hit.dark && hit.build === 0 && hit.sinceDrop < 0.2 && hit.kind === 'peak');
});

// Band levels for a drum pattern; hits: [step 0..15] per band, 16 steps a bar. seeded, so runs are equal
function drums(ms, pattern, { bpm = 124, jitter = 6, seed = 7 } = {}) {
  let r = seed;
  const rnd = () => (r = (r * 16807) % 2147483647) / 2147483647;
  const meter = new RepeatMeter(), out = [], step = 60000 / bpm / 4, last = [-1e9, -1e9, -1e9];
  let n = -1;
  for (let t = 0; t < ms; t += 10.67) {
    if (Math.floor(t / step) !== n) { n = Math.floor(t / step); for (let b = 0; b < 3; b++) if (pattern(b, n, rnd)) last[b] = t + rnd() * jitter; }
    const db = [0, 1, 2].map((b) => (t >= last[b] ? Math.max(-50, -12 - 6 * b - (t - last[b]) * 0.12) : -50) + rnd() * 2);
    out.push(meter.update(1000 + t, db));
  }
  return out;
}
const HOUSE = (b, n) => (b === 0 ? n % 4 === 0 : b === 1 ? n % 8 === 4 : n % 4 === 2);
const BREAK = (b, n) => [[0, 3, 10], [4, 12], [2, 6, 7, 14]][b].includes(n % 16);

test('repeating beats get trippier the longer they go on, irregular hits do not', () => {
  for (const [p, bpm] of [[HOUSE, 124], [HOUSE, 90], [BREAK, 124], [BREAK, 172]]) {
    const a = drums(20000, p, { bpm }), full = a.findIndex((v) => v === 1) * 10.67;
    assert.ok(full > 5000 && full < 15000, `${bpm} bpm: full after ${full}`);
  }
  for (const seed of [3, 7, 99]) {
    const a = drums(30000, (b, n, rnd) => rnd() < 0.22, { seed });
    assert.ok(Math.max(...a) < 0.35, `random hits reached ${Math.max(...a)}`);
  }
});

test('held notes that waver are not a repeating beat', () => {
  const m = new RepeatMeter();
  let top = 0;
  for (let t = 0; t < 15000; t += 10.67) top = Math.max(top, m.update(1000 + t, [-38, -30, -45].map((v, b) => v + 1.2 * Math.sin(t / 95 + b))));
  assert.equal(top, 0);
});

test('trippiness is gone soon after the pattern stops', () => {
  const step = 60000 / 124 / 4, stop = Math.round(16000 / step);
  const a = drums(26000, (b, n, rnd) => (n < stop ? HOUSE(b, n) : false));
  assert.ok(a[Math.floor(15500 / 10.67)] > 0.9);
  assert.equal(a[Math.floor(19200 / 10.67)], 0);
});

test('Auto Mix: every chorus gets the same look', () => {
  const m = new BeatMixer(), a = { calm: false, state: 'GROOVE' };
  let t = 1000;
  const beats = (n) => { for (let i = 0; i < n; i++) m.update(a, true, t += 484, false); };
  const look = (l) => { m.enter(l); m.update(a, true, t += 484, false); return m.mode + ' ' + m.hue.toFixed(1); };
  beats(20);
  const first = look('chorus'); beats(20);
  const verse = look('groove'); beats(30);
  assert.notEqual(first, verse);
  assert.equal(look('chorus'), first);
});

test('lyrics: the version with the right length is chosen and trusted', () => {
  const lrc = '[00:01.00]one\n[00:05.00]two\n[00:09.00]one\n[00:12.00]four';
  const r = (duration) => ({ trackName: 'Feeling Good', artistName: 'Michael Bublé', duration, syncedLyrics: lrc });
  const [q] = Lyrics.queries('', { title: 'Feeling Good - Remastered', artist: 'Michael Bublé' });
  const best = Lyrics.rank([r(300), r(237), r(180)], q, 236.6)[0];
  assert.equal(best.duration, 237);
  assert.ok(best.sure);
  const plan = Lyrics.plan(Lyrics.parseLrc(lrc), 20);
  assert.deepEqual(plan.map((l) => l.chorus), [true, false, true, false]);
});

test('Spotify helper reads names with odd characters and both number styles', { skip: spawnSync('python3', ['--version']).status !== 0 && 'needs python3' }, () => {
  const code = `import sys,json; sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import local_server as s
print(json.dumps([s.parse("playing\\nspotify:track:1\\nQué \\"x\\"\\nA, B\\nAl\\n233333\\n80,955\\n"), s.parse("stopped\\n"), s.parse("off\\n"), s.parse("")]))`;
  const r = spawnSync('python3', ['-c', code, path.join(__dirname, '..', 'tools')], { encoding: 'utf8' });
  const [song, stopped, off, none] = JSON.parse(r.stdout);
  assert.deepEqual([song.title, song.artist, song.dur, song.pos], ['Qué "x"', 'A, B', 233.333, 80.955]);
  assert.deepEqual([stopped.state, off.state, none.state], ['stopped', 'off', 'error']);
});
