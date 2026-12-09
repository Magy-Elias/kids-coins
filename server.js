// Kids Coins — نظام نقاط الأولاد
// Zero-dependency Node.js server. Data is stored in a JSON file.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const SERVANT_PIN = process.env.SERVANT_PIN || '1234';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

if (!process.env.SERVANT_PIN) {
  console.warn('⚠️  SERVANT_PIN not set — using default "1234". Set it before sharing the link!');
}

// ---------- storage ----------
const DEFAULT_DB = {
  kids: [],
  transactions: [],
  redemptions: [],
  badges: [
    { id: 'b1', name: 'بادج النجمة', emoji: '⭐', cost: 50 },
    { id: 'b2', name: 'بادج الحضور', emoji: '🏅', cost: 100 },
    { id: 'b3', name: 'بادج البطل', emoji: '🏆', cost: 200 },
  ],
  reasons: ['حضور', 'التزام', 'حفظ آية', 'مشاركة', 'سلوك ممتاز', 'مسابقة'],
};

function loadDb() {
  try {
    return { ...structuredClone(DEFAULT_DB), ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return structuredClone(DEFAULT_DB);
  }
}

let db = loadDb();

function saveDb() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

const newId = () => crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();

// ---------- computed views ----------
function kidSummary(kid) {
  const earned = db.transactions.filter(t => t.kidId === kid.id).reduce((s, t) => s + t.amount, 0);
  const reds = db.redemptions.filter(r => r.kidId === kid.id);
  const spent = reds.reduce((s, r) => s + r.cost, 0);
  return {
    id: kid.id,
    name: kid.name,
    group: kid.group || '',
    earned,
    spent,
    balance: earned - spent,
    badges: reds.map(r => ({ id: r.id, badgeId: r.badgeId, name: r.badgeName, emoji: r.emoji, date: r.date, delivered: !!r.delivered })),
  };
}

function publicState() {
  return {
    kids: db.kids.map(kidSummary),
    badges: db.badges,
    reasons: db.reasons,
  };
}

// ---------- http helpers ----------
function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 1_000_000) { reject(new HttpError(413, 'الطلب كبير جدًا')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'JSON غير صالح')); }
    });
    req.on('error', reject);
  });
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function checkPin(req) {
  const given = Buffer.from(String(req.headers['x-servant-pin'] || ''));
  const real = Buffer.from(SERVANT_PIN);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    throw new HttpError(401, 'الرقم السري غير صحيح');
  }
}

const str = (v, max = 100) => String(v ?? '').trim().slice(0, max);

function findKid(id) {
  const k = db.kids.find(k => k.id === id);
  if (!k) throw new HttpError(404, 'الطفل غير موجود');
  return k;
}

