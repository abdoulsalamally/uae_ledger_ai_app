'use strict';
/**
 * auth.js — guest workspaces, optional accounts and sessions.
 *
 *  - Every visitor gets a private guest workspace on first use (no sign-up).
 *  - "Save my work" claims that workspace for an email + password account.
 *  - Cookie holds a random token. The database stores only its SHA-256.
 *  - Passwords are hashed with scrypt (Node built-in), with a per-user salt.
 */
const crypto = require('crypto');
const { promisify } = require('util');
const db = require('./db');
const cfg = require('./config');
const { enforce, hour } = require('./limits');

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'ledger_sid';
const DAY = 24 * 60 * 60 * 1000;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sqlTime = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');
const parseSqlTime = (s) => new Date(String(s).replace(' ', 'T') + 'Z');

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// ------------------------------------------------------------------ passwords
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt1$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function verifyPassword(pw, stored) {
  const [tag, saltB64, keyB64] = String(stored).split('$');
  if (tag !== 'scrypt1' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scrypt(pw, Buffer.from(saltB64, 'base64'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, actual);
}

function normalizeEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
  return email;
}
function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
  if (pw.length > 200) throw new HttpError(400, 'Password is too long (200 characters maximum).');
}

// ------------------------------------------------------------------ cookies
function readCookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
function setSessionCookie(req, res, token, days) {
  const parts = [`${COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.round(days * 86400)}`];
  if (req.secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}
function clearSessionCookie(req, res) {
  res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${req.secure ? '; Secure' : ''}`);
}

// ------------------------------------------------------------------ sessions
async function createSession(conn, workspaceId, userId, days) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = new Date();
  await db.query(`INSERT INTO sessions(token_hash, workspace_id, user_id, created_at, last_seen_at, expires_at) VALUES (?,?,?,?,?,?)`,
    [sha256(token), workspaceId, userId, sqlTime(now), sqlTime(now), sqlTime(new Date(now.getTime() + days * DAY))], conn);
  return token;
}

async function createGuest(req, res) {
  enforce(hour, `guest:${req.ip}`, cfg.guestsPerHourPerIp(), 'Too many new sessions from your network. Please try again later.');
  const days = cfg.guestTtlDays();
  const { token, workspaceId } = await db.tx(async (conn) => {
    const now = sqlTime();
    const ws = await db.query('INSERT INTO workspaces(user_id, created_at, last_seen_at) VALUES (NULL,?,?)', [now, now], conn);
    return { token: await createSession(conn, ws.insertId, null, days), workspaceId: ws.insertId };
  });
  setSessionCookie(req, res, token, days);
  return { workspaceId, userId: null, email: null, guest: true, sessionTokenHash: sha256(token) };
}

async function findSession(token) {
  const row = await db.one(
    `SELECT s.id, s.workspace_id, s.user_id, s.last_seen_at, u.email
       FROM sessions s LEFT JOIN users u ON u.id = s.user_id
      WHERE s.token_hash=? AND s.expires_at > UTC_TIMESTAMP()`, [sha256(token)]);
  if (!row) return null;
  return { id: row.id, workspaceId: row.workspace_id, userId: row.user_id, email: row.email, guest: !row.user_id, lastSeen: parseSqlTime(row.last_seen_at), sessionTokenHash: sha256(token) };
}

/** Express middleware: makes sure every data request belongs to a workspace (creating a guest one if needed). */
async function attachWorkspace(req, res, next) {
  try {
    const token = readCookie(req, COOKIE);
    let ctx = token ? await findSession(token) : null;
    if (!ctx) {
      ctx = await createGuest(req, res);
    } else if (Date.now() - ctx.lastSeen.getTime() > 10 * 60 * 1000) {
      // Sliding expiry, written at most every 10 minutes to keep writes low.
      const days = ctx.guest ? cfg.guestTtlDays() : cfg.userSessionDays();
      const now = new Date();
      await db.query('UPDATE sessions SET last_seen_at=?, expires_at=? WHERE id=?', [sqlTime(now), sqlTime(new Date(now.getTime() + days * DAY)), ctx.id]);
      await db.query('UPDATE workspaces SET last_seen_at=? WHERE id=?', [sqlTime(now), ctx.workspaceId]);
      setSessionCookie(req, res, token, days);
    }
    req.ctx = ctx;
    next();
  } catch (e) { next(e); }
}

// ------------------------------------------------------------------ account actions
/** Turn the current guest workspace into an account. The demo data stays attached. */
async function signup(req, res, emailRaw, password) {
  const email = normalizeEmail(emailRaw);
  checkPassword(password);
  if (!req.ctx.guest) throw new HttpError(400, 'You are already signed in.');
  if (await db.one('SELECT id FROM users WHERE email=?', [email])) throw new HttpError(409, 'An account with this email already exists. Log in instead.');
  const hash = await hashPassword(password);
  const days = cfg.userSessionDays();
  await db.tx(async (conn) => {
    const r = await db.query('INSERT INTO users(email, password_hash, created_at) VALUES (?,?,?)', [email, hash, sqlTime()], conn);
    await db.query('UPDATE workspaces SET user_id=? WHERE id=? AND user_id IS NULL', [r.insertId, req.ctx.workspaceId], conn);
    await db.query('UPDATE sessions SET user_id=?, expires_at=? WHERE token_hash=?', [r.insertId, sqlTime(new Date(Date.now() + days * DAY)), req.ctx.sessionTokenHash], conn);
  });
  setSessionCookie(req, res, readCookie(req, COOKIE), days);
  return { email };
}

async function login(req, res, emailRaw, password) {
  const email = normalizeEmail(emailRaw);
  const user = await db.one('SELECT id, password_hash FROM users WHERE email=?', [email]);
  // Always run a hash comparison, so timing does not reveal whether the email exists.
  const ok = user ? await verifyPassword(String(password || ''), user.password_hash) : (await hashPassword('x'), false);
  if (!ok) throw new HttpError(401, 'Incorrect email or password.');
  const ws = await db.one('SELECT id FROM workspaces WHERE user_id=?', [user.id]);
  const days = cfg.userSessionDays();
  const abandoned = req.ctx.guest ? req.ctx.workspaceId : null;
  await db.tx(async (conn) => {
    await db.query('UPDATE sessions SET workspace_id=?, user_id=?, expires_at=? WHERE token_hash=?',
      [ws.id, user.id, sqlTime(new Date(Date.now() + days * DAY)), req.ctx.sessionTokenHash], conn);
    // Drop the temporary guest workspace if the visitor never put anything in it.
    if (abandoned) await db.query(
      `DELETE FROM workspaces WHERE id=? AND user_id IS NULL AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.workspace_id = ?)`, [abandoned, abandoned], conn);
  });
  setSessionCookie(req, res, readCookie(req, COOKIE), days);
  return { email };
}

async function logout(req, res) {
  await db.query('DELETE FROM sessions WHERE token_hash=?', [req.ctx.sessionTokenHash]);
  clearSessionCookie(req, res);
}

/** Housekeeping: expired sessions, stale guest workspaces (cascades to all their data), old usage rows. */
async function cleanup() {
  const cutoff = sqlTime(new Date(Date.now() - cfg.guestTtlDays() * DAY));
  await db.query('DELETE FROM sessions WHERE expires_at < UTC_TIMESTAMP()');
  const r = await db.query('DELETE FROM workspaces WHERE user_id IS NULL AND last_seen_at < ?', [cutoff]);
  await db.query('DELETE FROM usage_daily WHERE usage_day < ?', [sqlTime(new Date(Date.now() - 40 * DAY)).slice(0, 10)]);
  await db.query('DELETE FROM usage_global WHERE usage_day < ?', [sqlTime(new Date(Date.now() - 40 * DAY)).slice(0, 10)]);
  return { guestWorkspacesDeleted: r.affectedRows };
}

module.exports = { attachWorkspace, signup, login, logout, cleanup, hashPassword, verifyPassword, HttpError, sqlTime, readCookie };
