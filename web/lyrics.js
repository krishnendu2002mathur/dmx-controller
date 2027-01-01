// Lyrics & Voice: timed lyrics -> a light plan, and a soft show that follows the singing.
// Pure logic, no page access: index.html feeds it, tests run it in Node.
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Lyrics = factory();
})(typeof self !== 'undefined' ? self : this, function() {
  'use strict';

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  // Words compare without case or punctuation; \p{M} keeps the Hindi vowel signs
  const norm = (s) => String(s || '').toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

  /* ---------- Finding the song ---------- */
  const JUNK = /\b(official|lyrical|lyrics?|video|audio|music video|full song|full video|hd|hq|4k|1080p|720p|\d{2,3} ?kbps|mp3|with lyrics|visuali[sz]er|remaster(ed)?|original motion picture soundtrack)\b/gi;
  function cleanName(name) {
    return String(name || '')
      .replace(/\.(mp3|m4a|wav|ogg|flac|aac|opus|webm|mp4)$/i, '')
      .replace(/_/g, ' ')
      .replace(/[([{][^)\]}]*[)\]}]/g, ' ')
      .replace(/\b(www\.)?[\w-]+\.(com|in|net|org|info|co|io|se|me)\b/gi, ' ')
      .replace(/\b(feat|ft)\b\.?.*$/i, ' ')
      .replace(JUNK, ' ')
      .replace(/^\s*\d{1,3}\s*[-.)]\s*/, '')
      .replace(/\s*[|~•]\s*/g, ' - ')
      .replace(/(\s+-)+(?=\s|$)/g, ' -')
      .replace(/\s+/g, ' ')
      .replace(/^[\s-]+|[\s-]+$/g, '');
  }
  // Searches to try, best first
  function queries(fileName, tag) {
    const out = [], add = (q) => { q = String(q || '').replace(/\s+-\s+/g, ' ').trim(); if (q.length > 1 && !out.includes(q)) out.push(q); };
    const title = cleanName(tag && tag.title), artist = String((tag && tag.artist) || '').split(/[,;/&]|\bfeat\b|\bft\b/i)[0].trim();
    if (title) { add(title + ' ' + cleanName(artist)); add(title); }
    const file = cleanName(fileName);
    add(file);
    file.split(' - ').forEach(add);
    return out.slice(0, 4);
  }
  // Title and artist from an ID3v2 tag at the start of an MP3
  function readId3(buffer) {
    const b = new Uint8Array(buffer), out = { title: '', artist: '' };
    if (b.length < 20 || b[0] !== 73 || b[1] !== 68 || b[2] !== 51) return out;
    const v = b[3], syncsafe = (i) => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
    const end = Math.min(b.length, 10 + syncsafe(6)), short = v === 2, head = short ? 6 : 10;
    let p = 10;
    if (v >= 3 && b[5] & 0x40) p += v === 4 ? syncsafe(10) : 4 + ((b[10] << 24) | (b[11] << 16) | (b[12] << 8) | b[13]);
    while (p >= 10 && p + head < end && b[p]) {
      const id = String.fromCharCode(...b.subarray(p, p + (short ? 3 : 4)));
      const size = short ? (b[p + 3] << 16) | (b[p + 4] << 8) | b[p + 5]
        : v === 4 ? syncsafe(p + 4) : ((b[p + 4] << 24) | (b[p + 5] << 16) | (b[p + 6] << 8) | b[p + 7]) >>> 0;
      p += head;
      if (!size || p + size > end) break;
      const key = id === 'TIT2' || id === 'TT2' ? 'title' : id === 'TPE1' || id === 'TP1' ? 'artist' : '';
      if (key) {
        const enc = ['windows-1252', 'utf-16', 'utf-16be', 'utf-8'][b[p]] || 'utf-8';
        let d = b.subarray(p + 1, p + size), e = enc;
        if (enc === 'utf-16' && d[0] === 0xfe && d[1] === 0xff) e = 'utf-16be'; // the byte order mark says so
        out[key] = new TextDecoder(e).decode(d).replace(/^\ufeff/, '').split('\0')[0].trim();
      }
      p += size;
    }
    return out;
  }
  // Best results first. `sure` = the length fits the file, so the times can be trusted
  function rank(results, query, dur) {
    const want = new Set(norm(query).split(' ').filter(Boolean));
    if (!Array.isArray(results)) return [];
    return results.filter((r) => r && typeof r.syncedLyrics === 'string' && r.syncedLyrics).map((r) => {
      const have = new Set(norm(r.trackName + ' ' + r.artistName).split(' ')), title = norm(cleanName(r.trackName) || r.trackName).split(' ').filter(Boolean);
      let hit = 0; want.forEach((w) => { if (have.has(w)) hit++; });
      const sim = want.size ? hit / want.size : 0;
      const inTitle = title.length ? title.filter((w) => want.has(w)).length / title.length : 0;
      const off = dur > 0 && r.duration > 0 ? Math.abs(r.duration - dur) : null;
      const match = sim * 0.6 + inTitle * 0.4;
      return {
        title: String(r.trackName || ''), artist: String(r.artistName || ''), duration: +r.duration || 0, lrc: r.syncedLyrics,
        match, inTitle, off, sure: off !== null && off <= 4 && match >= 0.45, score: match - (off === null ? 0 : Math.min(off, 40) / 40)
      };
      // The title must fit, not only the artist
    }).filter((r) => r.inTitle >= 0.5 && r.match >= 0.3 && parseLrc(r.lrc).length > 2).sort((a, b) => b.score - a.score);
  }

  /* ---------- Timed lines ---------- */
  function parseLrc(text) {
    const out = [];
    let offset = 0;
    for (const raw of String(text || '').slice(0, 200000).split(/\r?\n/)) {
      const o = raw.match(/^\s*\[offset:\s*([+-]?\d+)\s*\]/i);
      if (o) { offset = +o[1] / 1000; continue; }
      const times = [];
      let rest = raw.trim(), m;
      while ((m = rest.match(/^\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]\s*/))) {
        times.push(+m[1] * 60 + parseFloat(m[2].replace(':', '.')));
        rest = rest.slice(m[0].length);
      }
      const line = rest.replace(/<\d+:\d+(\.\d+)?>/g, '').replace(/\s+/g, ' ').trim();
      const silent = !norm(line); // empty or only a note sign: the singing stops here
      for (const t of times) out.push({ t: Math.max(0, t - offset), text: silent ? '' : line });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  /* ---------- Colors ---------- */
  // Around the color wheel, so neighbors in this list look similar
  const C = {
    red: [255, 0, 0], ember: [255, 55, 0], orange: [255, 105, 0], gold: [255, 175, 0], lime: [130, 255, 0], green: [0, 255, 40],
    teal: [0, 255, 140], cyan: [0, 215, 255], blue: [0, 70, 255], indigo: [60, 0, 255], violet: [150, 0, 255], magenta: [255, 0, 210], pink: [255, 0, 100]
  };
  const NAMES = Object.keys(C);
  const wheel = (a, b) => { const d = Math.abs(NAMES.indexOf(a) - NAMES.indexOf(b)); return Math.min(d, NAMES.length - d); };
  const MOODS = {
    love: ['red', 'pink', 'magenta'], sad: ['blue', 'cyan', 'indigo'], fire: ['orange', 'red', 'gold'], joy: ['gold', 'lime', 'orange'],
    night: ['indigo', 'violet', 'blue'], sun: ['gold', 'orange', 'ember'], water: ['teal', 'cyan', 'green']
  };
  const w = (s) => s.split(' ');
  const WORDS = {
    love: w('love lover loved heart kiss darling baby romance forever pyar pyaar pyaara pyaari ishq ishk ishqa mohabbat muhabbat mohobbat dil dilon sanam jaan jaana jaaneman jaaniya sajna sajan sajni saajan aashiq aashiqui ashiqui mehboob mehbooba chahat chaahat chaha chahu humsafar deewana deewani diwana yaara mahi maahi dilbar piya प्यार इश्क इश्क़ मोहब्बत मुहब्बत दिल सनम जान जाना साजन सजना सजनी आशिक आशिकी आशिक़ी महबूब चाहत हमसफर हमसफ़र दीवाना दीवानी माही पिया दिलबर'),
    sad: w('sad cry tear tears lonely alone goodbye pain hurt broken lost sorrow miss die died regret judai judaai juda tanha tanhai tanhaai aansu aansoo ansu rona roye roya ro gham dard bewafa udaas udaasi alvida tadap tadpe toota tuta tute bichhad bichde adhura adhoora adhuri kho khona maut जुदाई जुदा तन्हा तन्हाई आँसू आंसू रोना रोये रोए ग़म गम दर्द बेवफा बेवफ़ा उदास उदासी अलविदा तड़प टूटा टूटे बिछड़ अधूरा अधूरी'),
    fire: w('fire burn burned flame hot blaze aag angaar angaare angare sholay shola shole jalta jalte jalna jala garmi आग अंगारे अंगार शोला शोले जलता जलते जलना गर्मी'),
    joy: w('happy dance party smile laugh celebrate fun joy khushi khushiyan khushiyaan masti nach naach nacho naacho nachle jashn hasna hansi muskura muskurana muskurahat jhoom jhoome rangeela holi खुशी ख़ुशी खुशियाँ खुशियां मस्ती नाच नाचो जश्न हँसी हंसी मुस्कुरा मुस्कान झूम'),
    night: w('night midnight moon star stars dream dark darkness raat raatein raaten raaton chand chaand chanda sitara sitare taara taare tare andhera andhere khwab khwaab khwabon sapna sapne sapnon रात रातें रातों चाँद चांद चंदा सितारा सितारे तारा तारे अंधेरा अँधेरा ख्वाब ख़्वाब सपना सपने'),
    sun: w('sun sunshine sunrise morning light gold golden shine bright day suraj sooraj roshni ujala savera subah dhoop kesariya kesaria sona सूरज रोशनी उजाला सवेरा सुबह धूप केसरिया सोना'),
    water: w('rain river ocean sea water wave waves wind sky garden flower barish baarish baarishein sawan saawan badal baadal paani samandar samundar dariya nadiya leher lehar hawa hawaa hawaayein asmaan aasman aasmaan phool बारिश सावन बादल पानी समंदर समुंदर दरिया लहर हवा आसमान फूल')
  };
  const MOOD_OF = new Map();
  for (const m in WORDS) for (const x of WORDS[m]) if (!MOOD_OF.has(norm(x))) MOOD_OF.set(norm(x), m);
  function moodOf(text) {
    const n = {};
    for (const word of norm(text).split(' ')) {
      const m = MOOD_OF.get(word) || MOOD_OF.get(word.replace(/(ing|es|s)$/, ''));
      if (m) n[m] = (n[m] || 0) + 1;
    }
    return Object.keys(n).sort((a, b) => n[b] - n[a])[0] || '';
  }

  /* ---------- The plan: color, end and chorus mark for every line ---------- */
  function plan(lines, dur) {
    const count = {}, colorOf = {}, used = {};
    const sung = [];
    lines.forEach((l, i) => {
      if (!l.text) return;
      const next = lines[i + 1], words = norm(l.text).split(' ').length;
      const natural = l.t + 2.5 + words * 0.75; // a line without a stop mark is not sung forever
      const until = next ? next.t : dur > l.t ? dur : natural;
      if (until <= l.t) return;
      sung.push({ t: l.t, end: Math.min(until, until - natural > 4 ? natural : until), text: l.text, key: norm(l.text.replace(/\([^)]*\)/g, '')) || norm(l.text) });
    });
    sung.forEach((l) => { count[l.key] = (count[l.key] || 0) + 1; });
    let prev = '', n = 0;
    for (const l of sung) {
      l.mood = moodOf(l.text);
      l.chorus = count[l.key] > 1;
      const pick = (names) => names.filter((c) => c !== prev && (!prev || wheel(c, prev) >= (l.mood ? 1 : 3)))
        .sort((a, b) => (used[a] || 0) - (used[b] || 0))[0] || names.find((c) => c !== prev);
      let color = colorOf[l.key];
      if (!color) color = colorOf[l.key] = pick(l.mood ? MOODS[l.mood] : NAMES);
      else if (color === prev) color = pick(l.mood ? MOODS[l.mood] : NAMES); // the same line twice in a row still changes the light
      l.color = color; l.rgb = C[color]; used[color] = ++n; prev = color;
    }
    return sung;
  }
  // Which line is being sung at `pos` seconds: -1 in instrumental parts
  function lineAt(p, pos) {
    let lo = 0, hi = p.length - 1, i = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (p[m].t <= pos) { i = m; lo = m + 1; } else hi = m - 1; }
    if (i >= 0 && pos < p[i].end + 0.6) return i;
    return -1;
  }

  /* ---------- Does this part have drums? ---------- */
  // Drums give sharp treble hits that repeat in time; strums, piano and voice rarely do both.
  // Works on the last 8 s. null = not sure yet, and it only says false after 5 s of clear answers.
  const BIN = 23.2, BINS = 345;
  class DrumMeter {
    constructor() { this.reset(); }
    reset() { this.on = []; this.peak = []; this.bt = 0; this.cur = -99; this.prev = -99; this.top = 0; this.next = 0; this.low = this.high = 0; this.score = null; this.drums = null; }
    update(t, hatDb, hatOnset, fullDb) {
      if (fullDb < -60) { this.prev = -99; this.bt = 0; return this.drums; }
      if (!this.bt || t - this.bt > 400) { this.bt = t; this.cur = hatDb; this.top = 0; return this.drums; }
      this.cur = Math.max(this.cur, hatDb); this.top = Math.max(this.top, hatOnset);
      if (t - this.bt >= BIN) {
        if (this.prev > -99) { this.on.push(Math.min(12, Math.max(0, this.cur - this.prev))); this.peak.push(this.top); }
        this.prev = this.cur; this.cur = -99; this.top = 0; this.bt += BIN;
        if (this.on.length > BINS) { this.on.shift(); this.peak.shift(); }
        if (this.on.length >= BINS && t >= this.next) { this.next = t + 1000; this.judge(); }
      }
      return this.drums;
    }
    judge() {
      const x = this.on, n = x.length, mean = x.reduce((a, b) => a + b, 0) / n, d = x.map((v) => v - mean), e = d.reduce((a, b) => a + b * b, 0) || 1;
      const ac = (l) => { let c = 0; for (let i = l; i < n; i++) c += d[i] * d[i - l]; return (c * n) / (e * (n - l)); };
      let regular = 0;
      for (let l = 11; l <= 43; l++) regular = Math.max(regular, (ac(l) + ac(2 * l)) / 2); // 0.25 - 1 s apart
      this.score = regular * [...this.peak].sort((a, b) => a - b)[Math.floor((n - 1) * 0.96)];
      this.low = this.score < 3.2 ? this.low + 1 : 0;
      this.high = this.score > 4.2 ? this.high + 1 : 0;
      if (this.high && (this.drums === null || this.high >= 3)) this.drums = true;
      else if (this.low >= 5) this.drums = false;
    }
  }

  /* ---------- The show ---------- */
  // Soft light: a new color per sung line (or per sung phrase without lyrics), brightness follows the voice
  class VoiceShow {
    constructor() { this.reset(); }
    reset() { this.rgb = null; this.br = 0.5; this.v = 0; this.ref = -40; this.t = 0; this.line = -1; this.free = 'blue'; this.freeT = -1e9; this.quietT = 0; this.silentT = 0; this.swell = 0; }
    // voiceDb: level of the voice range; line: planned line or null. Returns {rgb, level 0..1}
    step(t, voiceDb, fullDb, line) {
      const dt = this.t ? Math.min(200, Math.max(0, t - this.t)) : 16; this.t = t;
      const heard = fullDb > -60;
      if (heard) this.ref += voiceDb > this.ref ? (voiceDb - this.ref) * (1 - Math.exp(-dt / 250)) : -dt * 0.0006;
      const v = heard ? clamp01((voiceDb - (this.ref - 20)) / 20) : 0;
      this.v += (v - this.v) * (1 - Math.exp(-dt / (v > this.v ? 90 : 380)));
      if (heard) this.silentT = 0; else if (!this.silentT) this.silentT = t;
      if (this.v < 0.4) this.quietT = this.quietT || t;
      let target, want;
      if (line) {
        if (line !== this.line) { this.swell = 1; this.line = line; }
        target = line.rgb;
        want = line.chorus ? 0.78 + 0.22 * this.v : 0.52 + 0.33 * this.v;
        this.free = line.color; this.freeT = t;
      } else {
        this.line = null;
        // A new phrase after a breath gets the next color; a held color never stays longer than 9 s
        const phrase = this.v > 0.6 && this.quietT && t - this.quietT > 250;
        if (heard && ((phrase && t - this.freeT > 2500) || t - this.freeT > 9000)) {
          this.free = NAMES[(NAMES.indexOf(this.free) + 3) % NAMES.length]; this.freeT = t; this.swell = 0.6;
        }
        target = C[this.free];
        want = 0.45 + 0.55 * this.v;
      }
      if (this.v > 0.6) this.quietT = 0;
      if (this.silentT && t - this.silentT > 1200) want = 0.3;
      this.swell *= Math.exp(-dt / 500);
      want = clamp01(want + 0.18 * this.swell);
      if (!this.rgb) this.rgb = target.slice();
      const k = 1 - Math.exp(-dt / 230); // about 0.7 s to the new color
      this.rgb = this.rgb.map((c, i) => c + (target[i] - c) * k);
      this.br += (want - this.br) * (1 - Math.exp(-dt / 110));
      return { rgb: this.rgb, level: this.br };
    }
  }

  return { cleanName, queries, readId3, rank, parseLrc, plan, lineAt, moodOf, DrumMeter, VoiceShow, COLORS: C, MOODS };
});
