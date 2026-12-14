// Kids Coins — points & badges for kids
// Zero-dependency Node.js app.
//  - Locally: `node server.js` stores data in a JSON file.
//  - On Vercel: api/index.js uses the exported handler; data is stored in Upstash Redis.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const IS_VERCEL = !!process.env.VERCEL;
const PORT = Number(process.env.PORT) || 3000;
const SERVANT_PIN = process.env.SERVANT_PIN || (IS_VERCEL ? '' : '1234');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
const REDIS_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const PUBLIC_DIR = path.join(__dirname, 'public');

const COLLECTIONS = ['kids', 'transactions', 'redemptions', 'badges', 'groups', 'groupTransactions', 'groupRedemptions', 'groupBadges'];
const DEFAULT_BADGES = [
  { id: 'b1', name: 'Star Badge', emoji: '⭐', cost: 50 },
  { id: 'b2', name: 'Attendance Badge', emoji: '🏅', cost: 100 },
  { id: 'b3', name: 'Champion Badge', emoji: '🏆', cost: 200 },
];
const DEFAULT_REASONS = ['Attendance', 'Commitment', 'Memory verse', 'Participation', 'Great behavior', 'Competition'];

// ---------- storage: JSON file (local) ----------
function fileStore(file) {
  let db = null;
  const read = () => {
    if (db) return db;
    const empty = { kids: [], transactions: [], redemptions: [], groups: [], groupTransactions: [], groupRedemptions: [], groupBadges: [], badges: structuredClone(DEFAULT_BADGES), reasons: [...DEFAULT_REASONS] };
    try { db = { ...empty, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch (e) { if (e.code !== 'ENOENT') throw e; db = empty; }
    return db;
  };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(db, null, 2));
    fs.renameSync(file + '.tmp', file);
  };
  return {
    async load() { return structuredClone(read()); },
    async put(col, items) {
      const d = read();
      for (const it of items) {
        const i = d[col].findIndex(x => x.id === it.id);
        if (i >= 0) d[col][i] = it; else d[col].push(it);
      }
      save();
    },
    async remove(col, ids) {
      const d = read();
      const set = new Set(ids);
      d[col] = d[col].filter(x => !set.has(x.id));
      save();
    },
    async setReasons(reasons) { read().reasons = reasons; save(); },
  };
}

// ---------- storage: Upstash Redis REST (Vercel) ----------
// Each collection is a Redis hash (id -> JSON), so concurrent writes never overwrite each other.
function redisStore(url, token, prefix = 'kc:') {
  const key = c => prefix + c;
  async function pipeline(cmds) {
    const res = await fetch(url.replace(/\/$/, '') + '/pipeline', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds),
    });
    if (!res.ok) throw new Error(`Redis HTTP ${res.status}: ${await res.text()}`);
    const out = await res.json();
    for (const r of out) if (r.error) throw new Error('Redis: ' + r.error);
    return out.map(r => r.result);
  }
  const store = {
    async load(seeded = false) {
      const res = await pipeline([...COLLECTIONS.map(c => ['HGETALL', key(c)]), ['GET', key('reasons')]]);
      if (res[COLLECTIONS.length] == null && !seeded) {
        // First run: seed default badges + reasons (only one instance wins the NX).
        const [ok] = await pipeline([['SET', key('reasons'), JSON.stringify(DEFAULT_REASONS), 'NX']]);
        if (ok === 'OK') await store.put('badges', DEFAULT_BADGES);
        return store.load(true);
      }
      const state = { reasons: JSON.parse(res[COLLECTIONS.length] || '[]') };
      COLLECTIONS.forEach((c, i) => {
        const flat = res[i] || [];
        state[c] = [];
        for (let j = 1; j < flat.length; j += 2) state[c].push(JSON.parse(flat[j]));
      });
      return state;
    },
    async put(col, items) {
      if (items.length) await pipeline([['HSET', key(col), ...items.flatMap(it => [it.id, JSON.stringify(it)])]]);
    },
    async remove(col, ids) {
      if (ids.length) await pipeline([['HDEL', key(col), ...ids]]);
    },
    async setReasons(reasons) { await pipeline([['SET', key('reasons'), JSON.stringify(reasons)]]); },
  };
  return store;
}

