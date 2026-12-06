# Ledger AI: AI bookkeeper for UAE SMEs

Upload a bank statement. A **fine-tuned 3B model** classifies each line, a **deterministic ledger engine** does the accounting, and anything uncertain waits for a human. One correction teaches the system a vendor.

```
bank CSV -> vendor memory -(known)--------------------------------+
               | (unknown)                                         v
               +-> fine-tuned model (vLLM) -> validator -> posting engine -> ledger / trial balance
                        | invalid or unsure          |
                        +-----------> review queue <-+ -> human fixes -> vendor rule + training data
```

**Design rule:** the model returns only `{account, vat, counterparty, needs_review}`. All amounts, VAT splits and debit/credit lines are computed in integer fils by `engine.js`, so a model mistake can mis-categorize a line but can never unbalance the books. Posted entries are never edited: a correction voids the entry and posts a new one, with an audit trail.

## Accounts and data privacy

- **No sign-up needed.** The first visit to `/app` creates a private *guest workspace* tied to an HttpOnly cookie. Every table carries `workspace_id`, and every query is scoped to it.
- **Save my work.** Email + password (scrypt-hashed) claims the guest workspace so the data survives. Logging in from another browser switches to the saved workspace.
- **Sessions.** The cookie holds a random token; only its SHA-256 is stored in MySQL.
- **Cleanup.** Guest workspaces unused for `GUEST_TTL_DAYS` (default 7) are deleted with all their data. Accounts are never deleted automatically.

## Cost and abuse protection

Every line sent to the model costs GPU time, so the demo is capped at three levels:

| limit | default | env |
|---|---|---|
| lines per guest per day | 150 | `GUEST_DAILY_LINES` |
| lines per signed-in user per day | 500 | `USER_DAILY_LINES` |
| lines for the whole demo per day (hard ceiling) | 5000 | `GLOBAL_DAILY_LINES` |
| lines per upload | 300 | `MAX_ROWS` |
| uploads per IP per hour | 12 | `UPLOADS_PER_HOUR_PER_IP` |
| new guest workspaces per IP per hour | 20 | `GUESTS_PER_HOUR_PER_IP` |
| login attempts per IP and per account / 15 min | 10 | `LOGIN_ATTEMPTS_PER_15_MIN` |

Daily counters reset at midnight UTC and are **not** refunded by "Reset all data". The per-IP limits live in process memory (fine for one container; use the proxy's limiter or Redis if you run several).

## Run it locally

Needs Node 18+ and a MySQL 8 database you can create tables in. (Tested on MySQL 8.0. MariaDB has not been tested.)

Copy `.env.example` to a new file named `.env` (exactly that name, in the folder that contains `server.js`) and fill in your values:

```
MYSQL_HOST=127.0.0.1
MYSQL_USER=root
MYSQL_PASSWORD=YOURPASSWORD
MYSQL_DATABASE_NAME=ledger_ai
```
Then:
```
mysql -u root -p -e "CREATE DATABASE ledger_ai CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
npm install
npm start
```
The app reads `.env` on start. Real environment variables (Dokploy, Docker, `set` in a terminal) always win over the file. If a value contains ` #` or spaces, put it in "quotes". `MYSQL_PORT` is optional (default 3306), and `MYSQL_PASSWORD` may be empty. If login fails with a `caching_sha2_password` error, see "MySQL 8 login" below. If `MYSQL_HOST`, `MYSQL_USER` or `MYSQL_DATABASE_NAME` is missing, the app refuses to start and names the missing ones. Tables are created automatically on start. Open http://localhost:3000. Without `MODEL_URL` the app uses a clearly labelled **mock classifier**.

To use your model: `set MODEL_URL=https://YOUR-URL/v1` and `set MODEL_KEY=YOUR_KEY`.

## Deploy on Dokploy

1. Create a database (for example `ledger_ai`) and a user for it on your MySQL instance. The simplest is `GRANT ALL ON ledger_ai.* TO 'ledger_user'@'%'`. At minimum it needs `CREATE`, `ALTER`, `INDEX`, `REFERENCES`, `SELECT`, `INSERT`, `UPDATE`, `DELETE`.
2. In Dokploy create an **Application** from this repository. Build type **Dockerfile** (included). Port **3000**.
3. In **Environment** set `MYSQL_HOST` (the **internal** host name of your MySQL service on the same Docker network), `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE_NAME` and **`MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true`**, plus `MODEL_URL`, `MODEL_KEY` and `TRUST_PROXY=1`. See `.env.example`.
4. Add your domain and enable HTTPS. Cookies are marked `Secure` automatically when the request arrives over HTTPS through the proxy.
5. Health check path: `/healthz`.

Run a single replica. The rate limiter is in memory, and MySQL holds all other state.

## Database schema

`schema.sql` holds the 10 tables. The app creates them by itself on start, so running the file is optional. Use it when you want to set the database up by hand, or when the app's database user is not allowed to create tables:

```
mysql -h HOST -u ADMIN_USER -p DATABASE_NAME < schema.sql
```
Safe to run more than once. For a least-privilege setup, run it once as an admin, create a user with `SELECT, INSERT, UPDATE, DELETE` only (the commented block at the end of the file), and start the app with `MYSQL_AUTO_MIGRATE=false`. A test fails if `schema.sql` ever stops matching the code.

## MySQL 8 login

MySQL 8 creates users with the `caching_sha2_password` plugin. Over a connection without TLS the driver refuses to log in unless you allow it. Choose one:

- **Database on the same private Docker network as the app (Dokploy):** set `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true`.
- **Database reached over the internet:** set `MYSQL_SSL=true` (add `MYSQL_SSL_REJECT_UNAUTHORIZED=false` only for a self-signed certificate).

If the app cannot connect, it prints the error and a plain-language hint, then exits.

## Tests

```
npm test                       # 16 engine tests (no database needed), API tests skipped
set TEST_MYSQL_HOST=127.0.0.1
set TEST_MYSQL_USER=root
set TEST_MYSQL_PASSWORD=YOURPASSWORD
npm test                       # also runs 27 API tests against a throwaway database
```
`TEST_MYSQL_PORT` is optional. The account needs permission to create and drop databases: each run creates its own and removes it at the end. The API tests cover workspace isolation, signup/login/logout, session handling, rate limits, daily caps and cleanup.

## Files
| file | purpose |
|---|---|
| `engine.js` | prompt (byte-identical to training), validation, integer-fils posting, vendor normalisation |
| `model.js` | OpenAI-compatible client with guided JSON; labelled mock mode |
| `csv.js` | statement parser (Amount or Debit/Credit columns, day-first dates) |
| `schema.sql` | the 10 MySQL tables, to run by hand (optional) |
| `env.js` | loads `.env` (real environment variables win) |
| `dbconfig.js`, `db.js` | MYSQL_* settings, MySQL pool, schema migration, transactions |
| `auth.js` | guest workspaces, accounts, sessions, cleanup |
| `limits.js`, `config.js` | rate limiter and tunable limits |
| `server.js` | API |
| `public/index.html` | landing page |
| `public/app.html` | the app |
| `data/eval_results.json` | benchmark numbers shown on the results tab |

## Known limits
- Benchmarks use synthetic data from the same generator as training; real statements will score lower.
- The model auto-posts some unseen-vendor lines with full confidence (auto-post precision 94.5%). Vendor memory fixes a vendor after one correction; confidence gating is the next step.
- VAT is simplified (no reverse charge). Not tax advice.
- One company and one AED bank account per workspace. No password reset by email, no email verification (deliberate, to keep sign-up one step).
- CSV only; PDF/receipt OCR is not built.
