-- =====================================================================
-- Ledger AI: MySQL schema
--
-- Tested on MySQL 8.0. Safe to run more than once (every statement is
-- CREATE TABLE IF NOT EXISTS).
--
-- Run it against an existing, empty database:
--     mysql -h HOST -u USER -p DATABASE_NAME < schema.sql
-- or paste it into any MySQL client (DBeaver, TablePlus, phpMyAdmin, Dokploy).
--
-- The app also creates these tables by itself on start. Use this file when
-- the app's database user cannot create tables: load it once with an admin
-- user, then start the app with MYSQL_AUTO_MIGRATE=false.
-- =====================================================================

-- Optional: create the database first (skip if it already exists).
-- CREATE DATABASE ledger_ai CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
-- USE ledger_ai;

SET NAMES utf8mb4;

-- users: Accounts created with Save my work. Passwords are stored as scrypt hashes.
CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(254) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    created_at DATETIME NOT NULL,
    UNIQUE KEY uq_users_email (email)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- workspaces: One private workspace per visitor. user_id stays NULL for guests.
CREATE TABLE IF NOT EXISTS workspaces (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NULL,
    created_at DATETIME NOT NULL,
    last_seen_at DATETIME NOT NULL,
    UNIQUE KEY uq_workspaces_user (user_id),
    KEY ix_workspaces_guest_seen (user_id, last_seen_at),
    CONSTRAINT fk_ws_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- sessions: Only a SHA-256 of the cookie token is stored.
CREATE TABLE IF NOT EXISTS sessions (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- entries: Journal entries. cents is signed fils (negative = money out). Posted entries are never edited: a correction voids the row and adds a new one.
CREATE TABLE IF NOT EXISTS entries (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- journal_lines: Debit and credit lines of each entry, in fils.
CREATE TABLE IF NOT EXISTS journal_lines (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    entry_id BIGINT UNSIGNED NOT NULL,
    account CHAR(4) NOT NULL,
    debit BIGINT NOT NULL DEFAULT 0,
    credit BIGINT NOT NULL DEFAULT 0,
    KEY ix_lines_entry (entry_id),
    CONSTRAINT fk_lines_entry FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- vendor_rules: Remembered vendors, per workspace and money direction.
CREATE TABLE IF NOT EXISTS vendor_rules (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- corrections: Human-verified lines, exported as training data.
CREATE TABLE IF NOT EXISTS corrections (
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
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- audit_log: Who or what did what, and when.
CREATE TABLE IF NOT EXISTS audit_log (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    workspace_id BIGINT UNSIGNED NOT NULL,
    ts DATETIME NOT NULL,
    actor VARCHAR(10) NOT NULL,
    action VARCHAR(30) NOT NULL,
    entry_id BIGINT UNSIGNED NULL,
    detail VARCHAR(300) NULL,
    KEY ix_audit_ws (workspace_id, id),
    CONSTRAINT fk_audit_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- usage_daily: Lines sent to the model per workspace per UTC day (daily limits).
CREATE TABLE IF NOT EXISTS usage_daily (
    workspace_id BIGINT UNSIGNED NOT NULL,
    usage_day DATE NOT NULL,
    lines_used INT NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, usage_day),
    CONSTRAINT fk_usage_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- usage_global: Lines sent to the model across the whole demo per UTC day (global ceiling).
CREATE TABLE IF NOT EXISTS usage_global (
    usage_day DATE NOT NULL PRIMARY KEY,
    lines_used INT NOT NULL DEFAULT 0
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =====================================================================
-- Optional: a least-privilege user for the running app.
-- Replace the password. Use the same values in MYSQL_USER and MYSQL_PASSWORD.
-- With this user, set MYSQL_AUTO_MIGRATE=false.
-- =====================================================================
-- CREATE USER 'ledger_app'@'%' IDENTIFIED BY 'change-me';
-- GRANT SELECT, INSERT, UPDATE, DELETE ON ledger_ai.* TO 'ledger_app'@'%';
-- FLUSH PRIVILEGES;
