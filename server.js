'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const dbconfig = require('./dbconfig');
const envfile = require('./env');

// When started from the command line, read settings from .env (real environment variables always win).
const loadedEnv = require.main === module ? envfile.loadEnvFile(__dirname) : null;
if (loadedEnv && loadedEnv.found) console.log(`Settings loaded from ${loadedEnv.file} (${loadedEnv.defined.length} variables found)`);

const missing = dbconfig.missingVars();
if (missing.length) {
  const msg = [`Missing database settings: ${missing.join(', ')}.`,
    'Set MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD and MYSQL_DATABASE_NAME (MYSQL_PORT is optional, default 3306).',
    ...(loadedEnv ? envfile.explainMissing(__dirname, missing, loadedEnv) : [])].join('\n');
  if (require.main === module) { console.error(msg); process.exit(1); }
  throw new Error(msg);
}
const db = require('./db');
const E = require('./engine');
const M = require('./model');
const A = require('./auth');
const L = require('./limits');
const cfg = require('./config');
const { parseStatement } = require('./csv');
const { HttpError, sqlTime } = A;

const app = express();
app.disable('x-powered-by');
// Behind Dokploy/Traefik the real client IP arrives in X-Forwarded-For. Needed for rate limits and Secure cookies.
app.set('trust proxy', process.env.TRUST_PROXY === '0' ? false : Number(process.env.TRUST_PROXY) || 1);
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/app', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'app.html')));
app.get('/healthz', async (_req, res) => {
  try { await db.query('SELECT 1'); res.json({ ok: true }); } catch { res.status(503).json({ ok: false }); }
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const api = express.Router();
app.use('/api', api);

// Every API call: JSON-only POSTs (blocks cross-site form posts) and a per-IP request limit.
api.use((req, _res, next) => {
  try {
    if (req.method === 'POST' && !req.is('application/json')) throw new HttpError(415, 'Requests must be sent as JSON.');
    L.enforce(L.minute, `api:${req.ip}`, cfg.apiPerMinutePerIp(), 'Too many requests. Please slow down a little.');
    next();
  } catch (e) { next(e); }
});

const utcDay = () => new Date().toISOString().slice(0, 10);

// ------------------------------------------------------------------ public routes (no workspace needed)
api.get('/health', (_req, res) => { const s = M.status(); res.json({ mode: s.mode, up: s.phase === 'ready' || s.phase === 'mock', name: s.name }); });

// Live model status for the UI. Reads memory only, so polling it never wakes or keeps awake the GPU.
api.get('/model/status', (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json(M.status()); });

// Starts waking the model in the background. Limited per IP and per day because a cold start costs GPU time.
const wakeDay = { day: '', n: 0 };
api.post('/model/wake', (req, res, next) => {
  try {
    const phase = M.status().phase;
    if (phase === 'asleep' || phase === 'failed') {
      if (wakeDay.day !== utcDay()) { wakeDay.day = utcDay(); wakeDay.n = 0; }
      if (wakeDay.n >= cfg.modelWakesPerDay()) throw new HttpError(429, 'The model has been woken as many times as the demo allows today. It will still start when you upload.');
      L.enforce(L.hour, `wake:${req.ip}`, cfg.modelWakesPerHourPerIp(), 'You have started the model several times this hour. It will still start when you upload.');
      wakeDay.n++;
      M.wake();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(M.status());
  } catch (e) { next(e); }
});
api.get('/coa', (_req, res) => res.json({
  accounts: E.COA.accounts.map((a) => ({ code: a.code, name: a.name, type: a.type, dirs: a.dirs || [], system: !!a.system })),
  vatCodes: E.VAT_CODES,
}));
api.get('/results', (_req, res) => res.json(JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'eval_results.json'), 'utf8'))));

// ------------------------------------------------------------------ everything below belongs to a workspace
api.use(A.attachWorkspace);

const usedToday = async (ws) => ((await db.one('SELECT lines_used n FROM usage_daily WHERE workspace_id=? AND usage_day=?', [ws, utcDay()])) || { n: 0 }).n;

async function me(req) {
  const cap = req.ctx.guest ? cfg.guestDailyLines() : cfg.userDailyLines();
  return { guest: req.ctx.guest, email: req.ctx.email, limits: { used: await usedToday(req.ctx.workspaceId), cap, guestTtlDays: cfg.guestTtlDays(), userCap: cfg.userDailyLines() } };
}

