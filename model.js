'use strict';
/**
 * model.js — talks to the fine-tuned model through any OpenAI-compatible endpoint (vLLM),
 * and tracks whether that model is asleep, waking up or ready so the UI can show real progress.
 *
 *   MODEL_URL  e.g. https://xxxx.modal.run/v1   (set this => live mode)
 *   MODEL_KEY  the --api-key you gave vLLM
 *   MODEL_NAME defaults to "ledger"
 *   MODEL_MODE "live" | "mock"  (mock is chosen automatically when MODEL_URL is empty)
 *
 * Tuning (all optional):
 *   MODEL_IDLE_SECONDS=280            how long the GPU stays warm after its last request (Modal scaledown_window is 300)
 *   MODEL_ESTIMATED_WAKE_SECONDS=135  first guess for a cold start, replaced by the measured time after the first wake-up
 *   MODEL_WAKE_DEADLINE_SECONDS=300   give up waking after this long
 *
 * Status never calls the model. Polling it is free and cannot keep the GPU awake.
 * MOCK mode is a tiny keyword classifier so you can develop/demo the app UI without a GPU.
 * It is NOT the fine-tuned model and the UI labels it clearly.
 */
const E = require('./engine');

const MODEL_URL = (process.env.MODEL_URL || '').replace(/\/+$/, '');
const MODEL_KEY = process.env.MODEL_KEY || 'none';
const MODEL_NAME = process.env.MODEL_NAME || 'ledger';
const MODE = process.env.MODEL_MODE || (MODEL_URL ? 'live' : 'mock');

const num = (name, def) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : def; };
const idleMs = () => num('MODEL_IDLE_SECONDS', 280) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ mock classifier
const MOCK_RULES = [
  [/ENOC|ADNOC|EPPCO/, '6110', 'SR'], [/DEWA|ADDC|EMPOWER/, '6120', 'SR'], [/\bDU\b|ETISALAT|E&/, '6130', 'SR'],
  [/CARREFOUR|LULU|AMAZON\.AE|ACE HARDWARE/, '6140', 'SR'], [/WORKSPACE|MSFT|MICROSOFT|AWS|ZOHO|OPENAI|CANVA/, '6150', 'OOS'],
  [/FACEBK|META ADS|GOOGLE.*ADS|LINKEDIN/, '6600', 'OOS'], [/STARBUCKS|TIM HORTONS|SHAKE SHACK|ZUMA|SALT\b/, '6160', 'NR'],
  [/EMIRATES AIRLINE|FLYDUBAI|AIR ARABIA/, '6170', 'ZR'], [/CAREEM|UBER|\bDTC\b/, '6180', 'SR'], [/SALIK|PARKIN/, '6180', 'OOS'],
  [/WPS|SALARY|PAYROLL/, '6300', 'OOS'], [/SERVICE CHARGE|ACCOUNT FEE|IBFT CHARGE/, '6400', 'SR'],
  [/GDRFA|ICP |RAKEZ|MOHRE|DET LICENSE/, '6500', 'OOS'], [/NETWORK INTL|NI MERCH|MAGNATI|STRIPE/, '4000', 'SR'],
  [/\bRENT\b/, '6100', 'SR'], [/ATM WDL|CASH WITHDRAWAL/, '1000', 'OOS'], [/CREDIT CARD PAYMENT|CC PAYMENT/, '2500', 'OOS'],
  [/SHARAF|JUMBO/, '1500', 'SR'], [/LOAN INSTALLMENT|EMI/, '2300', 'OOS'], [/PROFIT (CREDIT|PAID)|INTEREST CREDIT/, '4100', 'EX'],
  [/POLICE FINE|RTA FINE/, '6510', 'OOS'], [/AUDIT FEES|LEGAL/, '6700', 'SR'], [/DRAWINGS/, '3100', 'OOS'],
  [/(IBFT|TRF) TO .*(PACKAGING|PRINTING|TRADING|LOGISTICS|SOLUTIONS)/, '2010', 'OOS'],
  [/(IBFT|INWARD TRF|FT) FROM .*(TECH|TRADING|EVENTS|RESTAURANTS|PROPERTIES|CONSULTING)/, '1100', 'OOS'],
];

function mockComplete(txn) {
  const d = txn.description.toUpperCase();
  const hit = MOCK_RULES.find(([re]) => re.test(d));
  const acct = hit ? E.ACCOUNTS[hit[1]] : null;
  if (!hit || !acct.dirs.includes(E.direction(txn.amount))) {
    return JSON.stringify({ account: '9999', vat: 'OOS', counterparty: '', needs_review: true });
  }
  return JSON.stringify({ account: hit[1], vat: hit[2], counterparty: '', needs_review: false });
}

