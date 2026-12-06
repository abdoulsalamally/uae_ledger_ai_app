'use strict';
/**
 * model.js — talks to the fine-tuned model through any OpenAI-compatible endpoint (vLLM).
 *
 *   MODEL_URL  e.g. https://xxxx.trycloudflare.com/v1   (set this => live mode)
 *   MODEL_KEY  the --api-key you gave vLLM
 *   MODEL_NAME defaults to "ledger"
 *   MODEL_MODE "live" | "mock"  (mock is chosen automatically when MODEL_URL is empty)
 *
 * MOCK mode is a tiny keyword classifier so you can develop/demo the app UI without a GPU.
 * It is NOT the fine-tuned model and the UI labels it clearly.
 */
const E = require('./engine');

const MODEL_URL = (process.env.MODEL_URL || '').replace(/\/+$/, '');
const MODEL_KEY = process.env.MODEL_KEY || 'none';
const MODEL_NAME = process.env.MODEL_NAME || 'ledger';
const MODE = process.env.MODEL_MODE || (MODEL_URL ? 'live' : 'mock');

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

async function liveComplete(txn) {
  const body = {
    model: MODEL_NAME,
    messages: E.buildMessages(txn),
    temperature: 0,
    max_tokens: 120,
    response_format: { type: 'json_schema', json_schema: { name: 'classification', schema: E.CLASSIFICATION_SCHEMA, strict: true } },
  };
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
      return j.choices[0].message.content;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw lastErr;
}

const complete = (txn) => (MODE === 'live' ? liveComplete(txn) : Promise.resolve(mockComplete(txn)));

async function status() {
  if (MODE !== 'live') return { mode: 'mock', up: true, name: 'mock keyword classifier' };
  try {
    const res = await fetch(`${MODEL_URL}/models`, { headers: { Authorization: `Bearer ${MODEL_KEY}` }, signal: AbortSignal.timeout(4000) });
    return { mode: 'live', up: res.ok, name: MODEL_NAME };
  } catch {
    return { mode: 'live', up: false, name: MODEL_NAME };
  }
}

module.exports = { complete, status, MODE, MODEL_NAME };
