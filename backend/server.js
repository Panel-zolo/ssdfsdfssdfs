'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 8787);
const BOT_TOKEN = String(process.env.BOT_TOKEN || '').trim();
const ADMIN_KEY = String(process.env.ADMIN_KEY || '').trim();
const ADMIN_IDS = new Set(
  String(process.env.ADMIN_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);
const DB_FILE = process.env.DB_FILE
  ? path.resolve(process.env.DB_FILE)
  : process.env.DATA_FILE
    ? path.resolve(process.env.DATA_FILE)
    : path.join(__dirname, 'data', 'cryptopay.sqlite');
const PUBLIC_DIR = process.env.PUBLIC_DIR
  ? path.resolve(process.env.PUBLIC_DIR)
  : path.join(__dirname, '..');
const MAX_BODY = 512 * 1024;

const ALL = ['BTC', 'ETH', 'TON', 'USDT', 'USD', 'RUB'];
const ASSETS = {
  BTC: { icon: 'coinBtc', decimals: 4 },
  ETH: { icon: 'coinEth', decimals: 3 },
  TON: { icon: 'coinTon', decimals: 2 },
  USDT: { icon: 'coinUsdt', decimals: 2 },
  USD: { icon: 'coinUsd', decimals: 2 },
  RUB: { icon: 'coinRub', decimals: 2 }
};
const ICONS = new Set(['coinBtc', 'coinEth', 'coinTon', 'coinUsdt', 'coinUsd', 'coinRub', 'badgeSwap']);

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL DEFAULT '',
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT NOT NULL DEFAULT '',
    hidden INTEGER NOT NULL DEFAULT 0,
    notifications INTEGER NOT NULL DEFAULT 1,
    version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS balances (
    user_id TEXT NOT NULL,
    asset TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, asset)
  );
  CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    icon TEXT NOT NULL,
    title TEXT NOT NULL,
    sub TEXT NOT NULL,
    delta TEXT NOT NULL,
    time TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_history_user ON history(user_id, id DESC);