let storeInstance;
function getStore() {
  if (storeInstance) return storeInstance;
  if (REDIS_URL && REDIS_TOKEN) return (storeInstance = redisStore(REDIS_URL, REDIS_TOKEN));
  if (IS_VERCEL) throw new HttpError(500, 'Database not connected — add Upstash Redis in Vercel → Storage, then redeploy');
  return (storeInstance = fileStore(DATA_FILE));
}

const newId = () => crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();

// ---------- groups ----------
// A kid's `group` is the group's name. Group records give each group a stable id for group coins.
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
// Deterministic id so two servers lazily creating the same group write the same record.
const groupIdFor = (name, s) => {
  const id = 'g' + crypto.createHash('sha1').update(name.trim().toLowerCase()).digest('hex').slice(0, 11);
  return s.groups.some(g => g.id === id) ? newId() : id;
};
function makeGroups(names, s) {
  const out = [];
  for (const name of names) {
    if (!name || s.groups.some(g => sameName(g.name, name)) || out.some(g => sameName(g.name, name))) continue;
    out.push({ id: groupIdFor(name, s), name, createdAt: now() });
  }
  return out;
}
// Older data only has group names on kids: create the matching group records.
async function loadState(store) {
  const s = await store.load();
  const missing = makeGroups([...new Set(s.kids.map(k => k.group).filter(Boolean))], s);
  if (missing.length) { await store.put('groups', missing); s.groups.push(...missing); }
  // Kids whose group differs only in case ("blue" vs "Blue") join the group's spelling.
  const fixed = [];
  for (const k of s.kids) {
    const g = k.group && s.groups.find(g => g.name !== k.group && sameName(g.name, k.group));
    if (g) { k.group = g.name; fixed.push(k); }
  }
  if (fixed.length) await store.put('kids', fixed);
  return s;
}
// Use the existing spelling of a group name, creating the group if it is new.
async function resolveGroup(name, s, store) {
  if (!name) return '';
  const g = s.groups.find(g => sameName(g.name, name));
  if (g) return g.name;
  const [created] = makeGroups([name], s);
  await store.put('groups', [created]);
  s.groups.push(created);
  return name;
}
function groupSummary(g, s) {
  const earned = s.groupTransactions.filter(t => t.groupId === g.id).reduce((sum, t) => sum + t.amount, 0);
  const reds = s.groupRedemptions.filter(r => r.groupId === g.id).sort((a, b) => a.date.localeCompare(b.date));
  const spent = reds.reduce((sum, r) => sum + r.cost, 0);
  return {
    id: g.id,
    name: g.name,
    kidCount: s.kids.filter(k => k.group === g.name).length,
    earned,
    spent,
    balance: earned - spent,
    badges: reds.map(r => ({ id: r.id, badgeId: r.badgeId, name: r.badgeName, emoji: r.emoji, date: r.date, delivered: !!r.delivered })),
  };
}