/** Reserve model capacity for n lines or refuse. Protects the GPU bill. */
async function reserveLines(req, n) {
  const ws = req.ctx.workspaceId;
  const cap = req.ctx.guest ? cfg.guestDailyLines() : cfg.userDailyLines();
  const used = await usedToday(ws);
  if (used + n > cap) {
    throw new HttpError(429, `Daily limit reached: ${used} of ${cap} lines used today and this file needs ${n} more.` +
      `${req.ctx.guest ? ` Create a free account to raise the limit to ${cfg.userDailyLines()} lines a day.` : ''} Limits reset at midnight UTC.`);
  }
  const g = (await db.one('SELECT lines_used n FROM usage_global WHERE usage_day=?', [utcDay()])) || { n: 0 };
  if (g.n + n > cfg.globalDailyLines()) throw new HttpError(503, 'The demo has reached its daily capacity. Please come back tomorrow.');
  await db.query('INSERT INTO usage_daily(workspace_id, usage_day, lines_used) VALUES (?,?,?) ON DUPLICATE KEY UPDATE lines_used = lines_used + ?', [ws, utcDay(), n, n]);
  await db.query('INSERT INTO usage_global(usage_day, lines_used) VALUES (?,?) ON DUPLICATE KEY UPDATE lines_used = lines_used + ?', [utcDay(), n, n]);
}

// ------------------------------------------------------------------ accounts
api.get('/auth/me', wrap(async (req, res) => res.json(await me(req))));

api.post('/auth/signup', wrap(async (req, res) => {
  L.enforce(L.hour, `signup:${req.ip}`, cfg.signupsPerHourPerIp(), 'Too many sign-ups from your network. Please try again later.');
  const { email } = await A.signup(req, res, req.body && req.body.email, req.body && req.body.password);
  res.json({ ok: true, email });
}));

api.post('/auth/login', wrap(async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  L.enforce(L.quarter, `login-ip:${req.ip}`, cfg.loginAttemptsPer15Min(), 'Too many login attempts. Please wait a few minutes.');
  L.enforce(L.quarter, `login-email:${email}`, cfg.loginAttemptsPer15Min(), 'Too many login attempts for this account. Please wait a few minutes.');
  const out = await A.login(req, res, email, req.body && req.body.password);
  res.json({ ok: true, email: out.email });
}));

api.post('/auth/logout', wrap(async (req, res) => { await A.logout(req, res); res.json({ ok: true }); }));

// ------------------------------------------------------------------ helpers
const audit = (conn, ws, actor, action, entryId, detail) =>
  db.query('INSERT INTO audit_log(workspace_id, ts, actor, action, entry_id, detail) VALUES (?,?,?,?,?,?)',
    [ws, sqlTime(), actor, action, entryId || null, detail ? String(detail).slice(0, 300) : null], conn);

async function insertLines(conn, entryId, cents, c) {
  for (const l of E.postLines(cents, c)) await db.query('INSERT INTO journal_lines(entry_id, account, debit, credit) VALUES (?,?,?,?)', [entryId, l.account, l.debit, l.credit], conn);
}

async function serializeMany(rows, conn) {
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.id)).join(',');
  const lines = await db.query(`SELECT entry_id, account, debit, credit FROM journal_lines WHERE entry_id IN (${ids}) ORDER BY id`, [], conn);
  const byEntry = new Map();
  for (const l of lines) { if (!byEntry.has(l.entry_id)) byEntry.set(l.entry_id, []); byEntry.get(l.entry_id).push({ account: l.account, name: E.ACCOUNTS[l.account].name, debit: l.debit, credit: l.credit }); }
  return rows.map((r) => ({
    id: r.id, date: r.entry_date, description: r.description, cents: r.cents, status: r.status, source: r.source,
    account: r.account, accountName: E.ACCOUNTS[r.account].name, vat: r.vat, counterparty: r.counterparty,
    predAccount: r.pred_account, predVat: r.pred_vat, reason: r.reason, parentId: r.parent_id, lines: byEntry.get(r.id) || [],
  }));
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

const suspense = (source, reason) => ({ source, account: E.SUSPENSE, vat: 'OOS', counterparty: '', needsReview: true, reason, pred: { account: E.SUSPENSE, vat: 'OOS' } });
const mapRule = (r) => ({ id: r.id, key: r.vendor_key, dir: r.direction, account: r.account, vat: r.vat, counterparty: r.counterparty });