// ------------------------------------------------------------------ is the model asleep, waking or ready?
const S = { wakingSince: null, lastOkAt: 0, lastWakeMs: null, lastError: null, pending: 0, probe: null };
const PUBLIC_ERROR = 'The model is not responding right now.';
const isWarm = () => Date.now() - S.lastOkAt < idleMs();

/** Something (an upload or a wake-up probe) is now waiting on the model. If it was cold, the wake-up clock starts. */
function beginWork() {
  S.pending++;
  if (!isWarm() && !S.wakingSince) S.wakingSince = Date.now();
}
/** `detail` goes to the server log (it may name settings such as MODEL_KEY). Visitors only ever see `publicMessage`. */
function endWork(ok, detail, publicMessage) {
  S.pending = Math.max(0, S.pending - 1);
  if (ok) {
    if (S.wakingSince) {
      const took = Date.now() - S.wakingSince;
      if (took >= num('MODEL_MIN_COLD_SECONDS', 15) * 1000) S.lastWakeMs = took; // a real cold start, not a server restart on a warm GPU
      S.wakingSince = null;
    }
    S.lastOkAt = Date.now();
    S.lastError = null;
  } else {
    S.lastError = publicMessage || PUBLIC_ERROR;
    if (process.env.MODEL_LOG !== 'off') console.warn(`[model] ${detail || 'request failed'}`);
    if (S.pending === 0) S.wakingSince = null;
  }
}

/** Instant and free: reads memory only, never calls the model. */
function status() {
  const now = Date.now();
  const base = {
    mode: MODE,
    name: MODE === 'live' ? MODEL_NAME : 'mock keyword classifier',
    estimateMs: S.lastWakeMs || num('MODEL_ESTIMATED_WAKE_SECONDS', 135) * 1000,
    lastWakeMs: S.lastWakeMs,
  };
  if (MODE !== 'live') return { ...base, phase: 'mock' };
  if (S.wakingSince) return { ...base, phase: 'waking', elapsedMs: now - S.wakingSince };
  if (isWarm()) return { ...base, phase: 'ready', idleExpiresInMs: idleMs() - (now - S.lastOkAt) };
  if (S.lastError) return { ...base, phase: 'failed', error: S.lastError };
  return { ...base, phase: 'asleep' };
}

/** Starts waking the model in the background (returns immediately). Does nothing if it is already warm or waking. */
function wake() {
  if (MODE !== 'live' || S.probe || S.wakingSince || isWarm()) return;
  beginWork();
  S.probe = (async () => {
    const deadline = Date.now() + num('MODEL_WAKE_DEADLINE_SECONDS', 300) * 1000;
    let ok = false, error = 'the model did not answer in time', publicMessage = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${MODEL_URL}/models`, { headers: { Authorization: `Bearer ${MODEL_KEY}` }, signal: AbortSignal.timeout(Math.max(1000, Math.min(180000, deadline - Date.now()))) });
        if (res.ok) { ok = true; break; }
        if (res.status === 401 || res.status === 403) { error = `the model rejected the API key (HTTP ${res.status}). Check MODEL_KEY.`; publicMessage = 'The model did not accept this app\'s credentials.'; break; }
        error = `the model answered HTTP ${res.status}`;
      } catch (e) {
        error = e && e.name === 'TimeoutError' ? 'the model did not answer in time' : 'the model could not be reached';
      }
      await sleep(num('MODEL_WAKE_RETRY_SECONDS', 3) * 1000); // it is probably still booting: try again
    }
    endWork(ok, ok ? null : `wake-up failed: ${error}`, publicMessage);
  })().finally(() => { S.probe = null; });
}

// ------------------------------------------------------------------ classification
async function liveComplete(txn) {
  const body = {
    model: MODEL_NAME,
    messages: E.buildMessages(txn),
    temperature: 0,
    max_tokens: 120,
    response_format: { type: 'json_schema', json_schema: { name: 'classification', schema: E.CLASSIFICATION_SCHEMA, strict: true } },
  };
  beginWork();
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${MODEL_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MODEL_KEY}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      endWork(true);
      return j.choices[0].message.content;
    } catch (e) {
      lastErr = e;
      await sleep(800);
    }
  }
  endWork(false, `request failed: ${lastErr && lastErr.message}`);
  throw lastErr;
}

const complete = (txn) => (MODE === 'live' ? liveComplete(txn) : Promise.resolve(mockComplete(txn)));

module.exports = { complete, status, wake, MODE, MODEL_NAME };
