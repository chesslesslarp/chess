const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Worker } = require('worker_threads');
const { WebSocketServer } = require('ws');
const C = require('./chess.js');
const PUB = __dirname;
const OK = new Set(['/index.html', '/chess.js']);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

const BOT_IPS = new Set((process.env.BOT_IPS || '').split(',').map(s => s.trim()).filter(Boolean)); // ek: IP ile bot izni
const BOT_MS = +process.env.BOT_MS || 3000;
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
const pendInv = new Map(); // davet edilen kullanıcı -> son bekleyen davet (çevrimdışıyken/yeniden bağlanınca da ulaşsın)
const INV_TTL = 10 * 60e3;
function sendInvite(k, ws) { // varsa geçerli daveti bu bağlantıya iletir
  const p = pendInv.get(k); if (!p) return;
  const r = rooms.get(p.code);
  if (!r || r.k || Date.now() - p.ts > INV_TTL) return pendInv.delete(k);
  ws.send(JSON.stringify({ t: 'invited', from: p.from, code: p.code }));
}
const isOn = k => (online.get(k) || { size: 0 }).size > 0;
const brief = id => { const x = DB.users[DB.ids[id]]; return x && { id: x.id, u: x.u, on: isOn(DB.ids[id]) }; };
const social = k => { const x = DB.users[k]; return JSON.stringify({ t: 'social', persist: PERSIST, me: { u: x.u, id: x.id, admin: x.admin, elo: x.elo || 1200, n: x.n || 0 }, friends: x.fr.map(brief).filter(Boolean), reqs: x.req.map(brief).filter(Boolean) }); };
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
  sendInvite(k, ws);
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
const think = (st, hist, moves, level) => new Promise(res => {
  const id = ++jid; jobs.set(id, res);
  try { worker.postMessage({ id, st, ms: BOT_MS, hist, moves, level }); } catch { jobs.delete(id); res(null); }
});

// ---------- Elo ----------
function settle(r) { // oyun biter bitmez bir kez çalışır
  const st = r.st; r.eloRes = null;
  if (r.bot || !r.k) return; // bota karşı oyunlar puanı etkilemez
  if (r.botUsed || st.pl < 4) { r.eloRes = { skip: r.botUsed ? 'Bu maç puanı etkilemedi.' : 'Maç çok kısa, puanı etkilemedi.' }; return; }
  const ka = DB.ids[String(r.w).replace(/^u/, '')], kb = DB.ids[String(r.k).replace(/^u/, '')], A = DB.users[ka], B = DB.users[kb];
  if (!A || !B) return;
  const sw = st.win === 'w' ? 1 : st.win === 'b' ? 0 : 0.5;
  const ra = A.elo || 1200, rb = B.elo || 1200, ea = 1 / (1 + Math.pow(10, (rb - ra) / 400));
  const da = Math.round(((A.n || 0) < 20 ? 32 : 20) * (sw - ea)), db = Math.round(((B.n || 0) < 20 ? 32 : 20) * ((1 - sw) - (1 - ea)));
  const upd = (U, d, sc) => { U.elo = (U.elo || 1200) + d; U.n = (U.n || 0) + 1; const g = U.g || (U.g = { w: 0, l: 0, d: 0 }); if (sc === 1) g.w++; else if (sc === 0) g.l++; else g.d++; };
  upd(A, da, sw); upd(B, db, 1 - sw);
  r.eloRes = { w: { o: ra, n: A.elo, d: da }, b: { o: rb, n: B.elo, d: db } };
  saveDB(); pushSocial(ka); pushSocial(kb);
}

