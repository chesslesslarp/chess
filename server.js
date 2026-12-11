const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Worker } = require('worker_threads');
const { WebSocketServer } = require('ws');
const C = require('./chess.js');
const PUB = __dirname;
const OK = new Set(['/index.html', '/chess.js']);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

const BOT_IPS = new Set((process.env.BOT_IPS || '').split(',').map(s => s.trim()).filter(Boolean)); // ek: IP ile bot izni
const BOT_MS = +process.env.BOT_MS || 1500;
const ADMIN_USER = 'kwnan_1', ADMIN_KEY = process.env.ADMIN_KEY || '';
const RURL = process.env.UPSTASH_REDIS_REST_URL, RTOK = process.env.UPSTASH_REDIS_REST_TOKEN, PERSIST = !!(RURL && RTOK);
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
    res.writeHead(200, { 'Content-Type': types[path.extname(p)] || 'text/plain', 'Cache-Control': 'no-cache' });
    res.end(d);
  });
});

// ---------- Hesap veritabanı (Upstash Redis varsa kalıcı, yoksa bellekte) ----------
let DB = { users: {}, ids: {}, sess: {} }, ready = !PERSIST, saveT = null;
const rcmd = async cmd => {
  const r = await fetch(RURL, { method: 'POST', headers: { Authorization: 'Bearer ' + RTOK }, body: JSON.stringify(cmd), signal: AbortSignal.timeout(8000) });
  const j = await r.json(); if (j.error) throw new Error(j.error); return j.result;
};
(async function boot() {
  while (!ready) {
    try { const v = await rcmd(['GET', 'satranc:db']); if (v) DB = JSON.parse(v); ready = true; console.log('Veritabanı yüklendi'); }
    catch (e) { console.error('DB yüklenemedi, tekrar denenecek:', e.message); await new Promise(z => setTimeout(z, 3000)); }
  }
})();
function saveDB() {
  if (!PERSIST || !ready || saveT) return;
  saveT = setTimeout(async () => {
    saveT = null;
    try { await rcmd(['SET', 'satranc:db', JSON.stringify(DB)]); } catch (e) { console.error('DB kaydedilemedi:', e.message); }
  }, 400);
}
const scrypt = (p, s) => new Promise((res, rej) => crypto.scrypt(p, s, 32, (e, k) => e ? rej(e) : res(k.toString('hex'))));
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const fails = new Map();
const tooMany = ip => { const f = fails.get(ip); return f && Date.now() - f.t < 600e3 && f.n >= 8; };
const bump = ip => { const f = fails.get(ip); fails.set(ip, f && Date.now() - f.t < 600e3 ? { n: f.n + 1, t: f.t } : { n: 1, t: Date.now() }); };

async function register(u, p, key) {
  u = String(u || '').trim(); p = String(p || '');
  if (!/^[A-Za-z0-9_]{3,16}$/.test(u)) return { err: 'Kullanıcı adı 3-16 karakter; harf, rakam veya _ olmalı.' };
  if (p.length < 6 || p.length > 64) return { err: 'Şifre en az 6 karakter olmalı.' };
  const k = u.toLowerCase();
  if (DB.users[k]) return { err: 'Bu kullanıcı adı alınmış.' };
  let admin = false;
  if (k === ADMIN_USER) {
    if (!ADMIN_KEY) return { err: 'Yönetici kodu sunucuda tanımlı değil (Render > Environment > ADMIN_KEY).' };
    if (!eq(key || '', ADMIN_KEY)) return { err: 'Yönetici kodu yanlış.' };
    admin = true;
  }
  const salt = crypto.randomBytes(16).toString('hex'), h = await scrypt(p, salt);
  if (DB.users[k]) return { err: 'Bu kullanıcı adı alınmış.' };
  let id; do { id = String(100000 + Math.floor(Math.random() * 900000)); } while (DB.ids[id]);
  DB.users[k] = { u, salt, h, id, admin, bot: false, fr: [], req: [] }; DB.ids[id] = k; saveDB();
  return { k };
}
async function login(u, p) {
  const k = String(u || '').trim().toLowerCase(), x = DB.users[k];
  const h = await scrypt(String(p || ''), x ? x.salt : 'x');
  if (!x || !eq(h, x.h)) return { err: 'Kullanıcı adı veya şifre yanlış.' };
  return { k };
}
function mkSess(k) {
  const t = crypto.randomBytes(24).toString('hex'); DB.sess[t] = { k, t: Date.now() };
  const mine = Object.entries(DB.sess).filter(([, v]) => v.k === k).sort((a, b) => a[1].t - b[1].t);
  while (mine.length > 5) delete DB.sess[mine.shift()[0]];
  saveDB(); return t;
}