// ---------- computed views ----------
function kidSummary(kid, s) {
  const earned = s.transactions.filter(t => t.kidId === kid.id).reduce((sum, t) => sum + t.amount, 0);
  const reds = s.redemptions.filter(r => r.kidId === kid.id).sort((a, b) => a.date.localeCompare(b.date));
  const spent = reds.reduce((sum, r) => sum + r.cost, 0);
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

// ---------- http helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  // On Vercel the runtime has already read and parsed the body into req.body.
  if (IS_VERCEL || req.body !== undefined) {
    let b;
    try { b = req.body; } catch { throw new HttpError(400, 'Invalid JSON'); }
    if (b == null || b === '') return {};
    if (typeof b === 'object' && !Buffer.isBuffer(b)) return b;
    try { return JSON.parse(String(b)); } catch { throw new HttpError(400, 'Invalid JSON'); }
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 1_000_000) { reject(new HttpError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function checkPin(req) {
  if (!SERVANT_PIN) throw new HttpError(500, 'SERVANT_PIN is not set — add it in Environment Variables');
  const given = Buffer.from(String(req.headers['x-servant-pin'] || ''));
  const real = Buffer.from(SERVANT_PIN);
  if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
    throw new HttpError(401, 'Wrong PIN');
  }
}

const str = (v, max = 100) => String(v ?? '').trim().slice(0, max);

// ---------- API ----------
async function handleApi(req, res, pathname, query) {
  const parts = pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;
  const store = getStore();

  if (method === 'GET' && pathname === '/api/public') {
    const s = await loadState(store);
    return send(res, 200, {
      kids: s.kids.map(k => kidSummary(k, s)),
      groups: s.groups.map(g => groupSummary(g, s)),
      badges: s.badges,
      groupBadges: s.groupBadges,
      reasons: s.reasons,
    });
  }

  if (parts[1] !== 'admin') throw new HttpError(404, 'Not found');
  checkPin(req);
  const body = ['POST', 'PATCH', 'PUT'].includes(method) ? await readBody(req) : {};
  const [, , resource, id] = parts;

  if (resource === 'check' && method === 'POST') return send(res, 200, { ok: true });

  const s = await loadState(store);
  const findKid = kidId => {
    const k = s.kids.find(k => k.id === kidId);
    if (!k) throw new HttpError(404, 'Kid not found');
    return k;
  };

  // ----- kids -----
  if (resource === 'kids') {
    if (method === 'POST' && !id) {
      const names = (Array.isArray(body.names) ? body.names : [body.name]).map(n => str(n)).filter(Boolean);
      if (!names.length) throw new HttpError(400, 'Enter at least one name');
      const group = await resolveGroup(str(body.group, 50), s, store);
      const added = names.map(name => ({ id: newId(), name, group, createdAt: now() }));
      await store.put('kids', added);
      return send(res, 200, { added: added.length });
    }
    if (method === 'PATCH' && id) {
      const kid = findKid(id);
      if (body.name !== undefined) { const n = str(body.name); if (n) kid.name = n; }
      if (body.group !== undefined) kid.group = await resolveGroup(str(body.group, 50), s, store);
      await store.put('kids', [kid]);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && id) {
      findKid(id);
      await store.remove('transactions', s.transactions.filter(t => t.kidId === id).map(t => t.id));
      await store.remove('redemptions', s.redemptions.filter(r => r.kidId === id).map(r => r.id));
      await store.remove('kids', [id]);
      return send(res, 200, { ok: true });
    }
  }

  // ----- points -----
  if (resource === 'points' && method === 'POST') {
    const amount = Math.trunc(Number(body.amount));
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10000) throw new HttpError(400, 'Invalid number of coins');
    const ids = body.kidIds === 'all' ? s.kids.map(k => k.id) : (Array.isArray(body.kidIds) ? body.kidIds : []);
    const valid = ids.filter(i => s.kids.some(k => k.id === i));
    if (!valid.length) throw new HttpError(400, 'Select at least one kid');
    const batch = newId();
    const reason = str(body.reason, 80);
    const by = str(body.by, 50);
    const date = now();
    await store.put('transactions', valid.map(kidId => ({ id: newId(), batch, kidId, amount, reason, by, date })));
    return send(res, 200, { count: valid.length });
  }

  // ----- groups -----
  if (resource === 'groups') {
    const findGroup = () => {
      const g = s.groups.find(g => g.id === id);
      if (!g) throw new HttpError(404, 'Group not found');
      return g;
    };
    const nameFor = (except) => {
      const name = str(body.name, 50);
      if (!name) throw new HttpError(400, 'Enter a group name');
      if (s.groups.some(g => g !== except && sameName(g.name, name))) throw new HttpError(400, 'A group with this name already exists');
      return name;
    };
    if (method === 'POST' && !id) {
      const name = nameFor();
      await store.put('groups', [{ id: groupIdFor(name, s), name, createdAt: now() }]);
      return send(res, 200, { ok: true });
    }
    if (method === 'PATCH' && id) {
      const g = findGroup();
      const name = nameFor(g);
      const kids = s.kids.filter(k => k.group === g.name).map(k => ({ ...k, group: name }));
      await store.put('kids', kids);
      await store.put('groups', [{ ...g, name }]);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && id) {
      const g = findGroup();
      // Kids stay, without a group; the group's coins go with it.
      await store.put('kids', s.kids.filter(k => k.group === g.name).map(k => ({ ...k, group: '' })));
      await store.remove('groupTransactions', s.groupTransactions.filter(t => t.groupId === id).map(t => t.id));
      await store.remove('groupRedemptions', s.groupRedemptions.filter(r => r.groupId === id).map(r => r.id));
      await store.remove('groups', [id]);
      return send(res, 200, { ok: true });
    }
  }

  // ----- group coins -----
  if (resource === 'group-points' && method === 'POST') {
    const amount = Math.trunc(Number(body.amount));
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10000) throw new HttpError(400, 'Invalid number of coins');
    const ids = body.groupIds === 'all' ? s.groups.map(g => g.id) : (Array.isArray(body.groupIds) ? body.groupIds : []);
    const valid = ids.filter(i => s.groups.some(g => g.id === i));
    if (!valid.length) throw new HttpError(400, 'Select at least one group');
    const batch = newId();
    const reason = str(body.reason, 80);
    const by = str(body.by, 50);
    const date = now();
    await store.put('groupTransactions', valid.map(groupId => ({ id: newId(), batch, groupId, amount, reason, by, date })));
    return send(res, 200, { count: valid.length });
  }

  if (resource === 'group-history' && method === 'GET') {
    const groupId = query.get('groupId');
    const names = Object.fromEntries(s.groups.map(g => [g.id, g.name]));
    const items = [
      ...s.groupTransactions.map(t => ({ type: 'points', ...t })),
      ...s.groupRedemptions.map(r => ({ type: 'badge', ...r, amount: -r.cost, reason: `${r.emoji} ${r.badgeName}` })),
    ]
      .filter(t => !groupId || t.groupId === groupId)
      .map(t => ({ ...t, groupName: names[t.groupId] || '—' }))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 300);
    return send(res, 200, { items });
  }

  // ----- group redemptions (exchange group coins for a badge) -----
  if (resource === 'group-redeem') {
    if (method === 'POST' && !id) {
      const group = s.groups.find(g => g.id === body.groupId);
      if (!group) throw new HttpError(404, 'Group not found');
      const badge = s.groupBadges.find(b => b.id === body.badgeId);
      if (!badge) throw new HttpError(404, 'Group badge not found');
      const { balance } = groupSummary(group, s);
      if (balance < badge.cost) throw new HttpError(400, `Not enough group coins (${balance} of ${badge.cost})`);
      await store.put('groupRedemptions', [{
        id: newId(), groupId: group.id, badgeId: badge.id, badgeName: badge.name, emoji: badge.emoji,
        cost: badge.cost, by: str(body.by, 50), date: now(), delivered: false,
      }]);
      return send(res, 200, { ok: true });
    }
    if (method === 'PATCH' && id) {
      const r = s.groupRedemptions.find(r => r.id === id);
      if (!r) throw new HttpError(404, 'Not found');
      r.delivered = !!body.delivered;
      await store.put('groupRedemptions', [r]);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && id) {
      if (!s.groupRedemptions.some(r => r.id === id)) throw new HttpError(404, 'Not found');
      await store.remove('groupRedemptions', [id]);
      return send(res, 200, { ok: true });
    }
  }

  if (resource === 'group-tx' && method === 'DELETE' && id) {
    if (!s.groupTransactions.some(t => t.id === id)) throw new HttpError(404, 'Not found');
    await store.remove('groupTransactions', [id]);
    return send(res, 200, { ok: true });
  }

  // ----- history -----
  if (resource === 'history' && method === 'GET') {
    const kidId = query.get('kidId');
    const names = Object.fromEntries(s.kids.map(k => [k.id, k.name]));
    const items = [
      ...s.transactions.map(t => ({ type: 'points', ...t })),
      ...s.redemptions.map(r => ({ type: 'badge', ...r, amount: -r.cost, reason: `${r.emoji} ${r.badgeName}` })),
    ]
      .filter(x => !kidId || x.kidId === kidId)
      .map(x => ({ ...x, kidName: names[x.kidId] || '—' }))
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 300);
    return send(res, 200, { items });
  }

  // DELETE /api/admin/tx/:id  (undo points)
  if (resource === 'tx' && method === 'DELETE' && id) {
    if (!s.transactions.some(t => t.id === id)) throw new HttpError(404, 'Not found');
    await store.remove('transactions', [id]);
    return send(res, 200, { ok: true });
  }

  // ----- redemptions (exchange points for a badge) -----
  if (resource === 'redeem') {
    if (method === 'POST' && !id) {
      const kid = findKid(body.kidId);
      const badge = s.badges.find(b => b.id === body.badgeId);
      if (!badge) throw new HttpError(404, 'Badge not found');
      const { balance } = kidSummary(kid, s);
      if (balance < badge.cost) throw new HttpError(400, `Not enough coins (${balance} of ${badge.cost})`);
      await store.put('redemptions', [{
        id: newId(), kidId: kid.id, badgeId: badge.id, badgeName: badge.name, emoji: badge.emoji,
        cost: badge.cost, by: str(body.by, 50), date: now(), delivered: false,
      }]);
      return send(res, 200, { ok: true });
    }
    if (method === 'PATCH' && id) {
      const r = s.redemptions.find(r => r.id === id);
      if (!r) throw new HttpError(404, 'Not found');
      r.delivered = !!body.delivered;
      await store.put('redemptions', [r]);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && id) {
      if (!s.redemptions.some(r => r.id === id)) throw new HttpError(404, 'Not found');
      await store.remove('redemptions', [id]);
      return send(res, 200, { ok: true });
    }
  }

  // ----- badge types (kids: badges, groups: group-badges, each with its own prices) -----
  const BADGE_COLLECTIONS = { badges: 'badges', 'group-badges': 'groupBadges' };
  if (BADGE_COLLECTIONS[resource]) {
    const col = BADGE_COLLECTIONS[resource];
    const fields = () => {
      const name = str(body.name, 50);
      const emoji = str(body.emoji, 8) || '🏅';
      const cost = Math.trunc(Number(body.cost));
      if (!name) throw new HttpError(400, 'Enter a badge name');
      if (!(cost > 0)) throw new HttpError(400, 'Badge cost must be greater than zero');
      return { name, emoji, cost };
    };
    if (method === 'POST' && !id) {
      await store.put(col, [{ id: newId(), ...fields() }]);
      return send(res, 200, { ok: true });
    }
    if (method === 'PATCH' && id) {
      const b = s[col].find(b => b.id === id);
      if (!b) throw new HttpError(404, 'Not found');
      await store.put(col, [{ ...b, ...fields() }]);
      return send(res, 200, { ok: true });
    }
    if (method === 'DELETE' && id) {
      await store.remove(col, [id]);
      return send(res, 200, { ok: true });
    }
  }

  // ----- quick reasons -----
  if (resource === 'reasons' && method === 'PUT') {
    if (!Array.isArray(body.reasons)) throw new HttpError(400, 'Invalid list');
    await store.setReasons(body.reasons.map(r => str(r, 40)).filter(Boolean).slice(0, 30));
    return send(res, 200, { ok: true });
  }

  // ----- backup -----
  if (resource === 'export' && method === 'GET') return send(res, 200, s);

  throw new HttpError(404, 'Not found');
}

// ---------- static files (local only; Vercel serves /public itself) ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};
const ROUTES = { '/': 'index.html', '/admin': 'admin.html' };

function serveStatic(req, res, pathname) {
  const rel = ROUTES[pathname] || decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  let pathname = url.pathname;
  // vercel.json rewrites /api/<path> -> /api/index?__path=<path>
  if (pathname === '/api/index' && url.searchParams.has('__path')) pathname = '/api/' + url.searchParams.get('__path');
  try {
    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname, url.searchParams);
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
    serveStatic(req, res, pathname);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
  }
}

module.exports = { handler };

if (require.main === module) {
  if (!process.env.SERVANT_PIN) console.warn('⚠️  SERVANT_PIN not set — using default "1234". Set it before sharing the link!');
  console.log(`💾 Storage: ${REDIS_URL && REDIS_TOKEN ? 'Upstash Redis' : DATA_FILE}`);
  http.createServer(handler).listen(PORT, () => {
    console.log('✅ Kids Coins running:');
    console.log(`   Kids page:     http://localhost:${PORT}/`);
    console.log(`   Servants page: http://localhost:${PORT}/admin`);
  });
}
