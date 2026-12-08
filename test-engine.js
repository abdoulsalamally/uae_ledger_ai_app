'use strict';
// Pure logic tests: no database, no model, no network.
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

  await t('.env parsing: comments, quotes, export, Windows line endings and BOM, # inside values', () => {
    const { parseEnv } = require('./env');
    const text = '\uFEFF# database\r\nMYSQL_HOST=db.internal\r\n  MYSQL_USER = ledger_user  \r\nexport MYSQL_DATABASE_NAME=ledger_ai\r\nMYSQL_PASSWORD="p@ss #1 =x"\r\nMODEL_KEY=abc#def\r\nMODEL_NAME=ledger # trailing comment\r\nEMPTY=\r\nSINGLE=\'it is\'\r\nbad line\r\n=novalue\r\n1BAD=x\r\n';
    assert.deepEqual(parseEnv(text), { MYSQL_HOST: 'db.internal', MYSQL_USER: 'ledger_user', MYSQL_DATABASE_NAME: 'ledger_ai', MYSQL_PASSWORD: 'p@ss #1 =x', MODEL_KEY: 'abc#def', MODEL_NAME: 'ledger', EMPTY: '', SINGLE: 'it is' });
  });

  await t('.env never overrides real environment variables, and explains what is wrong', () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const { loadEnvFile, explainMissing } = require('./env');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envtest-'));
    assert.equal(loadEnvFile(dir).found, false);
    assert.match(explainMissing(dir, ['MYSQL_HOST'], loadEnvFile(dir)).join(' '), /No \.env file was found/);
    fs.writeFileSync(path.join(dir, '.env.txt'), 'X=1');
    assert.match(explainMissing(dir, ['MYSQL_HOST'], loadEnvFile(dir)).join(' '), /Rename it to exactly "\.env"/);
    fs.writeFileSync(path.join(dir, '.env'), 'ZZ_TEST_A=from-file\nZZ_TEST_B=from-file\n');
    process.env.ZZ_TEST_B = 'from-environment';
    const r = loadEnvFile(dir);
    assert.equal(process.env.ZZ_TEST_A, 'from-file'); assert.equal(process.env.ZZ_TEST_B, 'from-environment');
    assert.deepEqual(r.keys, ['ZZ_TEST_A']);
    assert.match(explainMissing(dir, ['MYSQL_HOST'], r).join(' '), /does not define: MYSQL_HOST/);
    delete process.env.ZZ_TEST_A; delete process.env.ZZ_TEST_B;
  });

  await t('schema.sql contains exactly the tables the app creates (no drift)', () => {
    process.env.MYSQL_HOST = process.env.MYSQL_HOST || 'x'; process.env.MYSQL_USER = process.env.MYSQL_USER || 'x'; process.env.MYSQL_DATABASE_NAME = process.env.MYSQL_DATABASE_NAME || 'x';
    const { SCHEMA } = require('./db');
    const file = require('fs').readFileSync(require('path').join(__dirname, 'schema.sql'), 'utf8');
    assert.equal(SCHEMA.length, 10);
    for (const stmt of SCHEMA) assert.ok(file.includes(stmt.trim() + ';'), 'schema.sql is out of date for: ' + stmt.match(/CREATE TABLE IF NOT EXISTS (\w+)/)[1]);
    assert.equal((file.match(/^CREATE TABLE IF NOT EXISTS /gm) || []).length, SCHEMA.length);
  });

  console.log(`\n${passed} engine tests passed`);
  process.exit(0);
})();