// ---------- Çevrimiçi durum, arkadaşlar ----------
const online = new Map(); // kullanıcı anahtarı -> Set(ws)
const isOn = k => (online.get(k) || { size: 0 }).size > 0;
const brief = id => { const x = DB.users[DB.ids[id]]; return x && { id: x.id, u: x.u, on: isOn(DB.ids[id]) }; };
const social = k => { const x = DB.users[k]; return JSON.stringify({ t: 'social', persist: PERSIST, me: { u: x.u, id: x.id, admin: x.admin }, friends: x.fr.map(brief).filter(Boolean), reqs: x.req.map(brief).filter(Boolean) }); };
function pushSocial(k) { const s = online.get(k); if (s && DB.users[k]) { const m = social(k); for (const w of s) w.send(m); } }
function presence(k) { const x = DB.users[k]; if (x) for (const id of x.fr) if (DB.ids[id]) pushSocial(DB.ids[id]); }
function befriend(a, b) {
  const x = DB.users[a], y = DB.users[b]; if (!x || !y) return;
  x.req = x.req.filter(i => i !== y.id); y.req = y.req.filter(i => i !== x.id);
  if (!x.fr.includes(y.id)) x.fr.push(y.id); if (!y.fr.includes(x.id)) y.fr.push(x.id);
  saveDB(); pushSocial(a); pushSocial(b);
}
const canBot = ws => { const x = ws.user && DB.users[ws.user]; return !!(x && (x.admin || x.bot)) || BOT_IPS.has(ws.ip); };

function attach(ws, k, tok) {
  const me = DB.users[k];
  ws.user = k; ws.pid = 'u' + me.id; ws.name = me.u; ws.tok = tok;
  let s = online.get(k); if (!s) online.set(k, s = new Set());
  const first = !s.size; s.add(ws);
  ws.send(JSON.stringify({ t: 'auth', token: tok }));
  if (first) presence(k);
  ws.send(social(k));
}
function detach(ws) {
  const k = ws.user; if (!k) return;
  if (ws.room) { ws.room.socks.delete(ws); ws.room = null; }
  const s = online.get(k); if (s) { s.delete(ws); if (!s.size) { online.delete(k); presence(k); } }
  ws.user = null; ws.pid = '';
}
async function auth(ws, m) {
  const fail = msg => ws.send(JSON.stringify({ t: 'autherr', msg }));
  if (m.t === 'resume') {
    if (!ready) return ws.send('{"t":"wait"}');
    const s = DB.sess[String(m.token)];
    if (!s || !DB.users[s.k]) return ws.send('{"t":"authfail"}');
    if (ws.user) detach(ws);
    return attach(ws, s.k, String(m.token));
  }
  if (!ready) return fail('Sunucu hazırlanıyor, birkaç saniye sonra tekrar dene.');
  if (tooMany(ws.ip)) return fail('Çok fazla deneme. Biraz bekle.');
  const r = m.t === 'register' ? await register(m.u, m.p, m.key) : await login(m.u, m.p);
  if (r.err) { if (m.t === 'login') bump(ws.ip); return fail(r.err); }
  fails.delete(ws.ip);
  if (ws.user) detach(ws);
  attach(ws, r.k, mkSess(r.k));
}

// ---------- Bot motoru (ayrı thread) ----------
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

