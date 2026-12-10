const http = require('http'), fs = require('fs'), path = require('path');
const { Worker } = require('worker_threads');
const { WebSocketServer } = require('ws');
const C = require('./chess.js');
const PUB = __dirname;
const OK = new Set(['/index.html', '/chess.js']);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

// Yardım botu IP listesi: Render > Environment > BOT_IPS = ip1,ip2 (virgülle ayır)
const BOT_IPS = new Set((process.env.BOT_IPS || '').split(',').map(s => s.trim()).filter(Boolean));
const BOT_MS = +process.env.BOT_MS || 2500;
const ipOf = req => {
  const h = req.headers;
  const ip = h['cf-connecting-ip'] || h['true-client-ip'] || (h['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '';
  return ip.trim().replace(/^::ffff:/, '');
};

const server = http.createServer((req, res) => {
  let f = decodeURIComponent(req.url.split('?')[0]);
  if (f === '/') f = '/index.html';
  const p = path.join(PUB, path.normalize(f));
  if (!OK.has(f)) { res.writeHead(404); return res.end('Bulunamadı'); }
  fs.readFile(p, (e, d) => {
    if (e) { res.writeHead(404); return res.end('Bulunamadı'); }
    res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'text/plain' });
    res.end(d);
  });
});

// Bot motoru ayrı thread'de çalışır, sunucuyu dondurmaz
let worker, jobs = new Map(), jid = 0;
function startWorker() {
  worker = new Worker(path.join(__dirname, 'bot.js'));
  worker.on('message', ({ id, r }) => { const f = jobs.get(id); jobs.delete(id); if (f) f(r); });
  worker.on('error', e => console.error('worker', e));
  worker.on('exit', () => { for (const f of jobs.values()) f(null); jobs.clear(); setTimeout(startWorker, 1000); });
}
startWorker();
const think = (st, hist) => new Promise(res => {
  const id = ++jid; jobs.set(id, res);
  try { worker.postMessage({ id, st, ms: BOT_MS, hist }); } catch { jobs.delete(id); res(null); }
});

const rooms = new Map(); // kod -> {st, w, k, socks:Set, seen, hist, busy}
const wss = new WebSocketServer({ server });
const seatOf = (r, pid) => r.w === pid ? 'w' : r.k === pid ? 'b' : null;
const key = s => s.b + s.t + s.c + s.e;
function push(r) {
  r.seen = Date.now();
  for (const s of r.socks)
    s.send(JSON.stringify({ t: 'state', code: s.code, st: r.st, seat: seatOf(r, s.pid), hasOpp: !!r.k, bot: BOT_IPS.has(s.ip) ? s.bot : undefined }));
  maybeBot(r);
}
function applyMove(r, f, t) {
  const st = r.st;
  if (st.res || !C.legal(st, f).includes(t)) return false;
  const n = C.mv(st, f, t);
  if (!C.hasMove(n))
    n.res = C.inChk(n) ? (n.t === 'w' ? 'Siyah' : 'Beyaz') + ' kazandı — şah mat!' : 'Pat — berabere.';
  r.st = n; r.hist.push(key(n)); push(r);
  return true;
}
function maybeBot(r) {
  if (r.busy || r.st.res) return;
  const s = [...r.socks].find(x => x.bot && BOT_IPS.has(x.ip) && seatOf(r, x.pid) === r.st.t);
  if (!s) return;
  r.busy = true;
  const st = r.st, t0 = Date.now();
  think(st, r.hist).then(async mv => {
    await new Promise(z => setTimeout(z, Math.max(0, 900 - (Date.now() - t0))));
    r.busy = false;
    if (r.st !== st) return maybeBot(r);
    if (mv) applyMove(r, mv[0], mv[1]);
  });
}
function enter(ws, code) {
  const r = rooms.get(code);
  if (!r) return ws.send(JSON.stringify({ t: 'err', msg: 'Böyle bir oyun yok: ' + code }));
  if (ws.room) ws.room.socks.delete(ws);
  if (!r.w) r.w = ws.pid;
  else if (r.w !== ws.pid && !r.k) { r.k = ws.pid; r.st.k = r.k; }
  ws.room = r; ws.code = code; r.socks.add(ws);
  push(r);
}

wss.on('connection', (ws, req) => {
  ws.ip = ipOf(req); ws.bot = true;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (typeof m.pid === 'string' && m.pid.length < 64) ws.pid = m.pid;
    if (!ws.pid) return;
    if (m.t === 'create') {
      const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; let c;
      do { c = ''; for (let i = 0; i < 4; i++) c += L[Math.floor(Math.random() * L.length)]; } while (rooms.has(c));
      const st = C.fresh(ws.pid);
      rooms.set(c, { st, w: ws.pid, k: '', socks: new Set(), seen: Date.now(), hist: [key(st)], busy: false });
      return enter(ws, c);
    }
    if (m.t === 'join') return enter(ws, String(m.code || '').toUpperCase().slice(0, 4));
    if (m.t === 'bot') { if (BOT_IPS.has(ws.ip)) { ws.bot = !!m.on; if (ws.room) push(ws.room); } return; }
    const r = ws.room; if (!r) return;
    const seat = seatOf(r, ws.pid), st = r.st;
    if (m.t === 'move') {
      if (!seat || st.res || seat !== st.t) return;
      const f = m.from | 0, t = m.to | 0;
      if (f < 0 || f > 63) return;
      applyMove(r, f, t);
    } else if (m.t === 'resign' && seat && !st.res) {
      st.res = (seat === 'w' ? 'Siyah' : 'Beyaz') + ' kazandı — rakip teslim oldu.'; push(r);
    } else if (m.t === 'reset' && seat) {
      r.st = C.fresh(r.w); r.st.k = r.k; r.hist = [key(r.st)]; push(r);
    }
  });
  ws.on('close', () => { if (ws.room) ws.room.socks.delete(ws); });
});

setInterval(() => { // 6 saattir boş odaları sil
  for (const [c, r] of rooms) if (!r.socks.size && Date.now() - r.seen > 6 * 3600e3) rooms.delete(c);
}, 600e3);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Satranç http://localhost:' + PORT));
