const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const C = require('./chess.js');
const PUB = __dirname;
const OK = new Set(['/index.html', '/chess.js']);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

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

const rooms = new Map(); // kod -> {st, w, k, socks:Set, seen}
const wss = new WebSocketServer({ server });
const seatOf = (r, pid) => r.w === pid ? 'w' : r.k === pid ? 'b' : null;
function push(r) {
  r.seen = Date.now();
  for (const s of r.socks)
    s.send(JSON.stringify({ t: 'state', code: s.code, st: r.st, seat: seatOf(r, s.pid), hasOpp: !!r.k }));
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

wss.on('connection', ws => {
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (typeof m.pid === 'string' && m.pid.length < 64) ws.pid = m.pid;
    if (!ws.pid) return;
    if (m.t === 'create') {
      const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; let c;
      do { c = ''; for (let i = 0; i < 4; i++) c += L[Math.floor(Math.random() * L.length)]; } while (rooms.has(c));
      rooms.set(c, { st: C.fresh(ws.pid), w: ws.pid, k: '', socks: new Set(), seen: Date.now() });
      return enter(ws, c);
    }
    if (m.t === 'join') return enter(ws, String(m.code || '').toUpperCase().slice(0, 4));
    const r = ws.room; if (!r) return;
    const seat = seatOf(r, ws.pid), st = r.st;
    if (m.t === 'move') {
      if (!seat || st.res || seat !== st.t) return;
      const f = m.from | 0, t = m.to | 0;
      if (f < 0 || f > 63 || !C.legal(st, f).includes(t)) return;
      const n = C.mv(st, f, t);
      if (!C.hasMove(n))
        n.res = C.inChk(n) ? (n.t === 'w' ? 'Siyah' : 'Beyaz') + ' kazandı — şah mat!' : 'Pat — berabere.';
      r.st = n; push(r);
    } else if (m.t === 'resign' && seat && !st.res) {
      st.res = (seat === 'w' ? 'Siyah' : 'Beyaz') + ' kazandı — rakip teslim oldu.'; push(r);
    } else if (m.t === 'reset' && seat) {
      r.st = C.fresh(r.w); r.st.k = r.k; push(r);
    }
  });
  ws.on('close', () => { if (ws.room) ws.room.socks.delete(ws); });
});

setInterval(() => { // 6 saattir boş odaları sil
  for (const [c, r] of rooms) if (!r.socks.size && Date.now() - r.seen > 6 * 3600e3) rooms.delete(c);
}, 600e3);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Satranç http://localhost:' + PORT));
