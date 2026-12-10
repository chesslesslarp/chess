// Satranç motoru: alfa-beta + iteratif derinleşme + sessizlik araması. Worker thread içinde çalışır.
const { isMainThread, parentPort } = require('worker_threads');
const C = require('./chess.js');
const V = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const INF = 1e6, MATE = 100000, TIMEOUT = { t: 1 };
let nodes = 0, deadline = 0, TT = new Map();
const cen = i => 6 - (Math.abs((i >> 3) - 3.5) + Math.abs((i & 7) - 3.5));

function evalSt(st) {
  let w = 0, bl = 0, np = 0, wk = 0, bk = 0;
  for (let i = 0; i < 64; i++) {
    const p = st.b[i]; if (p === '.') continue;
    const t = p.toLowerCase(), isW = p === p.toUpperCase(), r = i >> 3, c = i & 7;
    if (t !== 'p' && t !== 'k') np += V[t];
    let v = V[t];
    if (t === 'p') v += (isW ? 7 - r : r) * 8 + (c === 3 || c === 4 ? 6 : 0);
    else if (t === 'n') v += cen(i) * 10;
    else if (t === 'b') v += cen(i) * 5;
    else if (t === 'q') v += cen(i) * 2;
    else if (t === 'k') { if (isW) wk = i; else bk = i; }
    if (isW) w += v; else bl += v;
  }
  const end = np < 2600;
  for (const [k, isW] of [[wk, true], [bk, false]]) {
    const r = k >> 3, c = k & 7;
    const s = end ? cen(k) * 10 : -cen(k) * 10 + ((isW ? r === 7 : r === 0) && (c <= 2 || c >= 6) ? 25 : 0);
    if (isW) w += s; else bl += s;
  }
  let d = w - bl;
  if (end && Math.abs(d) > 250) { // kazanan taraf: rakip şahı kenara sıkıştır, kendi şahını yaklaştır
    const lk = d > 0 ? bk : wk, kd = Math.abs((wk >> 3) - (bk >> 3)) + Math.abs((wk & 7) - (bk & 7));
    d += (d > 0 ? 1 : -1) * ((6 - cen(lk)) * 10 + (14 - kd) * 4);
  }
  return st.t === 'w' ? d : -d;
}

function moves(st, caps) {
  const out = [], me = st.t, opp = me === 'w' ? 'b' : 'w';
  for (let s = 0; s < 64; s++) {
    if (C.col(st.b[s]) !== me) continue;
    const pc = st.b[s].toLowerCase();
    for (const t of C.gen(st, s)) {
      const x = st.b[t], cap = x !== '.' || (pc === 'p' && t === st.e);
      const promo = pc === 'p' && ((t >> 3) === 0 || (t >> 3) === 7);
      if (caps && !cap && !promo) continue;
      const n = C.mv(st, s, t);
      if (C.atk(n.b, C.kingSq(n.b, me), opp)) continue;
      out.push({ s, t, n, o: (cap ? 1000 + 10 * V[x === '.' ? 'p' : x.toLowerCase()] - V[pc] / 10 : 0) + (promo ? 900 : 0) });
    }
  }
  return out;
}

function qs(st, a, b, d) {
  if ((++nodes & 2047) === 0 && Date.now() > deadline) throw TIMEOUT;
  const stand = evalSt(st);
  if (stand >= b) return stand;
  if (stand > a) a = stand;
  if (d > 6) return stand;
  for (const m of moves(st, true).sort((x, y) => y.o - x.o)) {
    const sc = -qs(m.n, -b, -a, d + 1);
    if (sc >= b) return sc;
    if (sc > a) a = sc;
  }
  return a;
}

const key = s => s.b + s.t + s.c + s.e;
function ab(st, d, a, b, ply) {
  if ((++nodes & 2047) === 0 && Date.now() > deadline) throw TIMEOUT;
  const chk = C.inChk(st);
  if (chk) d++;
  if (d <= 0 || ply > 40) return qs(st, a, b, 0);
  const k = key(st), e = TT.get(k);
  let hm = null;
  if (e) {
    hm = e.m;
    if (e.d >= d) { if (e.f === 0 || (e.f === 1 && e.v >= b) || (e.f === 2 && e.v <= a)) return e.v; }
  }
  const ms = moves(st);
  if (!ms.length) return chk ? -MATE + ply : 0;
  if (hm) for (const m of ms) if (m.s === hm[0] && m.t === hm[1]) m.o += 1e5;
  ms.sort((x, y) => y.o - x.o);
  const a0 = a; let bm = null;
  for (const m of ms) {
    const sc = -ab(m.n, d - 1, -b, -a, ply + 1);
    if (sc > a) { a = sc; bm = [m.s, m.t]; if (a >= b) break; }
  }
  if (TT.size > 300000) TT.clear();
  TT.set(k, { d, v: a, f: a >= b ? 1 : a <= a0 ? 2 : 0, m: bm || hm });
  return a;
}

function bestMove(st, ms, hist) {
  deadline = Date.now() + ms; nodes = 0; TT = new Map();
  const root = moves(st);
  if (!root.length) return null;
  let best = [root[0].s, root[0].t];
  if (root.length === 1) return best;
  const H = new Map(); for (const h of hist || []) H.set(h, (H.get(h) || 0) + 1);
  for (let d = 1; d <= 40; d++) {
    root.sort((x, y) => y.o - x.o);
    let a = -INF, bm = null;
    try {
      for (const m of root) {
        let sc = -ab(m.n, d - 1, -INF, -a, 1);
        sc -= (H.get(key(m.n)) || 0) * 60; // tekrar eden pozisyondan kaçın
        m.sc = sc;
        if (sc > a) { a = sc; bm = m; }
      }
    } catch (e) { if (e !== TIMEOUT) throw e; break; }
    best = [bm.s, bm.t];
    for (const m of root) m.o = m === bm ? 1e7 : m.sc;
    if (a > MATE - 100) break;
  }
  return best;
}

if (!isMainThread) {
  parentPort.on('message', ({ id, st, ms, hist }) => {
    let r = null; try { r = bestMove(st, ms, hist); } catch (e) { console.error('bot hata', e); }
    parentPort.postMessage({ id, r });
  });
}
module.exports = { bestMove };
