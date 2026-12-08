'use strict';
/**
 * engine.js — the accounting brain. Port of ledger_core.py.
 *
 * Rule: the MODEL only classifies {account, vat, counterparty, needs_review}.
 * This file does ALL arithmetic (integer fils, no floats) and enforces double-entry.
 * The system prompt and user prompt formats MUST stay byte-identical to training.
 */
const fs = require('fs');
const path = require('path');

const COA = JSON.parse(fs.readFileSync(path.join(__dirname, 'coa.json'), 'utf8'));
const ACCOUNTS = Object.fromEntries(COA.accounts.map((a) => [a.code, a]));
const BANK = '1010', VAT_IN = '1210', VAT_OUT = '2200', SUSPENSE = '9999';

const VAT_CODES = {
  SR: 'standard rated 5%, VAT included in amount and recoverable',
  ZR: 'zero rated (e.g. international flights)',
  EX: 'exempt (e.g. bank profit/interest)',
  OOS: 'out of scope / no VAT (salaries, government fees, transfers, foreign services)',
  NR: '5% VAT charged but NOT recoverable (entertainment) - post gross',
};
const PREDICTABLE = COA.accounts.filter((a) => !a.system).map((a) => a.code);

const coaBlock = PREDICTABLE.map((c) => {
  const a = ACCOUNTS[c];
  return `${c} ${a.name} [${a.type}; bank ${a.dirs.join('/')}]`;
}).join('\n');

const SYSTEM_PROMPT = `You are a bookkeeping classifier for UAE small businesses.
Given ONE bank statement line (negative amount = money out, positive = money in), return ONLY a JSON object:
{"account": "<code>", "vat": "<${Object.keys(VAT_CODES).join('|')}>", "counterparty": "<clean name, empty if unknown>", "needs_review": <true|false>}
Never calculate amounts. If the line cannot be classified with confidence, use account 9999, vat OOS, needs_review true.

Chart of accounts (code name [type; allowed bank direction]):
${coaBlock}

VAT codes:
${Object.entries(VAT_CODES).map(([k, v]) => `${k}: ${v}`).join('\n')}`;

// Python's json.dumps prints floats like 953.0 and uses ", " / ": " separators. Match it exactly.
const pyFloat = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

function userPrompt(txn) {
  return `{"date": ${JSON.stringify(txn.date)}, "description": ${JSON.stringify(txn.description)}, "amount": ${pyFloat(txn.amount)}, "currency": "AED"}`;
}

function labelJson(l) {
  return `{"account": ${JSON.stringify(l.account)}, "vat": ${JSON.stringify(l.vat)}, "counterparty": ${JSON.stringify(l.counterparty || '')}, "needs_review": ${l.needs_review ? 'true' : 'false'}}`;
}

function buildMessages(txn, label) {
  const m = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userPrompt(txn) },
  ];
  if (label) m.push({ role: 'assistant', content: labelJson(label) });
  return m;
}

const CLASSIFICATION_SCHEMA = {
  type: 'object',
  properties: {
    account: { type: 'string', enum: PREDICTABLE },
    vat: { type: 'string', enum: Object.keys(VAT_CODES) },
    counterparty: { type: 'string' },
    needs_review: { type: 'boolean' },
  },
  required: ['account', 'vat', 'counterparty', 'needs_review'],
  additionalProperties: false,
};

