'use strict';
// Self-test for CryptoPay backend: Telegram initData auth, state sync, admin issue.
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const BOT_TOKEN = '123456:TEST_TOKEN';
const ADMIN_KEY = 'test-admin-key';
const DB_FILE = path.join(__dirname, 'data', 'wallets.verify.sqlite');
const PORT = 8799;

process.env.BOT_TOKEN = BOT_TOKEN;
process.env.ADMIN_KEY = ADMIN_KEY;
process.env.ADMIN_IDS = '111';
process.env.DB_FILE = DB_FILE;
process.env.PORT = String(PORT);

function signInitData(user, authDate) {
  const params = new URLSearchParams({
    auth_date: String(authDate || Math.floor(Date.now() / 1000)),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify(user)
  });
  const entries = [];
  params.forEach((value, key) => entries.push(key + '=' + value));
  entries.sort();
  // Telegram signs the decoded values
  const decoded = entries.map((s) => {
    const i = s.indexOf('=');
    return s.slice(0, i) + '=' + decodeURIComponent(s.slice(i + 1).replace(/\+/g, '%20'));
  }).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const hash = crypto.createHmac('sha256', secret).update(decoded).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function request(method, pathname, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers: opts.headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (opts.body != null) req.end(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    else req.end();
  });
}

async function main() {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  require('./server.js');
  await new Promise((r) => setTimeout(r, 300));

  const alice = { id: 111, first_name: 'Алексей', last_name: 'Полярников', username: 'alice_tg' };
  const bob = { id: 222, first_name: 'Боб', username: 'bob_tg' };
  const aliceInit = signInitData(alice);
  const bobInit = signInitData(bob);

  // 1. health
  let r = await request('GET', '/health');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.ok, true);
  assert.strictEqual(r.json.db, 'sqlite');

  // 2. no initData -> 401
  r = await request('GET', '/api/state');
  assert.strictEqual(r.status, 401);

  // 3. bad signature -> 401
  r = await request('GET', '/api/state', { headers: { 'X-Telegram-Init-Data': 'auth_date=1&user=%7B%7D&hash=abc' } });
  assert.strictEqual(r.status, 401);

  // 4. Alice initial state via header
  r = await request('GET', '/api/state', { headers: { 'X-Telegram-Init-Data': aliceInit } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.ok, true);
  assert.strictEqual(r.json.version, 0);
  assert.strictEqual(r.json.wallet.holdings.USD, 0);

  // 5. admin issue to Alice by @username with ADMIN_KEY
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
    body: { recipient: '@alice_tg', asset: 'USD', amount: 500 }
  });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.ok, true);
  assert.strictEqual(r.json.balance, 500);
  assert.strictEqual(r.json.balanceFormatted, '500,00 USD');
  assert.strictEqual(r.json.version, 1);
  assert.strictEqual(r.json.wallet, undefined);

  // 6. Alice sees the balance
  r = await request('GET', '/api/state', { headers: { 'X-Telegram-Init-Data': aliceInit } });
  assert.strictEqual(r.json.wallet.holdings.USD, 500);
  assert.strictEqual(r.json.version, 1);
  assert.strictEqual(r.json.wallet.history[0].title, 'Выдача средств');
  assert.strictEqual(r.json.wallet.history[0].sub, '+500,00 USD');

  // 7. admin issue to Bob by numeric ID (user not yet in DB)
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
    body: { recipient: '222', asset: 'BTC', amount: 0.5 }
  });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.recipient.id, '222');
  assert.strictEqual(r.json.balanceFormatted, '0,5000 BTC');

  // 8. Bob opens Mini App and receives the credit
  r = await request('GET', '/api/state', { headers: { 'X-Telegram-Init-Data': bobInit } });
  assert.strictEqual(r.json.wallet.holdings.BTC, 0.5);
  assert.strictEqual(r.json.wallet.holdings.USD, 0);

  // 9. unauthorized admin (no key, non-admin initData) -> 401
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': bobInit },
    body: { recipient: '222', asset: 'USD', amount: 100 }
  });
  assert.strictEqual(r.status, 401);

  // 10. admin as Telegram admin (ADMIN_IDS) issuing to self by empty recipient
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': aliceInit },
    body: { recipient: '', asset: 'RUB', amount: 1000 }
  });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.balanceFormatted, '1 000,00 RUB');
  assert.strictEqual(r.json.wallet.holdings.RUB, 1000);

  // 11. validation errors
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
    body: { recipient: '222', asset: 'DOGE', amount: 1 }
  });
  assert.strictEqual(r.status, 400);
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
    body: { recipient: '222', asset: 'USD', amount: 0 }
  });
  assert.strictEqual(r.status, 400);
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
    body: { recipient: '999999', asset: 'USD', amount: 1 }
  });
  assert.strictEqual(r.status, 200, 'numeric ID should create stub user');
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
    body: { recipient: '@unknown_user', asset: 'USD', amount: 1 }
  });
  assert.strictEqual(r.status, 404);

  // 12. wallet sync POST (client exchange) keeps history
  const exchangeHistory = [{ icon: 'badgeSwap', title: 'Обмен BTC → USD', sub: '−0,5000 BTC', delta: 'out', time: 'сегодня, 10:00' }];
  r = await request('POST', '/api/state', {
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': bobInit },
    body: { wallet: { holdings: { BTC: 0.5, ETH: 0, TON: 0, USDT: 0, USD: 100, RUB: 0 }, history: exchangeHistory, hidden: false, notifications: true } }
  });
  assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(r.json.wallet.holdings.USD, 100);
  assert.strictEqual(r.json.wallet.history[0].title, 'Обмен BTC → USD');

  // 13. admin issues again to Bob after his own changes
  r = await request('POST', '/api/admin/issue', {
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': ADMIN_KEY },
    body: { recipient: '@bob_tg', asset: 'USD', amount: 100 }
  });
  assert.strictEqual(r.json.balance, 200);
  assert.ok(r.json.version > 2);
  r = await request('GET', '/api/state', { headers: { 'X-Telegram-Init-Data': bobInit } });
  assert.strictEqual(r.json.wallet.holdings.USD, 200);
  assert.strictEqual(r.json.wallet.history[0].title, 'Выдача средств');

  // 14. static index.html served
  r = await request('GET', '/');
  assert.strictEqual(r.status, 200);
  assert.ok(r.text.indexOf('CryptoPay') > 0);

  console.log('BACKEND VERIFY OK: 14 checks passed');
  process.exit(0);
}

main().catch((e) => { console.error('BACKEND VERIFY FAILED:', e); process.exit(1); });