/** Vendor memory first, then the model. Anything doubtful becomes a review item, never a silent post. */
async function classify(txn, rules) {
  const t = { date: txn.date, description: txn.description, amount: txn.cents / 100 };
  const rule = E.findRule(rules, t);
  if (rule) return { source: 'rule', account: rule.account, vat: rule.vat, counterparty: rule.counterparty, needsReview: false, reason: null, ruleId: rule.id, pred: { account: rule.account, vat: rule.vat } };
  const src = M.MODE === 'live' ? 'model' : 'mock';
  let text;
  try { text = await M.complete(t); } catch (e) { return suspense('offline', `model unreachable (${e.message})`); }
  const { obj, err } = E.parseOutput(text);
  const errs = err ? [err] : E.validateClassification(obj, t);
  if (errs.length) return suspense(src, `invalid model output: ${errs.join('; ')}`);
  let needsReview = obj.needs_review;
  const reasons = [];
  if (needsReview) reasons.push('model not confident');
  if (E.incomeOnExpense(obj, t)) { needsReview = true; reasons.push('money in on an expense account, not described as a refund'); }
  return { source: src, account: String(obj.account), vat: obj.vat, counterparty: String(obj.counterparty || '').slice(0, 80), needsReview, reason: reasons.join('; ') || null, pred: { account: String(obj.account), vat: obj.vat } };
}

async function insertEntry(conn, ws, txn, cls, batch) {
  const ts = sqlTime();
  const r = await db.query(`INSERT INTO entries(workspace_id,batch,entry_date,description,cents,status,source,account,vat,counterparty,pred_account,pred_vat,reason,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  [ws, batch, txn.date, txn.description, txn.cents, cls.needsReview ? 'review' : 'posted', cls.source, cls.account, cls.vat, cls.counterparty,
    cls.pred.account, cls.pred.vat, cls.reason ? cls.reason.slice(0, 300) : null, ts, ts], conn);
  await insertLines(conn, r.insertId, txn.cents, cls);
  return r.insertId;
}

/** Turn a review/posted entry into a final posted entry. Posted entries are never edited: they are voided and replaced. */
async function resolveEntry(conn, ws, entry, final, actor) {
  if (entry.status === 'voided') throw new HttpError(400, 'Entry was already voided');
  if (final.account === E.SUSPENSE) throw new HttpError(400, 'Choose a real account: Suspense is not a final answer');
  if (!E.ACCOUNTS[final.account] || E.ACCOUNTS[final.account].system) throw new HttpError(400, 'Invalid account');
  const errs = E.validateClassification({ ...final, needs_review: false }, { date: entry.entry_date, description: entry.description, amount: entry.cents / 100 });
  if (errs.length) throw new HttpError(400, errs.join('; '));

  const changedFromCurrent = final.account !== entry.account || final.vat !== entry.vat;
  const changedFromModel = final.account !== entry.pred_account || final.vat !== entry.pred_vat;
  const ts = sqlTime();
  let id = entry.id;

  if (entry.status === 'review') {
    await db.query(`UPDATE entries SET status='posted', source=?, account=?, vat=?, counterparty=?, reason=NULL, updated_at=? WHERE id=? AND workspace_id=?`,
      [actor === 'rule' ? 'rule' : 'human', final.account, final.vat, final.counterparty, ts, entry.id, ws], conn);
    await db.query('DELETE FROM journal_lines WHERE entry_id=?', [entry.id], conn);
    await insertLines(conn, entry.id, entry.cents, final);
  } else {
    if (!changedFromCurrent && final.counterparty === entry.counterparty) return { id, noop: true };
    await db.query(`UPDATE entries SET status='voided', updated_at=? WHERE id=? AND workspace_id=?`, [ts, entry.id, ws], conn);
    const r = await db.query(`INSERT INTO entries(workspace_id,batch,entry_date,description,cents,status,source,account,vat,counterparty,pred_account,pred_vat,parent_id,created_at,updated_at)
      VALUES (?,?,?,?,?,'posted',?,?,?,?,?,?,?,?,?)`,
    [ws, entry.batch, entry.entry_date, entry.description, entry.cents, actor === 'rule' ? 'rule' : 'human', final.account, final.vat, final.counterparty, entry.pred_account, entry.pred_vat, entry.id, ts, ts], conn);
    id = r.insertId;
    await insertLines(conn, id, entry.cents, final);
  }
  if (actor === 'human') {
    await db.query(`INSERT INTO corrections(workspace_id,entry_id,entry_date,description,cents,pred_account,pred_vat,final_account,final_vat,final_counterparty,changed,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [ws, id, entry.entry_date, entry.description, entry.cents, entry.pred_account, entry.pred_vat, final.account, final.vat, final.counterparty, changedFromModel ? 1 : 0, ts], conn);
  }
  await audit(conn, ws, actor, entry.status === 'review' ? 'post' : 'correct', id, `${entry.account}/${entry.vat} -> ${final.account}/${final.vat}`);
  return { id, noop: false };
}

