// Makes songs whose every drum hit is known exactly, to measure the engine against.
function rng(seed) { return () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296; }

// song: { bpm, bars: [{ k:'x...', s:'....x', h:'', bass:[midi], chord:[midi], gain }], swing, drift, noise, vocals }
function render(song, sr = 48000) {
  const rnd = rng(song.seed || 7), hits = [], beats = [], downs = [];
  const start = song.start ?? 0.7;
  let t = start, total = start + 1;
  const barsAt = [];
  song.bars.forEach((b, i) => {
    const bpm = song.bpm * (1 + (song.drift || 0) * Math.sin(i / 5));
    barsAt.push([t, 60 / bpm]); t += (b.beats || 4) * 60 / bpm;
  });
  total = t + 0.5;
  const x = new Float32Array(Math.ceil(total * sr));
  const add = (at, len, fn) => { const s = Math.round(at * sr), n = Math.round(len * sr); for (let i = 0; i < n && s + i < x.length; i++) x[s + i] += fn(i / sr); };
  const kick = (at, g) => { let ph = 0; add(at, 0.22, u => { ph += 2 * Math.PI * (48 + 110 * Math.exp(-u * 45)) / sr; return g * 0.8 * Math.exp(-u * 13) * Math.sin(ph) + g * 0.12 * Math.exp(-u * 500) * (rnd() * 2 - 1); }); };
  const snare = (at, g) => add(at, 0.2, u => g * (0.42 * Math.exp(-u * 20) * (rnd() * 2 - 1) + 0.25 * Math.exp(-u * 25) * Math.sin(2 * Math.PI * 190 * u)));
  let prev = 0;
  const hat = (at, g) => add(at, 0.06, u => { const w = rnd() * 2 - 1, v = w - prev; prev = w; return g * 0.13 * Math.exp(-u * 70) * v; });
  const tone = (at, len, midi, g, kind) => { const f = 440 * 2 ** ((midi - 69) / 12); add(at, len, u => { const env = Math.min(1, u * 60) * Math.min(1, (len - u) * 40); let v = 0; for (let h = 1; h <= (kind === 'bass' ? 4 : 7); h++) v += Math.sin(2 * Math.PI * f * h * (kind === 'vox' ? u + 0.0006 * Math.sin(35 * u) : u)) / h; return g * env * v; }); };
  song.bars.forEach((b, i) => {
    const [t0, P] = barsAt[i], N = (b.beats || 4), g = b.gain ?? 1;
    for (let j = 0; j < N; j++) { beats.push(t0 + j * P); if (!j) downs.push(t0); }
    const put = (pat, kind, fn) => { if (!pat) return; const st = N / pat.length; for (let q = 0; q < pat.length; q++) if (pat[q] !== '.') {
      let at = t0 + q * st * P; if (song.swing && q % 2) at += song.swing * st * P;
      at += (song.human || 0) * (rnd() - 0.5) * 2;
      const v = g * (pat[q] === 'o' ? 0.6 : 1); fn(at, v); hits.push({ k: kind, t: at });
    } };
    put(b.k, 0, kick); put(b.s, 1, snare); put(b.h, 2, hat);
    if (b.bass) b.bass.forEach((m, q) => m && tone(t0 + q * N / b.bass.length * P, N / b.bass.length * P * 0.9, m, 0.16 * g, 'bass'));
    if (b.chord) b.chord.forEach(m => tone(t0, N * P, m, 0.035 * g));
    if (b.vox) b.vox.forEach((m, q) => m && tone(t0 + (q + 0.13) * N / b.vox.length * P, N / b.vox.length * P * 0.8, m, 0.1 * g, 'vox'));
  });
  const nz = song.noise || 0.002;
  let peak = 0;
  for (let i = 0; i < x.length; i++) { x[i] = Math.tanh((x[i] + nz * (rnd() * 2 - 1)) * 1.1) * (song.level || 0.8); peak = Math.max(peak, Math.abs(x[i])); }
  hits.sort((a, b) => a.t - b.t);
  return { x, sr, hits, beats, downs, total };
}
const rep = (n, f) => Array.from({ length: n }, (_, i) => typeof f === 'function' ? f(i) : f);
const CH = [[33, [57, 60, 64]], [29, [53, 57, 60]], [36, [60, 64, 67]], [31, [55, 59, 62]]];
const SONGS = {
  house: { bpm: 126, bars: rep(24, i => ({ k: 'x.x.x.x.'.replace(/x\./g, 'x...'), s: '....x.......x...', h: '..x...x...x...x.', bass: [0, CH[i % 4][0], 0, CH[i % 4][0], 0, CH[i % 4][0], 0, CH[i % 4][0]], chord: CH[i % 4][1] })) },
  pop: { bpm: 104, human: 0.006, bars: rep(24, i => ({ k: 'x.....x.x.......', s: '....x.......x...', h: 'x.x.x.x.x.x.x.x.', bass: [CH[i % 4][0], 0, 0, CH[i % 4][0]], chord: CH[i % 4][1], vox: [69, 72, 0, 71, 67, 0, 69, 0] })) },
  hiphop: { bpm: 88, swing: 0.18, bars: rep(20, i => ({ k: 'x..x...x..x.....', s: '....x.......x...', h: 'xxxxxxxxxxxxxxxx', bass: [CH[i % 4 >> 1][0], 0, 0, 0], chord: CH[i % 4 >> 1][1] })) },
  rock: { bpm: 142, human: 0.009, drift: 0.01, bars: rep(28, i => ({ k: 'x..xx...', s: '..x...x.', h: 'x.x.x.x.', bass: rep(8, CH[i % 4][0]), chord: CH[i % 4][1], vox: [72, 0, 71, 69] })) },
  bolly: { bpm: 96, human: 0.006, bars: rep(24, i => ({ k: 'x..x..x.x..x..x.', s: '....x..x....x..x', h: 'x.xxx.xxx.xxx.xx', bass: [CH[i % 2][0], 0, CH[i % 2][0], 0], chord: CH[i % 2][1], vox: [69, 71, 72, 71, 69, 67, 69, 0] })) },
  drop: { bpm: 128, bars: [...rep(8, i => ({ k: 'x...x...x...x...', s: '....x.......x...', chord: CH[i % 4][1] })), ...rep(8, i => ({ chord: CH[i % 4][1], gain: 0.4, vox: [69, 72, 71, 67] })), ...rep(4, i => ({ s: i < 2 ? 'x...x...x...x...' : 'x.x.x.x.x.x.x.x.', gain: 0.7, chord: CH[i % 4][1] })), ...rep(12, i => ({ k: 'x...x...x...x...', s: '....x.......x...', h: '..x...x...x...x.', bass: rep(8, CH[i % 4][0]), chord: CH[i % 4][1] }))] },
  quietsrc: { bpm: 120, level: 0.03, noise: 0.0005, bars: rep(16, i => ({ k: 'x...x...x...x...', s: '....x.......x...', h: '..x...x...x...x.', chord: CH[i % 4][1] })) },
};
module.exports = { render, SONGS, rep, CH };