// ---------- Odalar ----------
const rooms = new Map(); // kod -> {st, w, k, nm:{pid:isim}, socks:Set, seen, hist, busy}
const wss = new WebSocketServer({ server });
const seatOf = (r, pid) => r.w === pid ? 'w' : r.k === pid ? 'b' : null;
const key = s => s.b + s.t + s.c + s.e;
const who = (r, c) => { const n = r.nm[c === 'w' ? r.w : r.k]; return (c === 'w' ? 'Beyaz' : 'Siyah') + (n ? ' (' + n + ')' : ''); };
const view = (r, s) => JSON.stringify({
  t: 'state', code: s.code, st: { ...r.st, w: '', k: '' }, seat: seatOf(r, s.pid), hasOpp: !!r.k,
  names: { w: r.nm[r.w] || '', b: r.nm[r.k] || '' }, bot: canBot(s) ? s.bot : undefined
});
function push(r) {
  r.seen = Date.now();
  for (const s of r.socks) s.send(view(r, s));
  maybeBot(r);
}
function applyMove(r, f, t) {
  const st = r.st;
  if (st.res || !C.legal(st, f).includes(t)) return false;
  const n = C.mv(st, f, t);
  if (!C.hasMove(n))
    n.res = C.inChk(n) ? who(r, n.t === 'w' ? 'b' : 'w') + ' kazandı — şah mat!' : 'Pat — berabere.';
  r.st = n; r.hist.push(key(n)); push(r);
  return true;
}
function maybeBot(r) {
  if (r.busy || r.st.res) return;
  const s = [...r.socks].find(x => x.bot && canBot(x) && seatOf(r, x.pid) === r.st.t);
  if (!s) return;
  r.busy = true;
  const st = r.st, t0 = Date.now();
  think(st, r.hist).then(async mv => {
    await new Promise(z => setTimeout(z, Math.max(0, 700 - (Date.now() - t0))));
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
  if (seatOf(r, ws.pid)) r.nm[ws.pid] = ws.name;
  push(r);
}

wss.on('connection', (ws, req) => {
  req.socket.setNoDelay(true);
  ws.ip = ipOf(req); ws.bot = false; ws.alive = true;
  ws.send(JSON.stringify({ t: 'hello', persist: PERSIST }));
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => {
    ws.alive = true;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'ping') return ws.send('{"t":"pong"}');
    if (m.t === 'register' || m.t === 'login' || m.t === 'resume') return auth(ws, m).catch(e => console.error('auth', e));
    const k = ws.user, me = k && DB.users[k]; if (!me) return;
    const note = msg => ws.send(JSON.stringify({ t: 'note', msg }));

    if (m.t === 'logout') { delete DB.sess[ws.tok]; saveDB(); return detach(ws); }
    if (m.t === 'addf') {
      const id = String(m.id || '').replace(/\D/g, '').slice(0, 6), tk = DB.ids[id], t = tk && DB.users[tk];
      if (id.length !== 6 || !t) return note('Bu ID ile kullanıcı bulunamadı.');
      if (tk === k) return note('Bu senin kendi ID\'n.');
      if (me.fr.includes(t.id)) return note('Zaten arkadaşsınız.');
      if (me.req.includes(t.id)) { befriend(k, tk); return note(t.u + ' ile arkadaş oldunuz.'); }
      if (t.req.includes(me.id)) return note('İstek zaten gönderilmiş.');
      t.req.push(me.id); saveDB(); pushSocial(tk);
      return note(t.u + ' kullanıcısına istek gönderildi.');
    }
    if (m.t === 'accf') { const id = String(m.id); if (me.req.includes(id)) befriend(k, DB.ids[id]); return; }
    if (m.t === 'decf') { me.req = me.req.filter(i => i !== String(m.id)); saveDB(); return pushSocial(k); }
    if (m.t === 'invite') {
      const id = String(m.id), fk = DB.ids[id];
      if (!ws.room || !fk || !me.fr.includes(id)) return;
      for (const w of online.get(fk) || []) w.send(JSON.stringify({ t: 'invited', from: me.u, code: ws.code }));
      return;
    }
    if (m.t === 'users' && me.admin)
      return ws.send(JSON.stringify({ t: 'users', list: Object.values(DB.users).filter(x => !x.admin).map(x => ({ u: x.u, id: x.id, bot: x.bot })) }));
    if (m.t === 'setbot' && me.admin) {
      const tk = DB.ids[String(m.id)], x = tk && DB.users[tk]; if (!x || x.admin) return;
      x.bot = !!m.on; saveDB();
      for (const w of online.get(tk) || []) { if (!x.bot) w.bot = false; if (w.room) push(w.room); }
      return;
    }
    if (m.t === 'create') {
      let c; ws.bot = false; // maç başında bot kapalı
      do { c = String(Math.floor(Math.random() * 1000)).padStart(3, '0'); } while (rooms.has(c));
      const st = C.fresh(ws.pid);
      rooms.set(c, { st, w: ws.pid, k: '', nm: {}, socks: new Set(), seen: Date.now(), hist: [key(st)], busy: false });
      return enter(ws, c);
    }
    if (m.t === 'join') { ws.bot = !!m.bot; return enter(ws, String(m.code || '').replace(/\D/g, '').slice(0, 3)); }
    if (m.t === 'bot') { if (canBot(ws)) { ws.bot = !!m.on; if (ws.room) push(ws.room); } return; }
    if (m.t === 'leave') { if (ws.room) { ws.room.socks.delete(ws); ws.room = null; } return; }
    const r = ws.room; if (!r) return;
    const seat = seatOf(r, ws.pid), st = r.st;
    if (m.t === 'move') {
      const f = m.from | 0, t = m.to | 0;
      if (!seat || st.res || seat !== st.t || f < 0 || f > 63 || !applyMove(r, f, t))
        ws.send(view(r, ws)); // istemci geride kaldıysa güncel durumu geri gönder
    } else if (m.t === 'resign' && seat && !st.res) {
      st.res = who(r, seat === 'w' ? 'b' : 'w') + ' kazandı — rakip teslim oldu.'; push(r);
    } else if (m.t === 'reset' && seat) {
      r.st = C.fresh(r.w); r.st.k = r.k; r.hist = [key(r.st)]; push(r);
    }
  });
  ws.on('close', () => detach(ws));
});

setInterval(() => { // ölü bağlantıları temizle, Render'ın boşta kesmesini önle
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
}, 25000);
setInterval(() => { // 2 saattir boş odaları sil
  for (const [c, r] of rooms) if (!r.socks.size && Date.now() - r.seen > 2 * 3600e3) rooms.delete(c);
}, 600e3);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Satranç http://localhost:' + PORT + (PERSIST ? ' (kalıcı depolama)' : ' (bellek modu)')));