// ---------- Odalar ----------
const rooms = new Map(); // kod -> {st, w, k, nm:{pid:isim}, socks:Set, seen, hist, busy}
const wss = new WebSocketServer({ server });
const seatOf = (r, pid) => r.w === pid ? 'w' : r.k === pid ? 'b' : null;
const key = s => s.b + s.t + s.c + s.e;
const who = (r, c) => { const n = r.nm[c === 'w' ? r.w : r.k]; return (c === 'w' ? 'Beyaz' : 'Siyah') + (n ? ' (' + n + ')' : ''); };
const view = (r, s) => JSON.stringify({
  t: 'state', code: s.code, now: Date.now(), rm: r.rm, st: { ...r.st, w: '', k: '' }, seat: seatOf(r, s.pid), hasOpp: !!r.k,
  names: { w: r.nm[r.w] || '', b: r.nm[r.k] || '' }, bot: canBot(s) ? s.bot : undefined,
  elo: r.eloRes || null, solo: r.bot ? { level: r.bot.level } : undefined
});
function push(r) {
  r.seen = Date.now();
  arm(r);
  if (r.st.res && !r.ended) { r.ended = true; settle(r); }
  for (const s of r.socks) s.send(view(r, s));
  maybeBot(r);
}
// ---------- Saat ----------
function stop(st) { // saat çalışıyorsa geçen süreyi düş ve durdur
  if (st.tc && st.ts != null) { st.tm = { ...st.tm, [st.t]: Math.max(0, st.tm[st.t] - (Date.now() - st.ts)) }; st.ts = null; }
}
function arm(r) { // sıradaki oyuncunun süresi bitince oyunu bitir
  clearTimeout(r.timer);
  const st = r.st; if (st.res || !st.tc || st.ts == null) return;
  r.timer = setTimeout(() => timeout(r), Math.max(0, st.tm[st.t] - (Date.now() - st.ts)) + 20);
}
function timeout(r) {
  const st = r.st; if (st.res || !st.tc || st.ts == null) return;
  if (st.tm[st.t] - (Date.now() - st.ts) > 0) return arm(r);
  const lose = st.t, win = lose === 'w' ? 'b' : 'w';
  r.st = { ...st, tm: { ...st.tm, [lose]: 0 }, ts: null, dr: '',
    win: C.canMate(st.b, win) ? win : 'd',
    res: C.canMate(st.b, win) ? who(r, win) + ' kazandı — süre doldu.' : 'Berabere — süre doldu ama rakipte mat için yeterli taş yok.' };
  push(r);
}
function acceptDraw(r) { stop(r.st); r.st.dr = ''; r.st.win = 'd'; r.st.res = 'Berabere — beraberlik kabul edildi.'; push(r); }
function newGame(r, swap) {
  const tc = r.st.tc || 0;
  if (swap && r.k) [r.w, r.k] = [r.k, r.w];
  if (r.bot) r.bot.seat = r.w === 'bot' ? 'w' : 'b';
  r.ended = false; r.eloRes = null; r.botUsed = false;
  r.st = C.fresh(r.w, tc); r.st.k = r.k;
  r.hist = [key(r.st)]; r.moves = []; r.reps = new Map([[C.rkey(r.st), 1]]); r.rm = { w: false, b: false }; r.lo = { w: -1, b: -1 };
  push(r);
}
const gnote = (ws, msg) => ws.send(JSON.stringify({ t: 'gnote', msg }));

