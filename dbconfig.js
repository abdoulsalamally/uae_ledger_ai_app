'use strict';
/**
 * Database settings come from separate environment variables (no connection URL):
 *   MYSQL_HOST            required
 *   MYSQL_USER            required
 *   MYSQL_DATABASE_NAME   required
 *   MYSQL_PASSWORD        optional (empty by default)
 *   MYSQL_PORT            optional (3306)
 * Optional security settings (MySQL 8 creates users with the caching_sha2_password plugin, which
 * needs a TLS connection or the server's public key to log in):
 *   MYSQL_SSL=true                          connect over TLS
 *   MYSQL_SSL_REJECT_UNAUTHORIZED=false     accept a self-signed certificate (only with MYSQL_SSL=true)
 *   MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true   allow login without TLS. Only on a private network such as
 *                                           the Docker network between your app and your MySQL container.
 * Separate variables mean passwords with characters like @ : / # ? need no escaping.
 */
const REQUIRED = ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_DATABASE_NAME'];

const missingVars = () => REQUIRED.filter((k) => !process.env[k] || !String(process.env[k]).trim());
const on = (name) => /^(1|true|yes|on)$/i.test(String(process.env[name] || '').trim());
const off = (name) => /^(0|false|no|off)$/i.test(String(process.env[name] || '').trim());

function connectionConfig() {
  const cfg = {
    host: String(process.env.MYSQL_HOST || '').trim(),
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: String(process.env.MYSQL_USER || '').trim(),
    password: process.env.MYSQL_PASSWORD || '',
    database: String(process.env.MYSQL_DATABASE_NAME || '').trim(),
  };
  if (on('MYSQL_SSL')) cfg.ssl = { rejectUnauthorized: !off('MYSQL_SSL_REJECT_UNAUTHORIZED') };
  if (on('MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL')) cfg.allowPublicKeyRetrieval = true;
  return cfg;
}

const describe = () => { const c = connectionConfig(); return `${c.user}@${c.host}:${c.port}/${c.database}${c.ssl ? ' (TLS)' : ''}`; };

/** A plain-language next step for the connection errors people actually hit. */
function hintFor(err) {
  const m = String((err && err.message) || '');
  if (/caching_sha2_password|public key|allowPublicKeyRetrieval/i.test(m)) {
    return 'MySQL 8 needs either TLS or permission to fetch its public key. If the database is on a private network (for example the Docker network on Dokploy), set MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true. Otherwise set MYSQL_SSL=true.';
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(m)) return 'The host name could not be found. On Dokploy, use the internal host name of the MySQL service, not localhost.';
  if (/ECONNREFUSED|ETIMEDOUT/i.test(m)) return 'The database did not answer. Check MYSQL_HOST and MYSQL_PORT, and that the app and database share a network.';
  if (/Access denied for user .* to database/i.test(m)) return 'The user exists but has no permission on that database. Check MYSQL_DATABASE_NAME, or grant access: GRANT ALL ON your_database.* TO your_user.';
  if (/Access denied/i.test(m)) return 'The user name or password was refused. Check MYSQL_USER and MYSQL_PASSWORD.';
  if (/Unknown database/i.test(m)) return 'That database does not exist yet. Create it first (see the README).';
  return '';
}

module.exports = { connectionConfig, missingVars, describe, hintFor, REQUIRED };