`);

function emptyHoldings() {
  const h = {};
  ALL.forEach((code) => { h[code] = 0; });
  return h;
}

function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  raw.slice(0, 30).forEach((it) => {
    if (!it || typeof it !== 'object') return;
    const icon = ICONS.has(it.icon) ? it.icon : 'badgeSwap';
    const title = typeof it.title === 'string' ? it.title.slice(0, 80) : '';
    const sub = typeof it.sub === 'string' ? it.sub.slice(0, 120) : '';
    const delta = ['in', 'out', 'neutral'].includes(it.delta) ? it.delta : 'neutral';
    const time = typeof it.time === 'string' ? it.time.slice(0, 40) : '';
    if (title) out.push({ icon, title, sub, delta, time });
  });
  return out;
}

function sanitizeHoldings(raw) {
  const out = emptyHoldings();
  const src = raw && typeof raw === 'object' ? raw : {};
  ALL.forEach((code) => {
    const n = Number(src[code]);
    out[code] = Number.isFinite(n) && n >= 0 && n < 1e12 ? n : 0;
  });
  return out;
}

function sanitizeWallet(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    holdings: sanitizeHoldings(src.holdings),
    history: sanitizeHistory(src.history),
    hidden: src.hidden === true,
    notifications: src.notifications !== false
  };
}

function getUserRow(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(String(id)) || null;
}

function getHoldings(userId) {
  const h = emptyHoldings();
  const rows = db.prepare('SELECT asset, amount FROM balances WHERE user_id = ?').all(String(userId));
  rows.forEach((r) => {
    if (Object.prototype.hasOwnProperty.call(h, r.asset)) h[r.asset] = Number(r.amount) || 0;
  });
  return h;
}

function getHistory(userId) {
  return db.prepare('SELECT icon, title, sub, delta, time FROM history WHERE user_id = ? ORDER BY id DESC LIMIT 30').all(String(userId));
}

function publicWallet(u) {
  return {
    holdings: getHoldings(u.id),
    history: getHistory(u.id),
    hidden: u.hidden === 1 || u.hidden === true,
    notifications: u.notifications !== 0 && u.notifications !== false
  };
}

function ensureBalances(userId) {
  const ins = db.prepare('INSERT OR IGNORE INTO balances(user_id, asset, amount) VALUES(?, ?, 0)');
  ALL.forEach((code) => ins.run(String(userId), code));
}

function ensureTelegramUser(tgUser) {
  const id = String(tgUser.id);
  const uname = String(tgUser.username || '').replace(/^@/, '').toLowerCase();
  const firstName = String(tgUser.first_name || '');
  const lastName = String(tgUser.last_name || '');
  const now = Date.now();
  const existing = getUserRow(id);
  if (!existing) {
    db.prepare('INSERT INTO users(id, username, first_name, last_name, hidden, notifications, version, created_at, updated_at) VALUES(?,?,?,?,0,1,0,?,?)')
      .run(id, uname, firstName, lastName, now, now);
    ensureBalances(id);
  } else {
    db.prepare('UPDATE users SET username = ?, first_name = ?, last_name = ?, updated_at = ? WHERE id = ?')
      .run(uname, firstName, lastName, now, id);
  }
  return getUserRow(id);
}

function createStubUser(id) {
  const sid = String(id);
  const existing = getUserRow(sid);
  if (existing) return existing;
  const now = Date.now();
  db.prepare('INSERT INTO users(id, username, first_name, last_name, hidden, notifications, version, created_at, updated_at) VALUES(?,?,?,?,0,1,0,?,?)')
    .run(sid, '', 'Пользователь', '', now, now);
  ensureBalances(sid);
  return getUserRow(sid);
}

function saveClientWallet(user, wallet) {
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE users SET hidden = ?, notifications = ?, version = version + 1, updated_at = ? WHERE id = ?')
      .run(wallet.hidden ? 1 : 0, wallet.notifications !== false ? 1 : 0, now, user.id);
    const up = db.prepare('INSERT INTO balances(user_id, asset, amount) VALUES(?,?,?) ON CONFLICT(user_id, asset) DO UPDATE SET amount = excluded.amount');
    ALL.forEach((code) => up.run(user.id, code, wallet.holdings[code]));
    db.prepare('DELETE FROM history WHERE user_id = ?').run(user.id);
    const insH = db.prepare('INSERT INTO history(user_id, icon, title, sub, delta, time, created_at) VALUES(?,?,?,?,?,?,?)');
    wallet.history.forEach((it) => insH.run(user.id, it.icon, it.title, it.sub, it.delta, it.time, now));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return getUserRow(user.id);
}

function issueToDb(target, asset, amount) {
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    ensureBalances(target.id);
    db.prepare('INSERT INTO balances(user_id, asset, amount) VALUES(?,?,?) ON CONFLICT(user_id, asset) DO UPDATE SET amount = amount + excluded.amount')
      .run(target.id, asset, amount);
    db.prepare('UPDATE users SET version = version + 1, updated_at = ? WHERE id = ?').run(now, target.id);
    db.prepare('INSERT INTO history(user_id, icon, title, sub, delta, time, created_at) VALUES(?,?,?,?,?,?,?)')
      .run(target.id, ASSETS[asset].icon, 'Выдача средств', '+' + fmtQty(asset, amount), 'in', nowLabel(), now);
    db.prepare('DELETE FROM history WHERE user_id = ? AND id NOT IN (SELECT id FROM history WHERE user_id = ? ORDER BY id DESC LIMIT 30)')
      .run(target.id, target.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  const bal = db.prepare('SELECT amount FROM balances WHERE user_id = ? AND asset = ?').get(target.id, asset);
  const u = getUserRow(target.id);
  return { balance: bal ? Number(bal.amount) : 0, version: u ? u.version : 0 };
}

function fmtNum(n, d) {
  if (!Number.isFinite(n)) n = 0;
  const parts = Math.abs(n).toFixed(d).split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return (n < 0 ? '−' : '') + parts.join(',');
}

function fmtQty(asset, amt) {
  return fmtNum(amt, ASSETS[asset].decimals) + ' ' + asset;
}

function nowLabel() {
  const d = new Date();
  return 'сегодня, ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function validateInitData(initData) {
  if (!BOT_TOKEN) return { error: 'BOT_TOKEN не задан на сервере', status: 503 };
  if (!initData || typeof initData !== 'string') return { error: 'Нет данных Telegram initData', status: 401 };
  let params;
  try { params = new URLSearchParams(initData); } catch (e) { return { error: 'Некорректный initData', status: 401 }; }
  const hash = params.get('hash');
  if (!hash) return { error: 'В initData нет подписи', status: 401 };
  const entries = [];
  params.forEach((value, key) => { if (key !== 'hash') entries.push(key + '=' + value); });
  entries.sort();
  const dataCheckString = entries.join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
  if (!safeEqual(computed, hash)) return { error: 'Неверная подпись initData', status: 401 };
  const authDate = Number(params.get('auth_date') || 0);
  if (authDate && Math.floor(Date.now() / 1000) - authDate > 86400 * 7) {
    return { error: 'initData устарела — переоткрой Mini App', status: 401 };
  }
  let user = null;
  try { user = JSON.parse(params.get('user') || 'null'); } catch (e) {}
  if (!user || !user.id) return { error: 'В initData нет пользователя', status: 401 };
  return { user };
}

function getInitData(req, body, urlObj) {
  let raw = req.headers['x-telegram-init-data'];
  if (Array.isArray(raw)) raw = raw[0];
  if (!raw && body && typeof body.initData === 'string') raw = body.initData;
  if (!raw && urlObj) raw = urlObj.searchParams.get('initData') || '';
  return raw ? String(raw) : '';
}

function authTelegram(req, body, urlObj) {
  return validateInitData(getInitData(req, body, urlObj));
}

function authAdmin(req, body, urlObj) {
  const key = req.headers['x-admin-key'];
  if (ADMIN_KEY && typeof key === 'string' && safeEqual(key, ADMIN_KEY)) return { kind: 'key' };
  const tg = authTelegram(req, body, urlObj);
  if (tg.user && ADMIN_IDS.has(String(tg.user.id))) return { kind: 'telegram', user: tg.user };
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY) {
        done = true;
        reject(Object.assign(new Error('Слишком большой запрос'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(Object.assign(new Error('Некорректный JSON'), { status: 400 })); }
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Key, X-Telegram-Init-Data');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  const names = pathname === '/' ? ['index.html'] : [pathname.replace(/^\/+/, '')];
  const candidates = [];
  if (process.env.PUBLIC_DIR) candidates.push(PUBLIC_DIR);
  candidates.push(path.join(__dirname, '..'), __dirname);
  for (const dir of candidates) {
    const base = path.resolve(dir);
    for (const name of names) {
      const file = path.resolve(base, name);
      if (!file.startsWith(base + path.sep)) continue;
      try {
        if (!fs.statSync(file).isFile()) continue;
        const ext = path.extname(file).toLowerCase();
        const type = ext === '.html' ? 'text/html; charset=utf-8' : ext === '.js' ? 'application/javascript; charset=utf-8' : ext === '.css' ? 'text/css; charset=utf-8' : ext === '.svg' ? 'image/svg+xml' : ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'application/octet-stream';
        const buf = fs.readFileSync(file);
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
        res.end(buf);
        return true;
      } catch (e) {}
    }
  }
  return false;
}

async function handle(req, res) {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  let urlObj;
  try { urlObj = new URL(req.url, 'http://localhost'); } catch (e) { return json(res, 400, { ok: false, error: 'Некорректный URL' }); }
  const pathname = urlObj.pathname;

  try {
    if (req.method === 'GET' && pathname === '/health') {
      return json(res, 200, { ok: true, service: 'cryptopay-backend', db: 'sqlite', time: Date.now(), botToken: !!BOT_TOKEN, adminKey: !!ADMIN_KEY, adminIds: ADMIN_IDS.size });
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      const auth = authTelegram(req, null, urlObj);
      if (auth.error) return json(res, auth.status || 401, { ok: false, error: auth.error });
      const u = ensureTelegramUser(auth.user);
      return json(res, 200, { ok: true, version: u.version || 0, wallet: publicWallet(u) });
    }

    if (req.method === 'POST' && pathname === '/api/state') {
      const body = await readBody(req);
      const auth = authTelegram(req, body, urlObj);
      if (auth.error) return json(res, auth.status || 401, { ok: false, error: auth.error });
      const u0 = ensureTelegramUser(auth.user);
      const w = sanitizeWallet(body.wallet);
      const u = saveClientWallet(u0, w);
      return json(res, 200, { ok: true, version: u.version, wallet: publicWallet(u) });
    }

    if (req.method === 'POST' && pathname === '/api/admin/issue') {
      const body = await readBody(req);
      const admin = authAdmin(req, body, urlObj);
      if (!admin) return json(res, 401, { ok: false, error: 'Нет доступа администратора: проверьте ADMIN_KEY в EXE или ADMIN_IDS на сервере' });
      const asset = String(body.asset || '').toUpperCase().trim();
      const amount = Number(body.amount);
      const recipientRaw = String(body.recipient || '').trim();
      if (!ASSETS[asset]) return json(res, 400, { ok: false, error: 'Неизвестный актив. Доступны: ' + ALL.join(', ') });
      if (!Number.isFinite(amount) || amount <= 0) return json(res, 400, { ok: false, error: 'Сумма должна быть больше нуля' });
      if (amount > 1e9) return json(res, 400, { ok: false, error: 'Слишком большая сумма (максимум 1 000 000 000)' });

      let target = null;
      if (!recipientRaw) {
        if (admin.kind === 'telegram') {
          target = ensureTelegramUser(admin.user);
        } else {
          return json(res, 400, { ok: false, error: 'Укажите получателя: Telegram ID или @username' });
        }
      } else {
        const bare = recipientRaw.replace(/^@+/, '');
        if (/^\d+$/.test(bare)) {
          target = createStubUser(bare);
        } else {
          const uname = bare.toLowerCase();
          target = db.prepare('SELECT * FROM users WHERE lower(username) = ? LIMIT 1').get(uname) || null;
          if (!target) {
            return json(res, 404, { ok: false, error: 'Пользователь @' + bare + ' ещё не открывал Mini App. Попросите его открыть приложение или укажите числовой Telegram ID.' });
          }
        }
      }

      const resIssue = issueToDb(target, asset, amount);
      const out = {
        ok: true,
        version: resIssue.version,
        recipient: { id: target.id, username: target.username || '' },
        asset,
        amount,
        balance: resIssue.balance,
        balanceFormatted: fmtQty(asset, resIssue.balance),
        db: 'sqlite'
      };
      if (admin.kind === 'telegram' && String(admin.user.id) === String(target.id)) out.wallet = publicWallet(getUserRow(target.id));
      return json(res, 200, out);
    }

    if (req.method === 'GET' && !pathname.startsWith('/api/')) {
      if (serveStatic(req, res, pathname)) return;
    }

    return json(res, 404, { ok: false, error: 'Не найдено' });
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    console.error('[http]', e && e.message ? e.message : e);
    return json(res, status, { ok: false, error: status === 500 ? 'Внутренняя ошибка сервера' : (e.message || 'Ошибка') });
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('[server]', e);
    if (!res.headersSent) json(res, 500, { ok: false, error: 'Внутренняя ошибка сервера' });
    else res.end();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('CryptoPay backend (SQLite) listening on port ' + PORT);
  console.log('DB_FILE: ' + DB_FILE);
  console.log('BOT_TOKEN: ' + (BOT_TOKEN ? 'set' : 'MISSING (Telegram auth disabled)'));
  console.log('ADMIN_KEY: ' + (ADMIN_KEY ? 'set' : 'MISSING (EXE admin disabled)'));
  console.log('ADMIN_IDS: ' + (ADMIN_IDS.size ? Array.from(ADMIN_IDS).join(',') : 'not set'));
});
