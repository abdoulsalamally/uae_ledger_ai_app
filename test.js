'use strict';
// Run with: npm test   (uses a temporary database and the mock classifier; no GPU needed)
process.env.DB_PATH = require('path').join(require('os').tmpdir(), `ledger-test-${Date.now()}.db`);
process.env.MODEL_MODE = 'mock';
const assert = require('node:assert/strict');
const E = require('./engine');
const { parseStatement, parseDate, parseAmount } = require('./csv');

let passed = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log('  ok  ' + name); }, (e) => { console.error('FAIL  ' + name + '\n' + e.stack); process.exit(1); });

(async () => {
  await t('user prompt matches Python json.dumps format exactly', () => {
    assert.equal(E.userPrompt({ date: '2025-04-24', description: 'PURCHASE STARBUCKS DIFC RAS AL KHAIMAH XXXX0479', amount: -961.05 }),
      '{"date": "2025-04-24", "description": "PURCHASE STARBUCKS DIFC RAS AL KHAIMAH XXXX0479", "amount": -961.05, "currency": "AED"}');
    assert.equal(E.userPrompt({ date: '2025-01-02', description: 'X', amount: -953 }), '{"date": "2025-01-02", "description": "X", "amount": -953.0, "currency": "AED"}');
    assert.equal(E.labelJson({ account: '6160', vat: 'NR', counterparty: 'Starbucks', needs_review: false }),
      '{"account": "6160", "vat": "NR", "counterparty": "Starbucks", "needs_review": false}');
  });

  await t('SAR 210.00 fuel splits into 200.00 + 10.00 VAT and balances', () => {
    const l = E.postLines(-21000, { account: '6110', vat: 'SR' });
    assert.deepEqual(l, [{ account: '6110', debit: 20000, credit: 0 }, { account: '1210', debit: 1000, credit: 0 }, { account: '1010', debit: 0, credit: 21000 }]);
  });

  await t('sales receipt books output VAT', () => {
    const l = E.postLines(105000, { account: '4000', vat: 'SR' });
    assert.deepEqual(l, [{ account: '1010', debit: 105000, credit: 0 }, { account: '4000', debit: 0, credit: 100000 }, { account: '2200', debit: 0, credit: 5000 }]);
  });

  await t('every entry balances for 20,000 random amounts and all VAT codes', () => {
    for (let i = 0; i < 20000; i++) {
      const cents = (Math.floor(Math.random() * 9_000_000) + 1) * (Math.random() < 0.5 ? -1 : 1);
      const dir = cents > 0 ? 'in' : 'out';
      const acct = E.PREDICTABLE.find((c, k) => k === i % E.PREDICTABLE.length && E.ACCOUNTS[c].dirs.includes(dir)) || (dir === 'in' ? '4000' : '6110');
      for (const vat of Object.keys(E.VAT_CODES)) E.postLines(cents, { account: acct, vat });
    }
  });

  await t('validation rejects wrong direction, system accounts and unsure suspense', () => {
    const out = { description: 'x', amount: -10 };
    assert.ok(E.validateClassification({ account: '4000', vat: 'SR', counterparty: '', needs_review: false }, out).length);
    assert.ok(E.validateClassification({ account: '1210', vat: 'SR', counterparty: '', needs_review: false }, out).length);
    assert.ok(E.validateClassification({ account: '9999', vat: 'OOS', counterparty: '', needs_review: false }, out).length);
    assert.equal(E.validateClassification({ account: '6110', vat: 'SR', counterparty: 'ENOC', needs_review: false }, out).length, 0);
  });

  await t('parseOutput handles fenced and malformed output', () => {
    assert.equal(E.parseOutput('```json\n{"account":"6110"}\n```').obj.account, '6110');
    assert.ok(E.parseOutput('no json here').err);
    assert.ok(E.parseOutput('{bad json}').err);
  });

  await t('money in on an expense account is flagged unless it is a refund', () => {
    const c = { account: '6140', vat: 'SR' };
    assert.equal(E.incomeOnExpense(c, { description: 'TABBY SETTLEMENT 1', amount: 100 }), true);
    assert.equal(E.incomeOnExpense(c, { description: 'AMAZON AE REFUND', amount: 100 }), false);
    assert.equal(E.incomeOnExpense(c, { description: 'AMAZON', amount: -100 }), false);
  });

  await t('vendor normalisation collapses different bank formats to one key', () => {
    for (const d of ['APPLE PAY EMARAT SHJ', 'CARD TXN EMARAT*861706', 'PURCHASE EMARAT RAS AL KHAIMAH XXXX6372', 'DEBIT CARD XXXX9271 EMARAT RAS AL KHAIMAH', 'POS 2201 EMARAT PETROL SHARJAH'.replace(' PETROL', '')])
      assert.equal(E.normalizeVendor(d), 'EMARAT', d);
    assert.equal(E.normalizeVendor('NOON.COM*12075 DUBAI'), 'NOON.COM');
    assert.equal(E.normalizeVendor('SMART PAY SEWA 73420'), 'SEWA');
    assert.equal(E.normalizeVendor('APPLE STORE DUBAI MALL'), 'APPLE STORE MALL');
  });

  await t('generic descriptions are never remembered; specific ones are', () => {
    assert.equal(E.ruleKey('TRANSFER REF 884210'), null);
    assert.equal(E.ruleKey('CASH DEP 12345'), null);
    assert.equal(E.ruleKey('TABBY SETTLEMENT 460158'), 'TABBY SETTLEMENT');
  });

  await t('rules respect money direction and prefer the longest key', () => {
    const rules = [{ key: 'AMAZON.AE', dir: 'out', account: '6140' }, { key: 'AMAZON.AE REFUND', dir: 'in', account: '6140' }, { key: 'AMAZON.AE', dir: 'in', account: '4000' }];
    assert.equal(E.findRule(rules, { description: 'AMAZON.AE REFUND 12', amount: 20 }).key, 'AMAZON.AE REFUND');
    assert.equal(E.findRule(rules, { description: 'AMAZON.AE', amount: -20 }).dir, 'out');
  });

  await t('csv: Amount column, day-first dates, thousands separators, junk rows', () => {
    const r = parseStatement('Date,Description,Amount\n03/10/2026,POS ENOC,"-1,210.50"\n04/10/2026,SALES,2000\nbad,x,1\n05/10/2026,ZERO,0\n');
    assert.deepEqual(r.txns.map((x) => [x.date, x.cents]), [['2026-10-03', -121050], ['2026-10-04', 200000]]);
    assert.equal(r.errors.length, 2);
  });

  await t('csv: Debit/Credit columns, BOM, other date styles', () => {
    const r = parseStatement('\uFEFFTransaction Date,Narration,Debit,Credit,Balance\n3 Oct 2026,RENT,"4,000.00",,1000\n2026-10-04,PAYMENT IN,,250.75,1250.75\n');
    assert.deepEqual(r.txns.map((x) => x.cents), [-400000, 25075]);
    assert.equal(parseDate('31-12-26'), '2026-12-31');
    assert.equal(parseAmount('(45.50)'), -4550);
  });

  await t('csv: missing columns gives a clear error', () => {
    assert.match(parseStatement('a,b\n1,2').errors[0].msg, /Need columns/);
  });

  // ------------------------------------------------------------- full API flow
  const app = require('./server');
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, body) => (await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();

  await t('api: sample import auto-posts known lines and queues unknown ones; books balance', async () => {
    const r = await call('/api/sample', {});
    assert.equal(r.imported, 43);
    assert.ok(r.posted > 20 && r.review > 8, JSON.stringify(r));
    const tb = await call('/api/trial-balance');
    assert.equal(tb.balanced, true);
    assert.ok(tb.totalDebit > 0);
    const dup = await call('/api/sample', {});
    assert.equal(dup.imported, 0);
    assert.equal(dup.duplicates, 43);
  });

  await t('api: ambiguous TRANSFER line cannot be posted without choosing an account', async () => {
    const q = await call('/api/entries?status=review');
    const tr = q.find((e) => e.description.startsWith('TRANSFER REF'));
    assert.ok(tr && tr.account === '9999');
    const bad = await call(`/api/entries/${tr.id}/resolve`, {});
    assert.match(bad.error, /Choose a real account/);
  });

  await t('api: fixing one EMARAT line remembers the vendor and posts the other EMARAT lines', async () => {
    const q = await call('/api/entries?status=review');
    const em = q.filter((e) => /EMARAT/.test(e.description));
    assert.equal(em.length, 3);
    const r = await call(`/api/entries/${em[0].id}/resolve`, { account: '6110', vat: 'SR', counterparty: 'Emarat', remember: true });
    assert.equal(r.remembered, 'EMARAT');
    assert.equal(r.alsoPosted, 2);
    const left = (await call('/api/entries?status=review')).filter((e) => /EMARAT/.test(e.description));
    assert.equal(left.length, 0);
  });

  await t('api: money-in refund on expense account posts; Tabby income is queued, then remembered', async () => {
    const q = await call('/api/entries?status=review');
    const tabby = q.filter((e) => /TABBY/.test(e.description));
    assert.equal(tabby.length, 2);
    await call(`/api/entries/${tabby[0].id}/resolve`, { account: '4000', vat: 'SR', counterparty: 'Tabby', remember: true });
    const stats = await call('/api/stats');
    assert.ok(stats.rules >= 2);
  });

  await t('api: correcting a posted entry voids and replaces it (never edits history)', async () => {
    const ledger = await call('/api/ledger');
    const enoc = ledger.find((e) => /ENOC/.test(e.description));
    const before = (await call('/api/entries?status=voided')).length;
    const r = await call(`/api/entries/${enoc.id}/resolve`, { account: '6180', vat: 'SR', counterparty: 'ENOC' });
    assert.equal(r.ok, true);
    assert.equal((await call('/api/entries?status=voided')).length, before + 1);
    assert.equal((await call('/api/trial-balance')).balanced, true);
  });

  await t('api: training export is valid JSONL in the training format', async () => {
    const txt = await (await fetch(base + '/api/corrections.jsonl')).text();
    const lines = txt.trim().split('\n').map(JSON.parse);
    assert.equal(lines.length, 3); // only human decisions, not rule auto-posts
    assert.equal(lines[0].messages[0].role, 'system');
    assert.equal(lines[0].messages[0].content, E.SYSTEM_PROMPT);
    assert.equal(lines[0].messages[2].role, 'assistant');
    JSON.parse(lines[0].messages[2].content);
  });

  await t('api: offline live model sends everything to review instead of guessing', async () => {
    await call('/api/reset', {});
    const M = require('./model');
    const orig = M.complete;
    M.complete = async () => { throw new Error('connection refused'); };
    const r = await call('/api/upload', { csv: 'Date,Description,Amount\n01/10/2026,POS ENOC,-210\n' });
    M.complete = orig;
    assert.equal(r.review, 1);
    const q = await call('/api/entries?status=review');
    assert.equal(q[0].source, 'offline');
    assert.match(q[0].reason, /unreachable/);
  });

  await t('api: model auto-posts a vendor wrongly; one correction fixes every unverified line from it', async () => {
    await call('/api/reset', {});
    const M = require('./model');
    const orig = M.complete;
    M.complete = async () => JSON.stringify({ account: '6160', vat: 'NR', counterparty: 'Emarat', needs_review: false }); // confident and wrong
    const r = await call('/api/upload', { csv: 'Date,Description,Amount\n01/11/2026,CARD TXN EMARAT*332918,-148.00\n02/11/2026,APPLE PAY EMARAT PETROL AJMAN,-120.50\n03/11/2026,POS EMARAT SHJ,-90.00\n' });
    M.complete = orig;
    assert.equal(r.posted, 3);
    assert.equal(r.review, 0);
    const ledger = await call('/api/ledger');
    const fix = await call(`/api/entries/${ledger[0].id}/resolve`, { account: '6110', vat: 'SR', counterparty: 'Emarat', remember: true });
    assert.equal(fix.remembered, 'EMARAT');
    assert.equal(fix.alsoCorrected, 2);
    const after = await call('/api/ledger');
    assert.equal(after.length, 3);
    assert.ok(after.every((e) => e.account === '6110' && e.vat === 'SR'));
    assert.equal((await call('/api/entries?status=voided')).length, 3);
    assert.equal((await call('/api/trial-balance')).balanced, true);
    // a line a human already confirmed is never overwritten by a later rule
    const again = await call(`/api/entries/${after[0].id}/resolve`, { account: '6180', vat: 'SR', counterparty: 'Emarat', remember: false });
    assert.equal(again.ok, true);
    const again2 = await call(`/api/entries/${after[1].id}/resolve`, { account: '6110', vat: 'SR', counterparty: 'Emarat', remember: true });
    assert.equal(again2.alsoCorrected, 0);
    assert.ok((await call('/api/ledger')).some((e) => e.account === '6180'), 'human-verified line was overwritten');
  });

  await t('web: landing page is served at / and its Try it now button leads to the app', async () => {
    const home = await (await fetch(base + '/')).text();
    assert.match(home, /Turn a bank statement into balanced books/);
    assert.equal((home.match(/href="\/app#import"/g) || []).length, 3); // header, hero and closing buttons
    const appRes = await fetch(base + '/app');
    assert.equal(appRes.status, 200);
    assert.match(await appRes.text(), /id="nav"/);
    assert.equal((await fetch(base + '/fonts/IBMPlexSans-Regular.woff2')).status, 200);
  });

  server.close();
  console.log(`\n${passed} tests passed`);
  process.exit(0);
})();
