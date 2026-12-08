'use strict';
/**
 * env.js — loads a .env file from the app folder (the folder that contains server.js, wherever you run it from).
 *
 * Rules:
 *  - Real environment variables always win over the file (so Dokploy / Docker settings are never overridden).
 *  - KEY=value per line. Blank lines and lines starting with # are ignored. "export KEY=value" is accepted.
 *  - Quote a value ("..." or '...') if it contains " #" or leading/trailing spaces. No escape sequences are processed.
 *  - Windows files are fine: a UTF-8 BOM and CRLF line endings are handled.
 */
const fs = require('fs');
const path = require('path');

function parseEnv(text) {
  const out = {};
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^export\s+/.test(line)) line = line.replace(/^export\s+/, '');
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    const q = val[0];
    if ((q === '"' || q === "'") && val.lastIndexOf(q) > 0) val = val.slice(1, val.lastIndexOf(q));
    else val = val.replace(/\s+#.*$/, '').trim();
    out[key] = val;
  }
  return out;
}

/** Sets process.env from <dir>/.env for keys that are not already set. */
function loadEnvFile(dir) {
  const file = path.join(dir, '.env');
  if (!fs.existsSync(file)) return { found: false, file, keys: [] };
  const parsed = parseEnv(fs.readFileSync(file, 'utf8'));
  const keys = [];
  for (const [k, v] of Object.entries(parsed)) if (process.env[k] === undefined) { process.env[k] = v; keys.push(k); }
  return { found: true, file, keys, defined: Object.keys(parsed) };
}

/** Plain-language explanation for "settings are missing", based on what is actually on disk. */
function explainMissing(dir, missing, loaded) {
  const lines = [];
  if (loaded && loaded.found) {
    lines.push(`Found ${loaded.file} but it does not define: ${missing.join(', ')}.`);
    lines.push('Check the spelling (names are case-sensitive) and that each line looks like NAME=value, with no spaces before the name.');
  } else {
    lines.push(`No .env file was found in ${dir}.`);
    if (fs.existsSync(path.join(dir, '.env.txt'))) lines.push('There is a file called ".env.txt". Windows Notepad adds ".txt" when you save. Rename it to exactly ".env".');
    else if (fs.existsSync(path.join(dir, '.env.example'))) lines.push('Copy .env.example to a new file named ".env" in that folder, then fill in your values.');
    else lines.push('Create a file named ".env" in that folder, or set the variables in your environment (Dokploy: the Environment tab).');
  }
  return lines;
}

module.exports = { parseEnv, loadEnvFile, explainMissing };
