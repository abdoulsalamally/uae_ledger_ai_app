'use strict';
/**
 * db.js — MySQL connection pool, schema migration and transaction helper.
 *
 * Connection settings come from MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD and
 * MYSQL_DATABASE_NAME (see dbconfig.js).
 *
 * Every business table carries workspace_id, so each visitor only ever sees their own rows.
 * Money is stored as signed integer fils (BIGINT). No floats touch the ledger.
 */
const mysql = require('mysql2/promise');
const { connectionConfig } = require('./dbconfig');

const pool = mysql.createPool({
  ...connectionConfig(),
  waitForConnections: true,
  connectionLimit: Number(process.env.MYSQL_POOL) || 10,
  charset: 'utf8mb4',
  timezone: 'Z',        // everything is stored and read as UTC
  dateStrings: true,    // DATE/DATETIME come back as 'YYYY-MM-DD' / 'YYYY-MM-DD HH:MM:SS'
});

/** Run a query on the pool or on a transaction connection. Returns rows (or the OK packet for writes). */
async function query(sql, params = [], conn = pool) {
  const [rows] = await conn.execute(sql, params);
  return rows;
}
const one = async (sql, params, conn) => (await query(sql, params, conn))[0] || null;

/** Run fn(conn) inside a transaction. Commits on success, rolls back on any error. */
async function tx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    try { await conn.rollback(); } catch { /* connection already gone */ }
    throw e;
  } finally {
    conn.release();
  }
}

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(254) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    created_at DATETIME NOT NULL,
    UNIQUE KEY uq_users_email (email)
  ) ${TABLE_OPTS}`,

  // One workspace per visitor. user_id stays NULL for guests and is set when they create an account.
  `CREATE TABLE IF NOT EXISTS workspaces (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL,
    last_seen_at DATETIME NOT NULL,
    UNIQUE KEY uq_workspaces_user (user_id),
    KEY ix_workspaces_guest_seen (user_id, last_seen_at),
    CONSTRAINT fk_ws_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,

  // Only a SHA-256 of the cookie token is stored, so a database leak does not leak live sessions.
  `CREATE TABLE IF NOT EXISTS sessions (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    token_hash CHAR(64) NOT NULL,
    workspace_id BIGINT UNSIGNED NOT NULL,
    user_id BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL,
    last_seen_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    UNIQUE KEY uq_sessions_token (token_hash),
    KEY ix_sessions_expiry (expires_at),
    CONSTRAINT fk_sess_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
    CONSTRAINT fk_sess_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,

  `CREATE TABLE IF NOT EXISTS entries (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    workspace_id BIGINT UNSIGNED NOT NULL,
    batch VARCHAR(40) NULL,
    entry_date DATE NOT NULL,
    description VARCHAR(500) NOT NULL,
    cents BIGINT NOT NULL,
    status VARCHAR(10) NOT NULL,
    source VARCHAR(10) NOT NULL,
    account CHAR(4) NOT NULL,
    vat VARCHAR(4) NOT NULL,
    counterparty VARCHAR(80) NOT NULL DEFAULT '',
    pred_account CHAR(4) NULL,
    pred_vat VARCHAR(4) NULL,
    reason VARCHAR(300) NULL,
    parent_id BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    KEY ix_entries_ws_status (workspace_id, status, entry_date, id),
    CONSTRAINT fk_entries_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,

  `CREATE TABLE IF NOT EXISTS journal_lines (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    entry_id BIGINT UNSIGNED NOT NULL,
    account CHAR(4) NOT NULL,
    debit BIGINT NOT NULL DEFAULT 0,
    credit BIGINT NOT NULL DEFAULT 0,
    KEY ix_lines_entry (entry_id),
    CONSTRAINT fk_lines_entry FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,

  `CREATE TABLE IF NOT EXISTS vendor_rules (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    workspace_id BIGINT UNSIGNED NOT NULL,
    vendor_key VARCHAR(190) NOT NULL,
    direction VARCHAR(3) NOT NULL,
    account CHAR(4) NOT NULL,
    vat VARCHAR(4) NOT NULL,
    counterparty VARCHAR(80) NOT NULL DEFAULT '',
    hits INT NOT NULL DEFAULT 0,
    created_at DATETIME NOT NULL,
    UNIQUE KEY uq_rules (workspace_id, vendor_key, direction),
    CONSTRAINT fk_rules_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,

  `CREATE TABLE IF NOT EXISTS corrections (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    workspace_id BIGINT UNSIGNED NOT NULL,
    entry_id BIGINT UNSIGNED NULL,
    entry_date DATE NOT NULL,
    description VARCHAR(500) NOT NULL,
    cents BIGINT NOT NULL,
    pred_account CHAR(4) NULL,
    pred_vat VARCHAR(4) NULL,
    final_account CHAR(4) NOT NULL,
    final_vat VARCHAR(4) NOT NULL,
    final_counterparty VARCHAR(80) NOT NULL DEFAULT '',
    changed TINYINT(1) NOT NULL,
    created_at DATETIME NOT NULL,
    KEY ix_corr_ws (workspace_id, id),
    CONSTRAINT fk_corr_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,

  `CREATE TABLE IF NOT EXISTS audit_log (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    workspace_id BIGINT UNSIGNED NOT NULL,
    ts DATETIME NOT NULL,
    actor VARCHAR(10) NOT NULL,
    action VARCHAR(30) NOT NULL,
    entry_id BIGINT UNSIGNED NULL,
    detail VARCHAR(300) NULL,
    KEY ix_audit_ws (workspace_id, id),
    CONSTRAINT fk_audit_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,

  // Lines sent to the model per workspace per UTC day (cost control) and across the whole demo.
  `CREATE TABLE IF NOT EXISTS usage_daily (
    workspace_id BIGINT UNSIGNED NOT NULL,
    usage_day DATE NOT NULL,
    lines_used INT NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, usage_day),
    CONSTRAINT fk_usage_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
  ) ${TABLE_OPTS}`,

  `CREATE TABLE IF NOT EXISTS usage_global (
    usage_day DATE NOT NULL PRIMARY KEY,
    lines_used INT NOT NULL DEFAULT 0
  ) ${TABLE_OPTS}`,
];

/** Idempotent: safe to run on every start. */
async function migrate() {
  for (const sql of SCHEMA) await pool.query(sql);
}

async function close() { await pool.end(); }

module.exports = { pool, query, one, tx, migrate, close, SCHEMA };