// ------------------------------------------------------------------ import
async function importStatement(req, csv) {
  const ws = req.ctx.workspaceId;
  const { txns, errors } = parseStatement(csv);
  if (!txns.length) return { imported: 0, duplicates: 0, posted: 0, review: 0, errors };
  const max = cfg.maxRowsPerUpload();
  if (txns.length > max) throw new HttpError(400, `Up to ${max} lines per upload in this demo (this file has ${txns.length}).`);
  txns.forEach((t) => { t.description = t.description.slice(0, 500); });

  const existing = await db.query(`SELECT entry_date, description, cents FROM entries WHERE workspace_id=? AND status<>'voided'`, [ws]);
  const seen = new Set(existing.map((r) => `${r.entry_date}|${r.description}|${r.cents}`));
  const fresh = txns.filter((t) => !seen.has(`${t.date}|${t.description}|${t.cents}`));
  const duplicates = txns.length - fresh.length;
  if (!fresh.length) return { imported: 0, duplicates, posted: 0, review: 0, errors };

  await reserveLines(req, fresh.length);
  const rules = (await db.query('SELECT * FROM vendor_rules WHERE workspace_id=?', [ws])).map(mapRule);
  const results = await pool(fresh, 8, (t) => classify(t, rules)); // slow part: runs without holding a DB transaction
  const batch = `b${Date.now()}`;
  let posted = 0, review = 0;
  await db.tx(async (conn) => {
    for (let i = 0; i < fresh.length; i++) {
      const id = await insertEntry(conn, ws, fresh[i], results[i], batch);
      if (results[i].needsReview) review++; else posted++;
      if (results[i].ruleId) await db.query('UPDATE vendor_rules SET hits=hits+1 WHERE id=? AND workspace_id=?', [results[i].ruleId, ws], conn);
      await audit(conn, ws, results[i].source, results[i].needsReview ? 'propose' : 'auto-post', id, `${results[i].account}/${results[i].vat}`);
    }
  });
  return { imported: fresh.length, duplicates, posted, review, errors };
}

const uploadGuard = (req) => L.enforce(L.hour, `upload:${req.ip}`, cfg.uploadsPerHourPerIp(), 'Too many uploads from your network this hour. Please try again later.');

api.post('/upload', wrap(async (req, res) => {
  const csv = req.body && req.body.csv;
  if (!csv || typeof csv !== 'string') throw new HttpError(400, 'No CSV content received');
  uploadGuard(req);
  res.json(await importStatement(req, csv));
}));

api.post('/sample', wrap(async (req, res) => {
  uploadGuard(req);
  res.json(await importStatement(req, fs.readFileSync(path.join(__dirname, 'data', 'sample_statement.csv'), 'utf8')));
}));

// ------------------------------------------------------------------ read endpoints (always scoped to the visitor's workspace)
api.get('/entries', wrap(async (req, res) => {
  const ws = req.ctx.workspaceId;
  const status = ['posted', 'review', 'voided'].includes(req.query.status) ? req.query.status : null;
  const rows = status
    ? await db.query('SELECT * FROM entries WHERE workspace_id=? AND status=? ORDER BY entry_date, id', [ws, status])
    : await db.query(`SELECT * FROM entries WHERE workspace_id=? AND status<>'voided' ORDER BY entry_date, id`, [ws]);
  res.json(await serializeMany(rows));
}));

api.get('/ledger', wrap(async (req, res) => {
  const rows = await db.query(`SELECT * FROM entries WHERE workspace_id=? AND status='posted' ORDER BY entry_date, id`, [req.ctx.workspaceId]);
  res.json(await serializeMany(rows));
}));

