// Tests for beat picking and fast rolls. Run: node --test test/beat_hits.test.js
const test = require('node:test');
const assert = require('node:assert');
const { BeatGate, RollDetector } = require('../web/beat_hits.js');

test('real beats count, quiet hi-hats between them do not', () => {
  const g = new BeatGate(), hits = [];
  for (let f = 0; f < 900; f++) {
    const t = f * 11, slot = Math.floor(t / 250), start = t % 250 < 11, on = t % 250 < 60;
    const db = !on ? [-55, -50] : slot % 2 ? [-39, -37] : [-11, -30];
    if (g.step(1000 + t, start, [...db, -40, -40])) hits.push(slot);
  }
  assert.equal(hits.length, 20);
  assert.ok(hits.every(s => s % 2 === 0));
  assert.ok(Math.abs(g.gapMs - 500) < 15);
});

// A 124 BPM kick with fast hits of the given level on top; returns when the detector was on
function roll({ stepMs, level, from = 6000, to = 10000, total = 14000 }) {
  const r = new RollDetector(), on = [];
  for (let t = 0; t < total; t += 11) {
    const kick = -11 - 40 * ((t % 484) / 484);
    const fast = t >= from && t < to ? level - 22 * ((t % stepMs) / stepMs) : -60;
    if (r.update(1000 + t, [kick, Math.max(fast, kick - 19), -50, Math.max(fast - 3, kick - 7)])) on.push(t);
  }
  return on;
}

test('a loud fast roll is detected quickly and ends with it', () => {
  for (const stepMs of [121, 66]) {
    const on = roll({ stepMs, level: -19 });
    assert.ok(on[0] >= 6000 && on[0] < 6800, `${stepMs} ms roll started at ${on[0]}`);
    assert.ok(on.at(-1) < 10600, `ended at ${on.at(-1)}`);
    assert.ok(on.length * 11 > 2800);
  }
});

test('quiet hi-hats, normal beats and endless fast textures are not rolls', () => {
  assert.deepEqual(roll({ stepMs: 121, level: -31, from: 0, to: 14000 }), []);
  assert.deepEqual(roll({ stepMs: 242, level: -19, from: 0, to: 14000 }), []);
  assert.ok(roll({ stepMs: 121, level: -19, from: 0, to: 30000, total: 30000 }).at(-1) < 11000);
});
