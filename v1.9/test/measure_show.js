// Runs whole songs through engine + show and reports what the light would do.
const core = require('../web/beat_engine.js')(), { LightShow, KIND } = require('../web/light_show.js'), { render, SONGS } = require('./synth.js');
function run(song, mode = 7) {
  const S = render(song), E = new core.BeatEngine(S.sr), L = new LightShow(), cues = new Map(), all = [], looks = [];
  L.mode = mode;
  for (let i = 0; i + 128 <= S.x.length; i += 128) {
    const at = (i + 128) / S.sr;
    for (const m of E.push(S.x.subarray(i, i + 128), i / S.sr)) for (const c of L.feed(m)) {
      c.at = at;
      if (c.kind === KIND.CLEAR) { for (const o of all) if (o.t > at && !o.gone) o.gone = true; continue; }
      if (c.kind === KIND.CANCEL) { const o = cues.get(c.id); if (o && o.t > at) o.gone = true; continue; }
      const o = cues.get(c.id);
      if (o && o.t > at && [0, 1, 4, 7].includes(c.kind) && at - o.at < 1) Object.assign(o, c, { at: o.at }); else { cues.set(c.id, c); all.push(c); }
    }
    if (L.look !== looks[looks.length - 1]?.look) looks.push({ t: at, look: L.look });
  }
  return { S, L, cues: all.filter(c => !c.gone), looks };
}
module.exports = { run, KIND };
if (require.main === module) for (const name of process.argv.slice(2)) {
  const { S, L, cues, looks } = run(SONGS[name]), hits = cues.filter(c => c.kind < 2 && c.t > 8), P = 60 / SONGS[name].bpm;
  const near = (l, t) => l.reduce((b, v) => Math.abs(v - t) < Math.abs(b) ? t - v : b, 9);
  const drum = S.hits.filter(h => h.k < 2).map(h => h.t), errs = hits.map(c => near(drum, c.t));
  const ahead = hits.filter(c => c.t - c.at > 0.2).length / hits.length, ghosts = errs.filter(e => Math.abs(e) > 0.04).length / hits.length;
  const ok = errs.filter(e => Math.abs(e) <= 0.04).map(Math.abs).sort((a, b) => a - b);
  // Same place in the bar -> same color?
  const seq = {}; let same = 0, tot = 0;
  for (const c of hits) { let d = S.downs.filter(x => x <= c.t + 0.03).pop(); const q = Math.round((c.t - d) / P * 4), key = q + ':' + c.kind; if (seq[key] !== undefined) { tot++; if (seq[key] === c.rgb.join()) same++; } seq[key] = c.rgb.join(); }
  console.log(name.padEnd(9), `hits ${hits.length}  sent >200ms ahead ${(ahead * 100).toFixed(0)}%  light vs drum: median ${(ok[ok.length >> 1] * 1000).toFixed(1)}ms, 95% within ${(ok[Math.floor(ok.length * 0.95)] * 1000).toFixed(0)}ms  no drum there ${(ghosts * 100).toFixed(0)}%  same beat same color ${(same / tot * 100).toFixed(0)}%  looks ${looks.map(l => l.look + '@' + l.t.toFixed(0) + 's').join(' ')}  strobe ${cues.filter(c => c.kind === 4).map(c => c.t.toFixed(2)).join()} dark ${cues.filter(c => c.kind === 6).length}`);
}