api.get('/trial-balance', wrap(async (req, res) => {
  const rows = await db.query(`SELECT l.account, CAST(SUM(l.debit) AS SIGNED) d, CAST(SUM(l.credit) AS SIGNED) c
      FROM journal_lines l JOIN entries e ON e.id = l.entry_id
     WHERE e.workspace_id=? AND e.status='posted' GROUP BY l.account ORDER BY l.account`, [req.ctx.workspaceId]);
  const out = rows.map((r) => ({ account: r.account, name: E.ACCOUNTS[r.account].name, debit: Math.max(r.d - r.c, 0), credit: Math.max(r.c - r.d, 0) }));
  const dr = out.reduce((s, r) => s + r.debit, 0), cr = out.reduce((s, r) => s + r.credit, 0);
  res.json({ rows: out, totalDebit: dr, totalCredit: cr, balanced: dr === cr });
}));

api.get('/stats', wrap(async (req, res) => {
  const ws = req.ctx.workspaceId;
  const n = async (sql) => (await db.one(sql, [ws])).n;
  const posted = await n(`SELECT COUNT(*) n FROM entries WHERE workspace_id=? AND status='posted'`);
  const review = await n(`SELECT COUNT(*) n FROM entries WHERE workspace_id=? AND status='review'`);
  const autoPosted = await n(`SELECT COUNT(*) n FROM entries WHERE workspace_id=? AND status='posted' AND source IN ('model','mock','rule')`);
  res.json({
    total: posted + review, posted, review, autoPosted, humanPosted: posted - autoPosted,
    corrections: await n('SELECT COUNT(*) n FROM corrections WHERE workspace_id=? AND changed=1'),
    verified: await n('SELECT COUNT(*) n FROM corrections WHERE workspace_id=?'),
    rules: await n('SELECT COUNT(*) n FROM vendor_rules WHERE workspace_id=?'),
  });
}));

api.get('/rules', wrap(async (req, res) => res.json(await db.query(
  'SELECT vendor_key AS `key`, direction AS dir, account, vat, counterparty, hits FROM vendor_rules WHERE workspace_id=? ORDER BY id DESC', [req.ctx.workspaceId]))));
api.get('/audit', wrap(async (req, res) => res.json(await db.query('SELECT id, ts, actor, action, entry_id, detail FROM audit_log WHERE workspace_id=? ORDER BY id DESC LIMIT 200', [req.ctx.workspaceId]))));

// ------------------------------------------------------------------ review / correct
api.post('/entries/:id/resolve', wrap(async (req, res) => {
  const ws = req.ctx.workspaceId;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'Invalid entry');
  const b = req.body || {};

  const out = await db.tx(async (conn) => {
    const entry = await db.one('SELECT * FROM entries WHERE id=? AND workspace_id=? FOR UPDATE', [id, ws], conn);
    if (!entry) throw new HttpError(404, 'Entry not found');
    const final = {
      account: String(b.account || entry.account),
      vat: String(b.vat || entry.vat),
      counterparty: b.counterparty != null ? String(b.counterparty).slice(0, 80) : entry.counterparty,
    };
    await resolveEntry(conn, ws, entry, final, 'human');

    let remembered = null, alsoPosted = 0, alsoCorrected = 0;
    if (b.remember) {
      const key = E.ruleKey(entry.description);
      if (key && key.length <= 190) {
        const dir = entry.cents > 0 ? 'in' : 'out';
        await db.query(`INSERT INTO vendor_rules(workspace_id, vendor_key, direction, account, vat, counterparty, created_at) VALUES (?,?,?,?,?,?,?)
          ON DUPLICATE KEY UPDATE account=?, vat=?, counterparty=?`,
        [ws, key, dir, final.account, final.vat, final.counterparty, sqlTime(), final.account, final.vat, final.counterparty], conn);
        remembered = key;
        const rule = mapRule(await db.one('SELECT * FROM vendor_rules WHERE workspace_id=? AND vendor_key=? AND direction=?', [ws, key, dir], conn));
        // Waiting lines get posted; lines the model auto-posted (never verified by a person) get corrected. Human-confirmed lines are left alone.
        const others = await db.query(`SELECT * FROM entries WHERE workspace_id=? AND id<>? AND (status='review' OR (status='posted' AND source IN ('model','mock','rule')))`, [ws, entry.id], conn);
        for (const r of others) {
          if (!E.findRule([rule], { description: r.description, amount: r.cents / 100 })) continue;
          try {
            const o = await resolveEntry(conn, ws, r, { account: rule.account, vat: rule.vat, counterparty: rule.counterparty }, 'rule');
            if (!o.noop) { if (r.status === 'review') alsoPosted++; else alsoCorrected++; }
          } catch (e) { if (!(e instanceof HttpError)) throw e; /* not valid for this line: leave it */ }
        }
        await db.query('UPDATE vendor_rules SET hits=hits+? WHERE id=?', [alsoPosted + alsoCorrected, rule.id], conn);
        await audit(conn, ws, 'human', 'remember-vendor', entry.id, `${key} (${dir}) -> ${final.account}/${final.vat}`);
      }
    }
    return { remembered, alsoPosted, alsoCorrected, rememberSkipped: !!b.remember && !remembered };
  });
  res.json({ ok: true, ...out });
}));