function applyMove(r, f, t, pr) {
  const st = r.st;
  if (st.res || !C.legal(st, f).includes(t)) return false;
  const now = Date.now();
  let tm = st.tm;
  if (st.tc && st.ts != null) {
    const left = st.tm[st.t] - (now - st.ts);
    if (left <= 0) { timeout(r); return false; }
    tm = { ...st.tm, [st.t]: left };
  }
  const n = C.mv(st, f, t, pr);
  const sqn = i => 'abcdefgh'[i & 7] + (8 - (i >> 3));
  r.moves.push(sqn(f) + sqn(t) + (st.b[f].toLowerCase() === 'p' && ((t >> 3) === 0 || (t >> 3) === 7) ? (/^[qrbn]$/.test(pr) ? pr : 'q') : ''));
  n.tm = tm;
  n.ts = n.tc && n.pl >= 2 ? now : null; // saat, iki taraf birer hamle yapınca başlar
  const k = C.rkey(n), cnt = (r.reps.get(k) || 0) + 1; r.reps.set(k, cnt);
  if (!C.hasMove(n)) {
    if (C.inChk(n)) { n.res = who(r, n.t === 'w' ? 'b' : 'w') + ' kazandı — şah mat!'; n.win = n.t === 'w' ? 'b' : 'w'; }
    else n.res = 'Pat — berabere.';
  } else if (C.insufficient(n.b)) n.res = 'Berabere — yetersiz taş, mat mümkün değil.';
  else if (cnt >= 3) n.res = 'Berabere — aynı pozisyon üç kez tekrarlandı.';
  else if (n.hm >= 100) n.res = 'Berabere — 50 hamle kuralı (piyon hamlesi ve taş alma yok).';
  if (n.res) { n.ts = null; if (!n.win) n.win = 'd'; }
  r.st = n; r.hist.push(key(n)); push(r);
  return true;
}
function maybeBot(r) {
  if (r.busy || r.st.res) return;
  let level = 0;
  if (r.bot) { if (r.st.t !== r.bot.seat) return; level = r.bot.level; } // bota karşı oyun: bot kendi sırasında oynar
  else if (![...r.socks].some(x => x.bot && canBot(x) && seatOf(r, x.pid) === r.st.t)) return;
  r.busy = true;
  const st = r.st, t0 = Date.now();
  think(st, r.hist, [...r.moves], level).then(async mv => {
    await new Promise(z => setTimeout(z, Math.max(0, (level ? 450 : 700) - (Date.now() - t0))));
    r.busy = false;
    if (r.st !== st) return maybeBot(r);
    if (mv) { if (!r.bot) r.botUsed = true; applyMove(r, mv[0], mv[1], mv[2]); }
  });
}
function enter(ws, code) {
  const r = rooms.get(code);
  if (!r) return ws.send(JSON.stringify({ t: 'err', msg: 'Böyle bir oyun yok: ' + code }));
  if (r.bot && r.w !== ws.pid && r.k !== ws.pid) return ws.send(JSON.stringify({ t: 'err', msg: 'Bu oyun bota karşı oynanıyor, katılamazsın.' }));
  if (ws.room) ws.room.socks.delete(ws);
  if (!r.w) r.w = ws.pid;
  else if (r.w !== ws.pid && !r.k) { r.k = ws.pid; r.st.k = r.k; }
  ws.room = r; ws.code = code; r.socks.add(ws);
  if (seatOf(r, ws.pid)) r.nm[ws.pid] = ws.name;
  push(r);
  ws.send(JSON.stringify({ t: 'chathist', code, list: r.chat })); // sohbet geçmişi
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
      if (!ws.room || ws.room.bot || !fk || !me.fr.includes(id)) return;
      pendInv.set(fk, { from: me.u, fromKey: k, code: ws.code, ts: Date.now() });
      for (const w of online.get(fk) || []) sendInvite(fk, w);
      return;
    }
    if (m.t === 'invno') { // davet reddedildi
      const p = pendInv.get(k); pendInv.delete(k);
      if (p) for (const w of online.get(p.fromKey) || []) w.send(JSON.stringify({ t: 'gnote', msg: me.u + ' daveti reddetti.' }));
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
      const tc = [180, 300, 600].includes(m.tc | 0) ? m.tc | 0 : 0;
      const st = C.fresh(ws.pid, tc);
      rooms.set(c, { st, w: ws.pid, k: '', nm: {}, socks: new Set(), seen: Date.now(), hist: [key(st)], moves: [], chat: [], reps: new Map([[C.rkey(st), 1]]), rm: { w: false, b: false }, lo: { w: -1, b: -1 }, timer: null, busy: false, ended: false });
      return enter(ws, c);
    }
    if (m.t === 'createbot') { // bota karşı oyun: yalnızca sen ve bot, puanı etkilemez
      const lv = Math.min(10, Math.max(1, (m.level | 0) || 5));
      const mine = m.color === 'w' || m.color === 'b' ? m.color : (Math.random() < 0.5 ? 'w' : 'b');
      const tc = [180, 300, 600].includes(m.tc | 0) ? m.tc | 0 : 0;
      let c; do { c = String(Math.floor(Math.random() * 1000)).padStart(3, '0'); } while (rooms.has(c));
      const wp = mine === 'w' ? ws.pid : 'bot', kp = mine === 'w' ? 'bot' : ws.pid;
      const st = C.fresh(wp, tc); st.k = kp; ws.bot = false;
      rooms.set(c, { st, w: wp, k: kp, nm: { [ws.pid]: ws.name, bot: 'Bot · Seviye ' + lv }, socks: new Set(), seen: Date.now(), hist: [key(st)], moves: [], chat: [], reps: new Map([[C.rkey(st), 1]]), rm: { w: false, b: false }, lo: { w: -1, b: -1 }, timer: null, busy: false, ended: false, bot: { seat: mine === 'w' ? 'b' : 'w', level: lv } });
      return enter(ws, c);
    }
    if (m.t === 'lb') {
      const all = Object.values(DB.users).filter(x => (x.n || 0) > 0).sort((a, b) => (b.elo || 1200) - (a.elo || 1200) || b.n - a.n);
      const rk = all.findIndex(x => x.id === me.id);
      return ws.send(JSON.stringify({ t: 'lb', me: { elo: me.elo || 1200, n: me.n || 0, rank: rk < 0 ? 0 : rk + 1 },
        list: all.slice(0, 20).map(x => { const g = x.g || { w: 0, l: 0, d: 0 }; return { u: x.u, elo: x.elo || 1200, n: x.n, w: g.w, l: g.l, d: g.d, me: x.id === me.id }; }) }));
    }
    if (m.t === 'join') { pendInv.delete(k); ws.bot = !!m.bot; return enter(ws, String(m.code || '').replace(/\D/g, '').slice(0, 3)); }
    if (m.t === 'bot') { if (canBot(ws)) { ws.bot = !!m.on; if (ws.room) push(ws.room); } return; }
    if (m.t === 'leave') { if (ws.room) { ws.room.socks.delete(ws); ws.room = null; } return; }
    const r = ws.room; if (!r) return;
    const seat = seatOf(r, ws.pid), st = r.st;
    if (m.t === 'move') {
      const f = m.from | 0, t = m.to | 0, pr = /^[qrbn]$/.test(m.promo) ? m.promo : 'q';
      if (!seat || st.res || seat !== st.t || f < 0 || f > 63 || !applyMove(r, f, t, pr))
        ws.send(view(r, ws)); // istemci geride kaldıysa güncel durumu geri gönder
    } else if (m.t === 'chat' && seat && !r.bot) {
      const text = String(m.text == null ? '' : m.text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text) return;
      const now = Date.now();
      ws.ct = (ws.ct || []).filter(x => now - x < 10000);
      if (ws.ct.length >= 8) return gnote(ws, 'Çok hızlı yazıyorsun, biraz bekle.');
      ws.ct.push(now);
      const msg = { s: seat, n: ws.name, x: text, ts: now };
      r.chat.push(msg); if (r.chat.length > 50) r.chat.shift();
      r.seen = now;
      for (const w of r.socks) w.send(JSON.stringify({ t: 'chat', code: ws.code, m: msg }));
    } else if (m.t === 'resign' && seat && !st.res) {
      stop(st); st.dr = ''; st.win = seat === 'w' ? 'b' : 'w';
      st.res = who(r, seat === 'w' ? 'b' : 'w') + ' kazandı — rakip teslim oldu.'; push(r);
    } else if (m.t === 'draw' && seat && r.k && !st.res) {
      const opp = seat === 'w' ? 'b' : 'w';
      if (st.dr === opp) return acceptDraw(r); // ikisi de teklif etti
      if (st.dr === seat) return;
      if (r.bot) return gnote(ws, 'Bot beraberliği kabul etmez.');
      if ([...r.socks].some(x => x.bot && canBot(x) && seatOf(r, x.pid) === opp)) return gnote(ws, 'Bot beraberlik kabul etmez.');
      if (st.pl <= r.lo[seat]) return gnote(ws, 'Her hamlede en fazla bir kez teklif edebilirsin.');
      r.lo[seat] = st.pl; st.dr = seat; push(r);
    } else if (m.t === 'drawyes' && seat && !st.res && st.dr && st.dr !== seat) {
      acceptDraw(r);
    } else if (m.t === 'drawno' && seat && !st.res && st.dr && st.dr !== seat) {
      st.dr = ''; push(r);
    } else if (m.t === 'rematch' && seat && r.k && st.res) {
      r.rm[seat] = true; if (r.bot) r.rm[r.bot.seat] = true;
      if (r.rm.w && r.rm.b) newGame(r, true); else push(r); // ikisi de isteyince renkler değişir
    } else if (m.t === 'reset' && seat && (!r.k || r.bot)) {
      newGame(r, false); // rakip yokken oyunu baştan başlat
    }
  });
  ws.on('close', () => detach(ws));
});

setInterval(() => { // ölü bağlantıları temizle, Render'ın boşta kesmesini önle
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
}, 25000);
setInterval(() => { // 2 saattir boş odaları sil
  for (const [c, r] of rooms) if (!r.socks.size && Date.now() - r.seen > 2 * 3600e3) { clearTimeout(r.timer); rooms.delete(c); }
}, 600e3);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Satranç http://localhost:' + PORT + (PERSIST ? ' (kalıcı depolama)' : ' (bellek modu)')));
