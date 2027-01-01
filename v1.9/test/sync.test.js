// node --test test/          Plays made-up songs, whose every drum hit is known, to the engine and the show.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), path = require('path');
const core = require('../web/beat_engine.js')(), { SONGS, render } = require('./synth.js'), { run, KIND } = require('./measure_show.js');
const near = (l, t) => l.reduce((b, v) => Math.abs(v - t) < Math.abs(b) ? t - v : b, 9);
const share = (a, f) => a.filter(f).length / a.length;

for (const name of Object.keys(SONGS)) test('on the beat: ' + name, () => {
  const { S, cues, looks } = run(SONGS[name]), end = S.total - 2.5;
  const drums = S.hits.filter(h => h.k < 2).map(h => h.t), hits = cues.filter(c => c.kind < 2 && c.t > 10 && c.t < end);
  assert.ok(share(hits, c => Math.abs(near(drums, c.t)) < 0.03) > 0.9, 'flashes without a drum');
  assert.ok(share(hits, c => c.t - c.at > 0.2) > 0.75, 'most flashes are sent early enough for bad Wi-Fi');
  if (name !== 'drop') assert.ok(looks.length <= 2, 'the look changed although the groove stayed the same');
  // The same place in the bar always has the same color
  if (['house', 'pop', 'rock', 'quietsrc'].includes(name)) {
    const seen = {};
    for (const c of hits) { const d = S.downs.filter(x => x <= c.t + 0.03).pop(), q = Math.floor((c.t - d) / 60 * SONGS[name].bpm + 0.2); assert.equal(seen[q] ??= c.rgb.join(), c.rgb.join(), `beat ${q + 1} changed color at ${c.t.toFixed(1)}s`); }
  }
  if (name === 'drop') {
    const drop = S.downs[20], st = cues.filter(c => c.kind === KIND.STROBE);
    assert.equal(st.length, 1); assert.ok(Math.abs(st[0].t - drop) < 0.03, 'strobe exactly on the drop');
  }
});

for (const name of Object.keys(SONGS)) test('tempo, beat and the 1: ' + name, () => {
  const S = render(SONGS[name]), E = new core.BeatEngine(S.sr), beats = [];
  for (let i = 0; i + 128 <= S.x.length; i += 128) for (const m of E.push(S.x.subarray(i, i + 128), i / S.sr)) if (m.e === 'beat' && m.t > 10 && m.t < S.total - 1) beats.push(m);
  assert.ok(Math.abs(60 / beats[beats.length - 1].P / SONGS[name].bpm - 1) < 0.015);
  assert.ok(beats.every(m => Math.abs(near(S.beats, m.t)) < 0.03), 'every beat is within 30 ms');
  const ones = beats.filter(m => m.pos === 0);
  assert.ok(share(ones, m => Math.abs(near(S.downs, m.t)) < 0.05) > 0.95, 'the 1 is the 1');
});

test('silence and noise do not flash', () => {
  for (const amp of [0, 0.0005]) {
    const E = new core.BeatEngine(48000); let hits = 0;
    for (let i = 0; i < 48000 * 8; i += 128) hits += E.push(Float32Array.from({ length: 128 }, () => amp * (Math.random() * 2 - 1)), i / 48000).filter(m => m.e === 'on' && m.k < 2).length;
    assert.ok(hits < 8, hits + ' hits');
  }
});

test('page, script and firmware versions match', () => {
  const root = path.join(__dirname, '..'), v = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(), h = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
  assert.ok(h.includes(`const PAGE_VER='${v}'`) && h.includes(`id="fwv">v${v}<`));
  for (const m of h.matchAll(/\?v=([\d.]+)/g)) assert.equal(m[1], v);
});