/** Human-verified lines in the exact training format, ready to append to train.jsonl for the next fine-tune. */
api.get('/corrections.jsonl', wrap(async (req, res) => {
  const rows = await db.query('SELECT * FROM corrections WHERE workspace_id=? ORDER BY id', [req.ctx.workspaceId]);
  const lines = rows.map((r) => JSON.stringify({ messages: E.buildMessages(
    { date: r.entry_date, description: r.description, amount: r.cents / 100 },
    { account: r.final_account, vat: r.final_vat, counterparty: r.final_counterparty, needs_review: false }) }));
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Content-Disposition', 'attachment; filename="corrections.jsonl"');
  res.send(lines.join('\n') + (lines.length ? '\n' : ''));
}));

/** Clears this visitor's workspace only. Usage counters are kept so resetting cannot be used to dodge daily limits. */
api.post('/reset', wrap(async (req, res) => {
  const ws = req.ctx.workspaceId;
  await db.tx(async (conn) => {
    for (const t of ['entries', 'vendor_rules', 'corrections', 'audit_log']) await db.query(`DELETE FROM ${t} WHERE workspace_id=?`, [ws], conn);
  });
  res.json({ ok: true });
}));

// ------------------------------------------------------------------ errors
api.use((_req, _res, next) => next(new HttpError(404, 'Not found')));
app.use((err, _req, res, _next) => {
  // Errors we raise on purpose (HttpError, rate limits, body-parser) carry a status and a message that is safe to show.
  // Anything else is a bug or a database problem: log it, and tell the visitor nothing sensitive.
  const deliberate = Number.isInteger(err.status);
  const status = deliberate ? err.status : 500;
  if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
  if (!deliberate) console.error(err);
  res.status(status).json({ error: deliberate ? err.message || 'Request failed' : 'Server error. Please try again.' });
});

// ------------------------------------------------------------------ boot
const PORT = process.env.PORT || 3000;
// Tables are created on start. Set MYSQL_AUTO_MIGRATE=false if you load schema.sql yourself and the app's
// database user only has SELECT/INSERT/UPDATE/DELETE.
const autoMigrate = !/^(0|false|no|off)$/i.test(String(process.env.MYSQL_AUTO_MIGRATE || '').trim());
const ready = (autoMigrate ? db.migrate() : Promise.resolve()).then(() => A.cleanup());

if (require.main === module) {
  ready.then(() => {
    const server = app.listen(PORT, () => console.log(`Ledger AI on http://localhost:${PORT}  (model: ${M.MODE}${M.MODE === 'mock' ? ', NOT the fine-tuned model' : ''})`));
    const timer = setInterval(() => A.cleanup().catch((e) => console.error('cleanup failed:', e.message)), 6 * 60 * 60 * 1000);
    timer.unref();
    const stop = () => { clearInterval(timer); server.close(() => db.close().finally(() => process.exit(0))); setTimeout(() => process.exit(0), 8000).unref(); };
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
  }).catch((e) => {
    const hint = dbconfig.hintFor(e);
    console.error(`Could not start: ${e.message}\nTried to connect as ${dbconfig.describe()}.${hint ? `\nHint: ${hint}` : ''}`);
    process.exit(1);
  });
}
module.exports = { app, ready, shutdown: db.close };