// ---------- API ----------
async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;

  if (method === 'GET' && url.pathname === '/api/public') return send(res, 200, publicState());

  if (parts[1] !== 'admin') throw new HttpError(404, 'غير موجود');
  checkPin(req);
  const body = ['POST', 'PATCH', 'PUT'].includes(method) ? await readBody(req) : {};
  const [, , resource, id] = parts;

  // POST /api/admin/check
  if (resource === 'check' && method === 'POST') return send(res, 200, { ok: true });

  // ----- kids -----
  if (resource === 'kids') {
    if (method === 'POST' && !id) {
      const names = (Array.isArray(body.names) ? body.names : [body.name]).map(n => str(n)).filter(Boolean);
      if (!names.length) throw new HttpError(400, 'اكتب اسم واحد على الأقل');
      const group = str(body.group, 50);
      const added = names.map(name => ({ id: newId(), name, group, createdAt: now() }));
      db.kids.push(...added);
      saveDb();
      return send(res, 200, { added: added.length });
    }
    if (method === 'PATCH' && id) {
      const kid = findKid(id);
      if (body.name !== undefined) { const n = str(body.name); if (n) kid.name = n; }
      if (body.group !== undefined) kid.group = str(body.group, 50);
      saveDb();
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && id) {
      findKid(id);
      db.kids = db.kids.filter(k => k.id !== id);
      db.transactions = db.transactions.filter(t => t.kidId !== id);
      db.redemptions = db.redemptions.filter(r => r.kidId !== id);
      saveDb();
      return send(res, 200, { ok: true });
    }
  }

  // ----- points -----
  if (resource === 'points' && method === 'POST') {
    const amount = Math.trunc(Number(body.amount));
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10000) throw new HttpError(400, 'عدد النقاط غير صالح');
    const ids = body.kidIds === 'all' ? db.kids.map(k => k.id) : (Array.isArray(body.kidIds) ? body.kidIds : []);
    const valid = ids.filter(i => db.kids.some(k => k.id === i));
    if (!valid.length) throw new HttpError(400, 'اختار طفل واحد على الأقل');
    const batch = newId();
    const reason = str(body.reason, 80);
    const by = str(body.by, 50);
    for (const kidId of valid) {
      db.transactions.push({ id: newId(), batch, kidId, amount, reason, by, date: now() });
    }
    saveDb();
    return send(res, 200, { count: valid.length });
  }

  // ----- history -----
  if (resource === 'history' && method === 'GET') {
    const kidId = url.searchParams.get('kidId');
    const names = Object.fromEntries(db.kids.map(k => [k.id, k.name]));
    const items = [
      ...db.transactions.map(t => ({ type: 'points', ...t })),
      ...db.redemptions.map(r => ({ type: 'badge', ...r, amount: -r.cost, reason: `${r.emoji} ${r.badgeName}` })),
    ]
      .filter(x => !kidId || x.kidId === kidId)
      .map(x => ({ ...x, kidName: names[x.kidId] || '—' }))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 300);
    return send(res, 200, { items });
  }

  // DELETE /api/admin/tx/:id  (undo points)
  if (resource === 'tx' && method === 'DELETE' && id) {
    const before = db.transactions.length;
    db.transactions = db.transactions.filter(t => t.id !== id);
    if (db.transactions.length === before) throw new HttpError(404, 'غير موجود');
    saveDb();
    return send(res, 200, { ok: true });
  }

  // ----- redemptions (exchange points for a badge) -----
  if (resource === 'redeem') {
    if (method === 'POST' && !id) {
      const kid = findKid(body.kidId);
      const badge = db.badges.find(b => b.id === body.badgeId);
      if (!badge) throw new HttpError(404, 'البادج غير موجود');
      const { balance } = kidSummary(kid);
      if (balance < badge.cost) throw new HttpError(400, `النقاط غير كافية (${balance} من ${badge.cost})`);
      db.redemptions.push({
        id: newId(), kidId: kid.id, badgeId: badge.id, badgeName: badge.name, emoji: badge.emoji,
        cost: badge.cost, by: str(body.by, 50), date: now(), delivered: false,
      });
      saveDb();
      return send(res, 200, { ok: true });
    }
    if (method === 'PATCH' && id) {
      const r = db.redemptions.find(r => r.id === id);
      if (!r) throw new HttpError(404, 'غير موجود');
      r.delivered = !!body.delivered;
      saveDb();
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && id) {
      const before = db.redemptions.length;
      db.redemptions = db.redemptions.filter(r => r.id !== id);
      if (db.redemptions.length === before) throw new HttpError(404, 'غير موجود');
      saveDb();
      return send(res, 200, { ok: true });
    }
  }

  // ----- badge types -----
  if (resource === 'badges') {
    const fields = () => {
      const name = str(body.name, 50);
      const emoji = str(body.emoji, 8) || '🏅';
      const cost = Math.trunc(Number(body.cost));
      if (!name) throw new HttpError(400, 'اكتب اسم البادج');
      if (!(cost > 0)) throw new HttpError(400, 'سعر البادج لازم يكون أكبر من صفر');
      return { name, emoji, cost };
    };
    if (method === 'POST' && !id) {
      db.badges.push({ id: newId(), ...fields() });
      saveDb();
      return send(res, 200, { ok: true });
    }
    if (method === 'PATCH' && id) {
      const b = db.badges.find(b => b.id === id);
      if (!b) throw new HttpError(404, 'غير موجود');
      Object.assign(b, fields());
      saveDb();
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && id) {
      db.badges = db.badges.filter(b => b.id !== id);
      saveDb();
      return send(res, 200, { ok: true });
    }
  }

  // ----- quick reasons -----
  if (resource === 'reasons' && method === 'PUT') {
    if (!Array.isArray(body.reasons)) throw new HttpError(400, 'قائمة غير صالحة');
    db.reasons = body.reasons.map(r => str(r, 40)).filter(Boolean).slice(0, 30);
    saveDb();
    return send(res, 200, { ok: true });
  }

  // ----- backup -----
  if (resource === 'export' && method === 'GET') return send(res, 200, db);

  throw new HttpError(404, 'غير موجود');
}

// ---------- static files ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};
const ROUTES = { '/': 'index.html', '/admin': 'admin.html' };

function serveStatic(req, res, url) {
  const rel = ROUTES[url.pathname] || decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    serveStatic(req, res, url);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : 'حصل خطأ في السيرفر' });
  }
}).listen(PORT, () => {
  console.log(`✅ Kids Coins running:`);
  console.log(`   Kids page:     http://localhost:${PORT}/`);
  console.log(`   Servants page: http://localhost:${PORT}/admin`);
});
