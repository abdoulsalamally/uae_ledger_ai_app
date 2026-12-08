'use strict';
// Model status tests: no database, no real model. A fake OpenAI-style server plays the part of a cold GPU.
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawnSync } = require('node:child_process');

let passed = 0;
const t = (name, fn) => Promise.resolve().then(fn).then(() => { passed++; console.log('  ok  ' + name); }, (e) => { console.error('FAIL  ' + name + '\n' + e.stack); process.exit(1); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return; await sleep(20); } throw new Error('condition not met in time'); };

(async () => {
  // ---- the fake "cold GPU": requests are held until bootAt; bad key => 401; failFirst => 503s while booting
  const fake = { bootAt: 0, key: 'KEY', failFirst: 0, hits: 0, models: 0 };
  const server = http.createServer((req, res) => {
    fake.hits++;
    if (req.headers.authorization !== `Bearer ${fake.key}`) { res.writeHead(401); return res.end('{}'); }
    let body = ''; req.on('data', (d) => (body += d));
    req.on('end', async () => {
      if (fake.failFirst > 0) { fake.failFirst--; res.writeHead(503); return res.end('{}'); }
      const wait = fake.bootAt - Date.now();
      if (wait > 0) await sleep(wait);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/models') { fake.models++; return res.end('{"data":[{"id":"ledger"}]}'); }
      res.end(JSON.stringify({ choices: [{ message: { content: '{"account":"6110","vat":"SR","counterparty":"ENOC","needs_review":false}' } }] }));
    });
  }).listen(0);
  const port = server.address().port;

  Object.assign(process.env, {
    MODEL_URL: `http://127.0.0.1:${port}/v1`, MODEL_KEY: 'KEY', MODEL_MODE: 'live',
    MODEL_IDLE_SECONDS: '1', MODEL_ESTIMATED_WAKE_SECONDS: '60', MODEL_MIN_COLD_SECONDS: '0.2', MODEL_WAKE_RETRY_SECONDS: '0.1', MODEL_WAKE_DEADLINE_SECONDS: '5', MODEL_LOG: 'off',
  });
  const M = require('./model');
  const txn = { date: '2026-10-02', description: 'POS ENOC', amount: -210 };

  await t('a model nobody has used yet is asleep, with the default estimate and no error', () => {
    const s = M.status();
    assert.equal(s.phase, 'asleep'); assert.equal(s.estimateMs, 60000); assert.equal(s.lastWakeMs, null); assert.equal(s.error, undefined);
  });

  await t('status never calls the model, however often it is polled', () => {
    const before = fake.hits;
    for (let i = 0; i < 500; i++) M.status();
    assert.equal(fake.hits, before);
  });

  await t('wake: waking with a running clock, then ready, then the measured time becomes the estimate', async () => {
    fake.bootAt = Date.now() + 500;
    M.wake();
    const s1 = M.status();
    assert.equal(s1.phase, 'waking');
    await sleep(150);
    assert.ok(M.status().elapsedMs >= 120, 'the clock must run');
    await until(() => M.status().phase === 'ready');
    const s2 = M.status();
    assert.ok(s2.lastWakeMs >= 400 && s2.lastWakeMs < 2000, `measured ${s2.lastWakeMs}`);
    assert.equal(s2.estimateMs, s2.lastWakeMs, 'the next estimate is the measured time');
    assert.ok(s2.idleExpiresInMs > 0 && s2.idleExpiresInMs <= 1000);
  });

  await t('the GPU is reported asleep again once the idle window passes', async () => {
    await sleep(1100);
    assert.equal(M.status().phase, 'asleep');
  });

  await t('waking twice starts one probe only', async () => {
    fake.bootAt = Date.now() + 300; const before = fake.models;
    M.wake(); M.wake(); M.wake();
    await until(() => M.status().phase === 'ready');
    assert.equal(fake.models - before, 1);
    M.wake(); // warm now: nothing happens
    assert.equal(fake.models - before, 1);
  });

  await t('a real upload that hits a cold model shows as waking, then ready', async () => {
    await sleep(1100); // let it go cold
    fake.bootAt = Date.now() + 400;
    const pending = M.complete(txn);
    await sleep(100);
    assert.equal(M.status().phase, 'waking');
    assert.match(await pending, /6110/);
    assert.equal(M.status().phase, 'ready');
  });

  await t('warm requests do not look like a wake-up', async () => {
    fake.bootAt = 0;
    const before = M.status().lastWakeMs;
    await M.complete(txn);
    assert.equal(M.status().phase, 'ready');
    assert.equal(M.status().lastWakeMs, before);
  });

  await t('a restart on an already-warm GPU is not mistaken for a cold start (tiny wake times are ignored)', async () => {
    await sleep(1100);
    process.env.MODEL_MIN_COLD_SECONDS = '5';
    const before = M.status().lastWakeMs;
    fake.bootAt = 0; M.wake();
    await until(() => M.status().phase === 'ready');
    assert.equal(M.status().lastWakeMs, before, 'a sub-5-second wake must not overwrite the estimate');
    process.env.MODEL_MIN_COLD_SECONDS = '0.2';
  });

  await t('while the GPU is still booting and answering 503, the probe keeps trying and then succeeds', async () => {
    await sleep(1100);
    fake.failFirst = 3; fake.bootAt = 0;
    M.wake();
    await until(() => M.status().phase === 'ready');
    assert.equal(fake.failFirst, 0);
  });

  await t('a wrong API key fails at once; visitors get a plain message, the server log gets the real cause', async () => {
    await sleep(1100);
    fake.key = 'OTHER';
    const logs = []; const realWarn = console.warn; console.warn = (m) => logs.push(m); process.env.MODEL_LOG = 'on';
    M.wake();
    await until(() => M.status().phase === 'failed');
    console.warn = realWarn; process.env.MODEL_LOG = 'off';
    assert.match(M.status().error, /did not accept this app's credentials/);
    assert.doesNotMatch(M.status().error, /MODEL_KEY|HTTP|401/, 'no setup details for visitors');
    assert.ok(logs.some((l) => /MODEL_KEY/.test(l) && /401/.test(l)), 'the log names the cause');
    fake.key = 'KEY';
  });

  await t('after a failure, waking again can recover', async () => {
    fake.bootAt = 0; M.wake();
    await until(() => M.status().phase === 'ready');
    assert.equal(M.status().error, undefined);
  });

  await t('a model that never boots is given up on at the deadline', async () => {
    await sleep(1100);
    process.env.MODEL_WAKE_DEADLINE_SECONDS = '1';
    fake.failFirst = 1000;
    M.wake();
    await until(() => M.status().phase === 'failed', 4000);
    assert.equal(M.status().error, 'The model is not responding right now.');
    fake.failFirst = 0;
  });

  await t('an upload to an unreachable model ends as failed, never stuck on waking', async () => {
    await sleep(100);
    const real = process.env.MODEL_URL;
    server.close();
    await assert.rejects(() => M.complete(txn));
    assert.equal(M.status().phase, 'failed');
    assert.equal(M.status().error, 'The model is not responding right now.');
    process.env.MODEL_URL = real;
  });

  await t('mock mode reports itself and ignores wake()', () => {
    const r = spawnSync(process.execPath, ['-e', "const M=require('./model');M.wake();console.log(JSON.stringify(M.status()))"], { env: { PATH: process.env.PATH, MODEL_MODE: 'mock' }, cwd: __dirname, encoding: 'utf8' });
    const s = JSON.parse(r.stdout);
    assert.equal(s.mode, 'mock'); assert.equal(s.phase, 'mock');
  });

  console.log(`\n${passed} model status tests passed`);
  process.exit(0);
})();
