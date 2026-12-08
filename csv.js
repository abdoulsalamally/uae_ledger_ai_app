'use strict';
/** csv.js — turn a bank statement CSV into transactions. Supports Amount or Debit/Credit columns. */
const { parse } = require('csv-parse/sync');

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function iso(y, m, d) {
  y = +y; m = +m; d = +d;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Slash/dash dates are read DAY-FIRST (UAE banks): 03/10/2026 = 3 October 2026. */
function parseDate(v) {
  const s = String(v || '').trim();
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return iso(m[1], m[2], m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) return iso(m[3].length === 2 ? `20${m[3]}` : m[3], m[2], m[1]);
  if ((m = s.match(/^(\d{1,2})[ -]([A-Za-z]{3})[A-Za-z]*[ -,]*(\d{2,4})/))) {
    const mon = MONTHS[m[2].toLowerCase()];
    return mon ? iso(m[3].length === 2 ? `20${m[3]}` : m[3], mon, m[1]) : null;
  }
  return null;
}

/** Returns signed fils (integer), or null if empty/unparseable. Assumes comma = thousands separator. */
function parseAmount(v) {
  if (v === undefined || v === null) return null;
  let s = String(v).trim();
  if (!s) return null;
  let neg = /^\(.*\)$/.test(s) || /\bDR\b|DEBIT/i.test(s) || s.includes('-');
  s = s.replace(/[^0-9.]/g, '');
  const n = parseFloat(s);
  if (Number.isNaN(n)) return null;
  const cents = Math.round(n * 100);
  return neg ? -cents : cents;
}

function parseStatement(text) {
  let rows;
  try {
    rows = parse(text, {
      columns: (h) => h.map((x) => String(x).trim().toLowerCase()),
      skip_empty_lines: true, trim: true, relax_column_count: true, bom: true,
    });
  } catch (e) {
    return { txns: [], errors: [{ line: 0, msg: `Could not read CSV: ${e.message}` }] };
  }
  if (!rows.length) return { txns: [], errors: [{ line: 0, msg: 'CSV has no data rows' }] };

  const keys = Object.keys(rows[0]);
  const find = (re) => keys.find((k) => re.test(k));
  const dateKey = find(/^(txn |transaction |posting )?date$/) || find(/date/);
  const descKey = find(/desc|narrat|detail|particular|memo/) || find(/reference|remark/);
  const amountKey = find(/^amount$/) || find(/^(txn |transaction )?amount/);
  const debitKey = find(/debit|withdraw/);
  const creditKey = find(/credit|deposit/);

  if (!dateKey || !descKey || (!amountKey && !debitKey && !creditKey)) {
    return { txns: [], errors: [{ line: 0, msg: `Need columns for date, description and amount (or debit/credit). Found: ${keys.join(', ')}` }] };
  }

  const txns = [], errors = [];
  rows.forEach((r, i) => {
    const line = i + 2;
    const date = parseDate(r[dateKey]);
    const description = String(r[descKey] || '').replace(/\s+/g, ' ').trim();
    let cents = null;
    if (amountKey && String(r[amountKey] || '').trim() !== '') cents = parseAmount(r[amountKey]);
    else if (debitKey || creditKey) {
      const d = Math.abs(parseAmount(r[debitKey]) || 0);
      const c = Math.abs(parseAmount(r[creditKey]) || 0);
      cents = c - d;
    }
    if (!date) return errors.push({ line, msg: `bad date "${r[dateKey]}"` });
    if (!description) return errors.push({ line, msg: 'empty description' });
    if (!cents) return errors.push({ line, msg: 'missing or zero amount' });
    txns.push({ line, date, description, cents });
  });
  return { txns, errors };
}

module.exports = { parseStatement, parseDate, parseAmount };
