'use strict';
/**
 * API tests against a real MySQL server.
 *
 *   TEST_MYSQL_HOST=127.0.0.1 TEST_MYSQL_USER=root TEST_MYSQL_PASSWORD=secret npm run test:api
 *   (TEST_MYSQL_PORT is optional, default 3306)
 *
 * The account needs CREATE/DROP DATABASE: each run creates a throwaway database and drops it at the end.
 * Skipped (not failed) when TEST_MYSQL_HOST is not set.
 */
const T = { host: process.env.TEST_MYSQL_HOST, port: Number(process.env.TEST_MYSQL_PORT) || 3306, user: process.env.TEST_MYSQL_USER || 'root', password: process.env.TEST_MYSQL_PASSWORD || '' };
if (!T.host) {
  console.log('API tests skipped: set TEST_MYSQL_HOST, TEST_MYSQL_USER and TEST_MYSQL_PASSWORD to run them against a real MySQL server.');
  process.exit(0);
}

const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');

const dbName = `ledger_test_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
Object.assign(process.env, {
  MYSQL_HOST: T.host, MYSQL_PORT: String(T.port), MYSQL_USER: T.user, MYSQL_PASSWORD: T.password, MYSQL_DATABASE_NAME: dbName, MODEL_MODE: 'mock',
  // Generous defaults. Individual tests tighten one limit at a time.
  API_PER_MINUTE_PER_IP: '100000', UPLOADS_PER_HOUR_PER_IP: '1000', GUESTS_PER_HOUR_PER_IP: '1000', SIGNUPS_PER_HOUR_PER_IP: '1000',
  LOGIN_ATTEMPTS_PER_15_MIN: '1000', GUEST_DAILY_LINES: '1000', USER_DAILY_LINES: '2000', GLOBAL_DAILY_LINES: '100000',
});
delete process.env.DATABASE_URL; // the app must not depend on a connection URL

let passed = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log('  ok  ' + name); }, (e) => { console.error('FAIL  ' + name + '\n' + e.stack); process.exitCode = 1; throw e; });
const withEnv = async (vars, fn) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

(async () => {
  const admin = await mysql.createConnection({ host: T.host, port: T.port, user: T.user, password: T.password });
  await admin.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  const { app, ready, shutdown } = require('./server');
  const db = require('./db');
  const A = require('./auth');
  const L = require('./limits');
  const M = require('./model');
  await ready;
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const resetLimits = () => [L.minute, L.hour, L.quarter].forEach((l) => l.reset());

  /** A browser: remembers its own cookie. */
  class Client {
    constructor() { this.cookie = ''; }
    async req(method, path, body, headers = {}) {
      const res = await fetch(base + path, {
        method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        headers: { ...(body !== undefined && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}), ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers },
      });
      const setCookie = res.headers.getSetCookie();
      for (const c of setCookie) { const kv = c.split(';')[0]; if (kv.startsWith('ledger_sid=')) this.cookie = kv.endsWith('=') ? '' : kv; }
      const text = await res.text();
      let json; try { json = JSON.parse(text); } catch { json = text; }
      return { status: res.status, json, text, headers: res.headers, setCookie };
    }
    get(p) { return this.req('GET', p); }
    post(p, b = {}) { return this.req('POST', p, b); }
  }
  const csv = (rows) => `Date,Description,Amount\n${rows.map((r) => r.join(',')).join('\n')}\n`;

  try {
    // ------------------------------------------------------------- workspaces and isolation
    await t('first visit creates a private guest workspace with a safe cookie', async () => {
      const a = new Client();
      const r = await a.get('/api/auth/me');
      assert.equal(r.status, 200);
      assert.equal(r.json.guest, true);
      const cookie = r.setCookie.find((c) => c.startsWith('ledger_sid='));
      assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/); assert.match(cookie, /Max-Age=604800/);
      assert.doesNotMatch(cookie, /Secure/, 'Secure must not be set on plain http');
      const r2 = await a.get('/api/auth/me'); // same cookie, no second workspace
      assert.equal(r2.setCookie.length, 0);
      const secure = await a.req('GET', '/api/auth/me', undefined, { 'X-Forwarded-Proto': 'https' });
      assert.ok(secure.status === 200);
    });

    await t('the cookie token is never stored: only its SHA-256 is', async () => {
      const a = new Client(); await a.get('/api/auth/me');
      const token = decodeURIComponent(a.cookie.split('=')[1]);
      const [{ n }] = await db.query('SELECT COUNT(*) n FROM sessions WHERE token_hash=?', [token]);
      assert.equal(n, 0);
      const crypto = require('crypto');
      const [{ n: n2 }] = await db.query('SELECT COUNT(*) n FROM sessions WHERE token_hash=?', [crypto.createHash('sha256').update(token).digest('hex')]);
      assert.equal(n2, 1);
    });

    await t('two visitors never see each other\'s data, and cannot touch it', async () => {
      const a = new Client(), b = new Client();
      const imp = await a.post('/api/sample');
      assert.equal(imp.json.imported, 43);
      assert.equal((await b.get('/api/stats')).json.total, 0);
      assert.equal((await b.get('/api/ledger')).json.length, 0);
      assert.equal((await b.get('/api/entries')).json.length, 0);
      const aEntry = (await a.get('/api/entries?status=review')).json[0];
      const steal = await b.post(`/api/entries/${aEntry.id}/resolve`, { account: '6110', vat: 'SR' });
      assert.equal(steal.status, 404);
      assert.equal((await b.post('/api/reset')).status, 200);
      assert.equal((await a.get('/api/stats')).json.total, 43, 'B resetting must not touch A');
      assert.equal((await b.get('/api/corrections.jsonl')).text, '');
    });

    // ------------------------------------------------------------- ledger behaviour, now per workspace
    await t('import, review, vendor memory and trial balance work end to end on MySQL', async () => {
      const a = new Client();
      const r = await a.post('/api/sample');
      assert.deepEqual([r.json.imported, r.json.posted, r.json.review], [43, 31, 12]);
      assert.equal((await a.get('/api/trial-balance')).json.balanced, true);
      const dup = await a.post('/api/sample');
      assert.deepEqual([dup.json.imported, dup.json.duplicates], [0, 43]);

      const q = (await a.get('/api/entries?status=review')).json;
      const tr = q.find((e) => e.description.startsWith('TRANSFER REF'));
      assert.match((await a.post(`/api/entries/${tr.id}/resolve`, {})).json.error, /Choose a real account/);

      const em = q.filter((e) => /EMARAT/.test(e.description));
      assert.equal(em.length, 3);
      const fix = await a.post(`/api/entries/${em[0].id}/resolve`, { account: '6110', vat: 'SR', counterparty: 'Emarat', remember: true });
      assert.deepEqual([fix.json.remembered, fix.json.alsoPosted], ['EMARAT', 2]);
      assert.equal((await a.get('/api/entries?status=review')).json.filter((e) => /EMARAT/.test(e.description)).length, 0);
      assert.equal((await a.get('/api/trial-balance')).json.balanced, true);
      assert.equal((await a.get('/api/rules')).json.length, 1);
    });

    await t('a wrongly auto-posted vendor is corrected everywhere by one fix, and human-verified lines are protected', async () => {
      const a = new Client();
      const orig = M.complete;
      M.complete = async () => JSON.stringify({ account: '6160', vat: 'NR', counterparty: 'Emarat', needs_review: false });
      let r;
      try { r = await a.post('/api/upload', { csv: csv([['01/11/2026', 'CARD TXN EMARAT*332918', '-148.00'], ['02/11/2026', 'APPLE PAY EMARAT PETROL AJMAN', '-120.50'], ['03/11/2026', 'POS EMARAT SHJ', '-90.00']]) }); } finally { M.complete = orig; }
      assert.equal(r.json.posted, 3);
      const ledger = (await a.get('/api/ledger')).json;
      const fix = await a.post(`/api/entries/${ledger[0].id}/resolve`, { account: '6110', vat: 'SR', counterparty: 'Emarat', remember: true });
      assert.equal(fix.json.alsoCorrected, 2);
      const after = (await a.get('/api/ledger')).json;
      assert.ok(after.length === 3 && after.every((e) => e.account === '6110'));
      assert.equal((await a.get('/api/entries?status=voided')).json.length, 3);
      await a.post(`/api/entries/${after[0].id}/resolve`, { account: '6180', vat: 'SR', counterparty: 'Emarat' }); // a person decides differently
      const again = await a.post(`/api/entries/${after[1].id}/resolve`, { account: '6110', vat: 'SR', counterparty: 'Emarat', remember: true });
      assert.equal(again.json.alsoCorrected, 0);
      assert.ok((await a.get('/api/ledger')).json.some((e) => e.account === '6180'), 'a human-verified line was overwritten');
      assert.equal((await a.get('/api/trial-balance')).json.balanced, true);
    });

    await t('an unreachable model sends lines to review instead of guessing', async () => {
      const a = new Client();
      const orig = M.complete;
      M.complete = async () => { throw new Error('connection refused'); };
      let r; try { r = await a.post('/api/upload', { csv: csv([['01/10/2026', 'POS ENOC', '-210']]) }); } finally { M.complete = orig; }
      assert.equal(r.json.review, 1);
      const [e] = (await a.get('/api/entries?status=review')).json;
      assert.equal(e.source, 'offline'); assert.match(e.reason, /unreachable/);
    });

    await t('Arabic, emoji and quotes survive the round trip (utf8mb4)', async () => {
      const a = new Client();
      const desc = 'POS "مطعم" ZUMA ’ 😀 \'quoted\'';
      await a.post('/api/upload', { csv: `Date,Description,Amount\n05/10/2026,"POS ""مطعم"" ZUMA ’ 😀 'quoted'",-385.00\n` });
      const [e] = (await a.get('/api/entries')).json;
      assert.equal(e.description, desc);
    });

    await t('corrections export contains only your own verified lines, in training format', async () => {
      const a = new Client(), b = new Client();
      await a.post('/api/sample'); await b.post('/api/sample');
      const qa = (await a.get('/api/entries?status=review')).json;
      await a.post(`/api/entries/${qa[0].id}/resolve`, { account: '6110', vat: 'SR', counterparty: 'X' });
      const lines = (await a.get('/api/corrections.jsonl')).text.trim().split('\n').map(JSON.parse);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].messages[2].role, 'assistant');
      assert.equal((await b.get('/api/corrections.jsonl')).text, '');
    });

    await t('reset clears only your workspace and does not refund your daily usage', async () => {
      const a = new Client(), b = new Client();
      await a.post('/api/sample'); await b.post('/api/sample');
      const used = (await a.get('/api/auth/me')).json.limits.used;
      assert.equal(used, 43);
      await a.post('/api/reset');
      assert.equal((await a.get('/api/stats')).json.total, 0);
      assert.equal((await b.get('/api/stats')).json.total, 43);
      assert.equal((await a.get('/api/auth/me')).json.limits.used, 43);
    });

    // ------------------------------------------------------------- accounts
    await t('passwords are hashed with a per-user salt', async () => {
      const h1 = await A.hashPassword('correct horse'), h2 = await A.hashPassword('correct horse');
      assert.notEqual(h1, h2);
      assert.match(h1, /^scrypt1\$/);
      assert.equal(await A.verifyPassword('correct horse', h1), true);
      assert.equal(await A.verifyPassword('wrong horse', h1), false);
    });

    let savedUser;
    await t('"Save my work" turns the guest workspace into an account and keeps its data', async () => {
      const a = new Client();
      await a.post('/api/sample');
      const before = (await a.get('/api/stats')).json;
      const r = await a.post('/api/auth/signup', { email: '  Jane.Doe@Example.com ', password: 'a-long-password' });
      assert.equal(r.status, 200);
      savedUser = { email: 'jane.doe@example.com', password: 'a-long-password' };
      const me = (await a.get('/api/auth/me')).json;
      assert.deepEqual([me.guest, me.email, me.limits.cap], [false, 'jane.doe@example.com', 2000]);
      assert.deepEqual((await a.get('/api/stats')).json, before);
      const [u] = await db.query('SELECT password_hash FROM users WHERE email=?', [savedUser.email]);
      assert.ok(u.password_hash.startsWith('scrypt1$') && !u.password_hash.includes('a-long-password'));
      assert.match(r.setCookie.find((c) => c.startsWith('ledger_sid=')), /Max-Age=2592000/);
    });

    await t('signup rejects bad input, duplicates and double sign-up', async () => {
      const a = new Client();
      assert.equal((await a.post('/api/auth/signup', { email: 'nope', password: 'longenough1' })).status, 400);
      assert.equal((await a.post('/api/auth/signup', { email: 'x@y.co', password: 'short' })).status, 400);
      assert.equal((await a.post('/api/auth/signup', { email: 'x@y.co', password: 'x'.repeat(201) })).status, 400);
      const dup = await a.post('/api/auth/signup', { email: 'JANE.DOE@example.com', password: 'another-pass-1' });
      assert.equal(dup.status, 409);
      assert.equal((await a.post('/api/auth/signup', { email: 'new1@example.com', password: 'another-pass-1' })).status, 200);
      assert.equal((await a.post('/api/auth/signup', { email: 'new2@example.com', password: 'another-pass-1' })).status, 400);
    });

    await t('login from another browser shows the saved data; wrong credentials give one generic error', async () => {
      const b = new Client();
      const bad = await b.post('/api/auth/login', { email: savedUser.email, password: 'wrong-password' });
      const none = await b.post('/api/auth/login', { email: 'ghost@example.com', password: 'wrong-password' });
      assert.equal(bad.status, 401); assert.equal(none.status, 401);
      assert.equal(bad.json.error, none.json.error);
      assert.equal((await b.get('/api/stats')).json.total, 0, 'still an empty guest');
      const ok = await b.post('/api/auth/login', { email: savedUser.email.toUpperCase(), password: savedUser.password });
      assert.equal(ok.status, 200);
      assert.equal((await b.get('/api/stats')).json.total, 43);
      assert.equal((await b.get('/api/auth/me')).json.guest, false);
    });

    await t('logout ends the session; the old cookie stops working', async () => {
      const b = new Client();
      await b.post('/api/auth/login', { email: savedUser.email, password: savedUser.password });
      const oldCookie = b.cookie;
      assert.equal((await b.post('/api/auth/logout')).status, 200);
      assert.equal(b.cookie, '', 'cookie cleared');
      const stale = new Client(); stale.cookie = oldCookie;
      const me = await stale.get('/api/auth/me');
      assert.equal(me.json.guest, true);
      assert.equal((await stale.get('/api/stats')).json.total, 0, 'a stolen old cookie must not reach the account');
    });

    await t('logging in discards an empty guest workspace but keeps one that has data', async () => {
      const guests = async () => (await db.query('SELECT COUNT(*) AS n FROM workspaces WHERE user_id IS NULL'))[0].n;
      const n0 = await guests();
      const empty = new Client(); await empty.get('/api/auth/me');
      assert.equal(await guests(), n0 + 1);
      await empty.post('/api/auth/login', { email: savedUser.email, password: savedUser.password });
      assert.equal(await guests(), n0, 'empty guest workspace should be gone');
      const full = new Client(); await full.post('/api/sample');
      await full.post('/api/auth/login', { email: savedUser.email, password: savedUser.password });
      assert.equal(await guests(), n0 + 1, 'a guest workspace with data is kept until it expires');
    });

    // ------------------------------------------------------------- abuse protection and cost control
    await t('login attempts are throttled per IP and per account', async () => {
      resetLimits();
      await withEnv({ LOGIN_ATTEMPTS_PER_15_MIN: '3' }, async () => {
        const c = new Client();
        for (let i = 0; i < 3; i++) assert.equal((await c.post('/api/auth/login', { email: savedUser.email, password: 'nope-nope-1' })).status, 401);
        const blocked = await c.post('/api/auth/login', { email: savedUser.email, password: savedUser.password });
        assert.equal(blocked.status, 429);
        assert.ok(Number(blocked.headers.get('retry-after')) > 0);
      });
      resetLimits();
    });

    await t('a guest cannot exceed the daily line limit; an account gets a higher one', async () => {
      await withEnv({ GUEST_DAILY_LINES: '50', USER_DAILY_LINES: '2000' }, async () => {
        const a = new Client();
        assert.equal((await a.post('/api/sample')).status, 200);
        const rows = Array.from({ length: 10 }, (_, i) => [`0${(i % 9) + 1}/12/2026`, `EXTRA LINE ${i}`, '-10']);
        const over = await a.post('/api/upload', { csv: csv(rows) });
        assert.equal(over.status, 429);
        assert.match(over.json.error, /Daily limit reached: 43 of 50/);
        assert.match(over.json.error, /Create a free account/);
        assert.equal((await a.get('/api/stats')).json.total, 43, 'a refused upload must import nothing');
        await a.post('/api/auth/signup', { email: 'cap@example.com', password: 'a-long-password' });
        assert.equal((await a.post('/api/upload', { csv: csv(rows) })).status, 200);
      });
    });

    await t('the whole demo has a daily ceiling that protects the GPU bill', async () => {
      const [{ n }] = await db.query('SELECT lines_used n FROM usage_global WHERE usage_day=UTC_DATE()');
      await withEnv({ GLOBAL_DAILY_LINES: String(n + 10) }, async () => {
        const a = new Client();
        const r = await a.post('/api/sample');
        assert.equal(r.status, 503);
        assert.match(r.json.error, /daily capacity/);
        assert.equal((await a.get('/api/stats')).json.total, 0);
      });
    });

    await t('uploads and new sessions are limited per IP', async () => {
      resetLimits();
      await withEnv({ UPLOADS_PER_HOUR_PER_IP: '2' }, async () => {
        const a = new Client();
        assert.equal((await a.post('/api/upload', { csv: csv([['01/01/2026', 'A ONE', '-1']]) })).status, 200);
        assert.equal((await a.post('/api/upload', { csv: csv([['01/01/2026', 'A TWO', '-1']]) })).status, 200);
        assert.equal((await a.post('/api/upload', { csv: csv([['01/01/2026', 'A THREE', '-1']]) })).status, 429);
      });
      resetLimits();
      await withEnv({ GUESTS_PER_HOUR_PER_IP: '2' }, async () => {
        for (let i = 0; i < 2; i++) assert.equal((await new Client().get('/api/auth/me')).status, 200);
        assert.equal((await new Client().get('/api/auth/me')).status, 429);
      });
      resetLimits();
    });

    await t('oversized uploads are refused', async () => {
      await withEnv({ MAX_ROWS: '5' }, async () => {
        const a = new Client();
        const rows = Array.from({ length: 6 }, (_, i) => [`0${i + 1}/01/2026`, `ROW ${i}`, '-1']);
        const r = await a.post('/api/upload', { csv: csv(rows) });
        assert.equal(r.status, 400); assert.match(r.json.error, /Up to 5 lines/);
      });
    });

    await t('cross-site form posts are rejected (JSON only)', async () => {
      const a = new Client();
      const r = await a.req('POST', '/api/reset', 'x=1', { 'Content-Type': 'application/x-www-form-urlencoded' });
      assert.equal(r.status, 415);
      const r2 = await a.req('POST', '/api/reset', '{}', { 'Content-Type': 'text/plain' });
      assert.equal(r2.status, 415);
    });

    await t('invalid ids and unknown routes return clean errors', async () => {
      const a = new Client();
      assert.equal((await a.post('/api/entries/abc/resolve', {})).status, 400);
      assert.equal((await a.get('/api/nope')).status, 404);
      assert.equal((await a.req('POST', '/api/upload', '{bad json', { 'Content-Type': 'application/json' })).status, 400);
    });

    // ------------------------------------------------------------- housekeeping
    await t('cleanup deletes stale guest workspaces and all their data, but never accounts', async () => {
      const guest = new Client(); await guest.post('/api/sample');
      const user = new Client(); await user.post('/api/sample');
      await user.post('/api/auth/signup', { email: 'keeper@example.com', password: 'a-long-password' });
      await db.query(`UPDATE workspaces SET last_seen_at = UTC_TIMESTAMP() - INTERVAL 30 DAY`);
      await db.query(`UPDATE sessions SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 DAY WHERE user_id IS NULL`);
      const [{ e1 }] = await db.query('SELECT COUNT(*) e1 FROM entries');
      const out = await A.cleanup();
      assert.ok(out.guestWorkspacesDeleted >= 1);
      const [{ e2 }] = await db.query('SELECT COUNT(*) e2 FROM entries');
      assert.ok(e2 < e1, 'guest entries should be cascade-deleted');
      assert.equal((await user.get('/api/stats')).json.total, 43, 'the account keeps its data');
      const orphanLines = await db.query('SELECT COUNT(*) n FROM journal_lines l LEFT JOIN entries e ON e.id=l.entry_id WHERE e.id IS NULL');
      assert.equal(orphanLines[0].n, 0);
    });

    await t('a database password full of URL-breaking characters works, because settings are separate variables', async () => {
      const pw = 'p@ss:w/rd#1?%&=+ ü';
      await admin.query(`CREATE USER IF NOT EXISTS 'ledger_special'@'%' IDENTIFIED BY ?`, [pw]).catch(async () => { await admin.query(`CREATE USER IF NOT EXISTS 'ledger_special'@'%' IDENTIFIED BY '${pw.replace(/'/g, "''")}'`); });
      await admin.query(`GRANT ALL ON \`${dbName}\`.* TO 'ledger_special'@'%'`);
      const dbconfig = require('./dbconfig');
      // MySQL 8 users use caching_sha2_password, so a login without TLS needs the public-key option.
      await withEnv({ MYSQL_USER: 'ledger_special', MYSQL_PASSWORD: pw, MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' }, async () => {
        const conn = await mysql.createConnection(dbconfig.connectionConfig());
        const [[row]] = await conn.query('SELECT CURRENT_USER() AS u');
        assert.match(row.u, /^ledger_special@/);
        await conn.end();
      });
      await admin.query(`DROP USER IF EXISTS 'ledger_special'@'%'`);
    });

    await t('connection options and plain-language hints for the errors people actually hit', async () => {
      const dbconfig = require('./dbconfig');
      await withEnv({ MYSQL_SSL: 'true', MYSQL_SSL_REJECT_UNAUTHORIZED: 'false', MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL: 'true' }, async () => {
        const c = dbconfig.connectionConfig();
        assert.deepEqual(c.ssl, { rejectUnauthorized: false }); assert.equal(c.allowPublicKeyRetrieval, true);
      });
      const plain = dbconfig.connectionConfig();
      assert.ok(!('ssl' in plain) && !('allowPublicKeyRetrieval' in plain), 'secure by default');
      assert.match(dbconfig.hintFor(new Error('Server requested authentication using caching_sha2_password, which needs the RSA public key')), /MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true/);
      assert.match(dbconfig.hintFor(new Error('getaddrinfo ENOTFOUND mysql')), /internal host name/);
      assert.match(dbconfig.hintFor(new Error("Access denied for user 'x'@'%' (using password: YES)")), /MYSQL_PASSWORD/);
      assert.match(dbconfig.hintFor(new Error("Access denied for user 'x'@'%' to database 'y'")), /no permission on that database/);
      assert.match(dbconfig.hintFor(new Error("Unknown database 'x'")), /Create it first/);
    });

    await t('missing database settings are named clearly', async () => {
      const dbconfig = require('./dbconfig');
      await withEnv({ MYSQL_HOST: '', MYSQL_DATABASE_NAME: '  ' }, async () => {
        assert.deepEqual(dbconfig.missingVars(), ['MYSQL_HOST', 'MYSQL_DATABASE_NAME']);
      });
      assert.deepEqual(dbconfig.missingVars(), []);
    });

    await t('model status is public, cheap and creates no workspace; mock mode says so', async () => {
      const c = new Client();
      const r = await c.get('/api/model/status');
      assert.equal(r.status, 200);
      assert.equal(r.json.phase, 'mock'); assert.equal(r.json.mode, 'mock');
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.setCookie.length, 0, 'polling status must not create guest workspaces');
      const legacy = await c.get('/api/health');
      assert.deepEqual([legacy.json.mode, legacy.json.up], ['mock', true]);
    });

    await t('waking the model is limited per IP and per day, and only starts a wake-up when it is actually asleep', async () => {
      resetLimits();
      const origStatus = M.status, origWake = M.wake;
      let phase = 'asleep', wakes = 0;
      M.status = () => ({ mode: 'live', phase, name: 'ledger', estimateMs: 135000 });
      M.wake = () => { wakes++; };
      try {
        await withEnv({ MODEL_WAKES_PER_HOUR_PER_IP: '2', MODEL_WAKES_PER_DAY: '100' }, async () => {
          const c = new Client();
          assert.equal((await c.post('/api/model/wake')).status, 200);
          assert.equal((await c.post('/api/model/wake')).status, 200);
          const blocked = await c.post('/api/model/wake');
          assert.equal(blocked.status, 429); assert.match(blocked.json.error, /still start when you upload/);
          assert.equal(wakes, 2);
          phase = 'ready'; // already warm: no wake-up, no limit used, no cost
          assert.equal((await c.post('/api/model/wake')).status, 200);
          phase = 'waking';
          assert.equal((await c.post('/api/model/wake')).status, 200);
          assert.equal(wakes, 2);
        });
        resetLimits(); phase = 'asleep'; wakes = 0;
        await withEnv({ MODEL_WAKES_PER_HOUR_PER_IP: '100', MODEL_WAKES_PER_DAY: '1' }, async () => {
          // the day counter already holds the two wakes above, so the ceiling of 1 is already reached
          const r = await new Client().post('/api/model/wake');
          assert.equal(r.status, 429); assert.match(r.json.error, /as many times as the demo allows today/);
          assert.equal(wakes, 0);
        });
        assert.equal((await new Client().req('POST', '/api/model/wake', 'x=1', { 'Content-Type': 'text/plain' })).status, 415);
      } finally { M.status = origStatus; M.wake = origWake; resetLimits(); }
    });

    // ------------------------------------------------------------- pages
    await t('landing page, app page, fonts and health check are served', async () => {
      const c = new Client();
      const home = await c.get('/');
      assert.match(home.text, /Turn a bank statement into balanced books/);
      assert.equal((home.text.match(/href="\/app#import"/g) || []).length, 3);
      assert.match((await c.get('/app')).text, /id="nav"/);
      assert.equal((await c.get('/fonts/IBMPlexSans-Regular.woff2')).status, 200);
      assert.deepEqual((await c.get('/healthz')).json, { ok: true });
      assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(home.headers.get('x-powered-by'), null);
      assert.equal(home.setCookie.length, 0, 'visiting the landing page must not create a workspace');
    });
  } finally {
    server.close();
    await shutdown();
    await admin.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
    await admin.end();
  }
  console.log(`\n${passed} API tests passed`);
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e && e.message); process.exit(1); });