// ------------------------------------------------------------------ parse + validate
function parseOutput(text) {
  if (text == null) return { obj: null, err: 'empty output' };
  const t = String(text).replace(/```(?:json)?/g, '').trim();
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return { obj: null, err: 'no JSON object found' };
  try {
    const obj = JSON.parse(m[0]);
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return { obj: null, err: 'JSON is not an object' };
    return { obj, err: null };
  } catch (e) {
    return { obj: null, err: `invalid JSON: ${e.message}` };
  }
}

const direction = (amount) => (amount > 0 ? 'in' : 'out');

function validateClassification(c, txn) {
  const errs = [];
  for (const k of ['account', 'vat', 'counterparty', 'needs_review']) if (!(k in c)) errs.push(`missing field '${k}'`);
  if (errs.length) return errs;
  const acc = ACCOUNTS[String(c.account)];
  if (!acc) errs.push(`unknown account ${c.account}`);
  else if (acc.system) errs.push(`system account ${c.account} cannot be predicted`);
  else if (!acc.dirs.includes(direction(txn.amount))) errs.push(`account ${c.account} not allowed for money ${direction(txn.amount)}`);
  if (!(c.vat in VAT_CODES)) errs.push(`unknown VAT code ${c.vat}`);
  if (typeof c.needs_review !== 'boolean') errs.push('needs_review must be boolean');
  if (String(c.account) === SUSPENSE && c.needs_review !== true) errs.push('suspense account requires needs_review=true');
  if (acc && acc.type === 'income' && direction(txn.amount) === 'in' && c.vat === 'NR') errs.push('NR is not valid on income');
  return errs;
}

// Money coming IN on an expense account is only plausible for refunds. Otherwise a human looks at it.
const REFUND_RE = /REFUND|REVERS|CREDIT NOTE|CHARGEBACK|CASHBACK|RETURN/i;
function incomeOnExpense(c, txn) {
  const acc = ACCOUNTS[String(c.account)];
  return !!acc && acc.type === 'expense' && direction(txn.amount) === 'in' && !REFUND_RE.test(txn.description);
}

// ------------------------------------------------------------------ posting (integer fils)
/** amountCents is signed (negative = money out). Returns balanced lines in fils. */
function postLines(amountCents, c) {
  const amt = Math.abs(amountCents);
  const acct = String(c.account);
  const type = ACCOUNTS[acct].type;
  const split = c.vat === 'SR';
  const net = split ? Math.round((amt * 20) / 21) : amt; // amt / 1.05, ties impossible
  const vat = amt - net;
  const vatAcct = type === 'income' ? VAT_OUT : VAT_IN;
  const lines = [];
  if (amountCents < 0) {
    lines.push({ account: acct, debit: net, credit: 0 });
    if (vat) lines.push({ account: vatAcct, debit: vat, credit: 0 });
    lines.push({ account: BANK, debit: 0, credit: amt });
  } else {
    lines.push({ account: BANK, debit: amt, credit: 0 });
    lines.push({ account: acct, debit: 0, credit: net });
    if (vat) lines.push({ account: vatAcct, debit: 0, credit: vat });
  }
  const dr = lines.reduce((s, l) => s + l.debit, 0);
  const cr = lines.reduce((s, l) => s + l.credit, 0);
  if (dr !== cr) throw new Error(`unbalanced entry ${dr} != ${cr}`);
  return lines;
}

// ------------------------------------------------------------------ vendor memory
const PHRASES = /\b(APPLE PAY|CARD TXN|DEBIT CARD|DIRECT DEBIT|SMART PAY|BILL PAYMENT|INTERNET PURCHASE|OUTWARD TT|INWARD TRF|TT CREDIT)\b/g;
const MULTI_CITY = /(^|\s)(RAS AL KHAIMAH|ABU DHABI|AL AIN|UMM AL QUWAIN)(?=\s|$)/g;
const STOP = new Set(['POS', 'PURCHASE', 'CARD', 'TXN', 'DEBIT', 'DD', 'IBFT', 'TO', 'FROM', 'TRF', 'FT', 'TT', 'INWARD', 'OUTWARD',
  'PAYMENT', 'REF', 'INV', 'ACC', 'AE', 'ARE', 'UAE', 'DXB', 'AUH', 'SHJ', 'RAK', 'DUBAI', 'SHARJAH', 'AJMAN', 'FUJAIRAH']);
const GENERIC = new Set(['TRANSFER', 'MISC', 'MISCELLANEOUS', 'CREDIT', 'CASH', 'ADJUSTMENT', 'CHQ', 'CHEQUE', 'REMIT', 'DEP',
  'DEPOSIT', 'WITHDRAWAL', 'FEE', 'FEES', 'CHARGE', 'CHARGES', 'SERVICE', 'SALARY', 'PAYOUT', 'SETTLEMENT']);

/** Strip bank noise (channels, card masks, refs, cities) and keep the merchant words. */
function normalizeVendor(desc) {
  const t = String(desc).toUpperCase().replace(PHRASES, ' ').replace(MULTI_CITY, ' ');
  return t
    .split(/[\s*\/_,;:()#]+/)
    .map((w) => w.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter((w) => w && !/\d/.test(w) && !/^X+$/.test(w) && !STOP.has(w))
    .join(' ');
}

/** Key to remember for a line, or null if too generic to be safe ("TRANSFER REF 123"). */
function ruleKey(desc) {
  const key = normalizeVendor(desc);
  if (key.length < 3) return null;
  if (key.split(' ').every((w) => GENERIC.has(w))) return null;
  return key;
}

/** Longest matching remembered vendor for the same money direction. */
function findRule(rules, txn) {
  const padded = ` ${normalizeVendor(txn.description)} `;
  const dir = direction(txn.amount);
  let best = null;
  for (const r of rules) {
    if (r.dir !== dir) continue;
    if (padded.includes(` ${r.key} `) && (!best || r.key.length > best.key.length)) best = r;
  }
  return best;
}

module.exports = {
  COA, ACCOUNTS, BANK, VAT_IN, VAT_OUT, SUSPENSE, VAT_CODES, PREDICTABLE, SYSTEM_PROMPT, CLASSIFICATION_SCHEMA,
  userPrompt, labelJson, buildMessages, parseOutput, validateClassification, incomeOnExpense, direction,
  postLines, normalizeVendor, ruleKey, findRule,
};
