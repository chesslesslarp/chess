// Bot motoru: Stockfish (WASM, ayrı süreç) kullanır; yüklenemezse basit bir yedek motora düşer.
// Hamle işi : {id, st, ms, hist, moves, level}  ->  {id, r:[from,to,terfi]|null}
//             level 0/yok = tam güç (gizli bot), 1-10 = bota karşı oyun seviyeleri
const { parentPort } = require('worker_threads');
const C = require('./chess.js');

const KIND = process.env.BOT_ENGINE || 'lite-single'; // en güçlüsü için: single (büyük ağ, ~100 MB bellek)
const HASH = +process.env.BOT_HASH || 64;              // MB

// Seviye ayarları. uci: Stockfish'in UCI_Elo sınırı (en düşüğü 1320); daha zayıf seviyeler
// derinlik sınırı + rastgele hamle ile elde edilir. ms: bir hamle için en çok düşünme süresi.
const LV = {
  1: { skill: 0, depth: 1, ms: 150, rnd: 0.5 },
  2: { skill: 0, depth: 1, ms: 200, rnd: 0.28 },
  3: { skill: 3, depth: 2, ms: 250, rnd: 0.12 },
  4: { uci: 1320, ms: 300 },
  5: { uci: 1600, ms: 450 },
  6: { uci: 1900, ms: 650 },
  7: { uci: 2200, ms: 900 },
  8: { uci: 2500, ms: 1300 },
  9: { uci: 2800, ms: 1900 },
};

// ---------- Stockfish ----------
let eng = null, ready = null, waiter = null, curLv = -1, chain = Promise.resolve();
const idx = s => 'abcdefgh'.indexOf(s[0]) + (8 - +s[1]) * 8;

function cmd(c) { eng.stdin.write(c + '\n'); }
function until(re, ms) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => { waiter = null; rej(new Error('zaman aşımı: ' + re)); }, ms);
    waiter = { re, res: m => { clearTimeout(t); waiter = null; res(m); }, rej: e => { clearTimeout(t); waiter = null; rej(e); } };
  });
}
function kill() { try { eng && eng.kill(); } catch {} eng = null; ready = null; curLv = -1; }
function boot() {
  return (async () => {
    const path = require('stockfish').findEngine(KIND);
    const child = eng = require('child_process').spawn(process.execPath, [path], { stdio: ['pipe', 'pipe', 'ignore'] });
    require('readline').createInterface({ input: child.stdout }).on('line', l => { if (waiter) { const m = waiter.re.exec(l); if (m) waiter.res(m); } });
    child.on('exit', () => { if (eng === child) { eng = null; ready = null; curLv = -1; } if (waiter) waiter.rej(new Error('motor kapandı')); });
    child.on('error', e => { if (waiter) waiter.rej(e); });
    cmd('uci'); await until(/^uciok/, 30000);
    cmd('setoption name Hash value ' + HASH);
    cmd('setoption name Threads value 1');
    cmd('isready'); await until(/^readyok/, 30000);
  })();
}
async function setLevel(lv) { // motorun güç ayarını değiştir (yalnızca seviye değişince)
  if (curLv === lv) return;
  const L = LV[lv];
  cmd('setoption name UCI_LimitStrength value ' + (L && L.uci ? 'true' : 'false'));
  if (L && L.uci) cmd('setoption name UCI_Elo value ' + L.uci);
  cmd('setoption name Skill Level value ' + (L && L.skill != null ? L.skill : 20));
  cmd('isready'); await until(/^readyok/, 30000);
  curLv = lv;
}
function fen(st) {
  const sq = i => 'abcdefgh'[i & 7] + (8 - (i >> 3));
  let f = '';
  for (let r = 0; r < 8; r++) {
    let e = 0;
    for (let c = 0; c < 8; c++) { const p = st.b[r * 8 + c]; if (p === '.') e++; else { if (e) f += e; e = 0; f += p; } }
    f += (e || '') + (r < 7 ? '/' : '');
  }
  return f + ' ' + st.t + ' ' + (st.c || '-') + ' ' + (st.e >= 0 ? sq(st.e) : '-') + ' ' + (st.hm || 0) + ' ' + (1 + ((st.pl || 0) >> 1));
}
function movetime(st, ms) {
  if (!st.tc) return ms;
  const left = st.ts != null ? st.tm[st.t] - (Date.now() - st.ts) : st.tm[st.t];
  return Math.max(60, Math.min(ms, left / (left < 5000 ? 30 : 22)));
}
async function stockfish(j) {
  if (!ready) ready = boot();
  await ready;
  const st = j.st, lv = j.level | 0, L = LV[lv];
  await setLevel(lv);
  cmd(Array.isArray(j.moves) ? 'position startpos' + (j.moves.length ? ' moves ' + j.moves.join(' ') : '') : 'position fen ' + fen(st));
  const mt = Math.round(movetime(st, L ? Math.min(L.ms, j.ms) : j.ms));
  cmd(L && L.depth ? 'go depth ' + L.depth : 'go movetime ' + mt);
  const m = await until(/^bestmove (\S+)/, j.ms + 15000);
  const u = m[1];
  if (!u || u === '(none)') return null;
  return [idx(u.slice(0, 2)), idx(u.slice(2, 4)), u[4]];
}

// ---------- Yedek motor (Stockfish açılmazsa) ----------
const V = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const material = b => { let s = 0; for (let i = 0; i < 64; i++) { const p = b[i]; if (p !== '.') s += (C.col(p) === 'w' ? 1 : -1) * V[p.toLowerCase()]; } return s; };
const movesOf = st => { const o = []; for (let i = 0; i < 64; i++) if (C.col(st.b[i]) === st.t) for (const t of C.legal(st, i)) o.push([i, t]); return o; };
function nega(st, d, a, b) {
  const ms = movesOf(st);
  if (!ms.length) return C.inChk(st) ? -99000 - d : 0;
  if (!d) return (st.t === 'w' ? 1 : -1) * material(st.b);
  ms.sort((x, y) => (V[(st.b[y[1]] || '.').toLowerCase()] || 0) - (V[(st.b[x[1]] || '.').toLowerCase()] || 0));
  for (const [f, t] of ms) { const s = -nega(C.mv(st, f, t), d - 1, -b, -a); if (s >= b) return s; if (s > a) a = s; }
  return a;
}
function fallback(st) {
  let best = null, bs = -Infinity;
  for (const [f, t] of movesOf(st)) { const s = -nega(C.mv(st, f, t), 2, -Infinity, Infinity) + Math.random(); if (s > bs) { bs = s; best = [f, t, 'q']; } }
  return best;
}
function randomMove(st) { const m = movesOf(st); if (!m.length) return null; const x = m[Math.floor(Math.random() * m.length)]; return [x[0], x[1], 'q']; }

// ---------- Ana döngü ----------
async function solve(j) {
  const L = LV[j.level | 0];
  if (L && L.rnd && Math.random() < L.rnd) { const r = randomMove(j.st); if (r) return r; } // en düşük seviyeler bilerek hata yapar
  let r = null;
  try { r = await stockfish(j); }
  catch (e) {
    console.error('Stockfish hatası, yedek motor kullanılıyor:', e.message);
    kill();
  }
  if (!r || !C.legal(j.st, r[0]).includes(r[1])) r = fallback(j.st); // geçersiz ya da yoksa yedek
  return r;
}
parentPort.on('message', j => {
  chain = chain
    .then(() => solve(j))
    .then(r => parentPort.postMessage({ id: j.id, r }), e => { console.error('bot', e); parentPort.postMessage({ id: j.id, r: null }); });
});
