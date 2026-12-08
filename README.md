# Ledger AI — AI-Assisted Bookkeeping for UAE SMEs

Ledger AI turns bank-statement CSV files into reviewable bookkeeping entries. A fine-tuned language model proposes transaction classifications; a deterministic accounting engine validates those classifications and creates balanced double-entry postings. Uncertain transactions can be sent to a human review queue.

> **Project status:** Demonstration / engineering portfolio project. It is not production accounting software, tax advice, or a substitute for review by a qualified accountant.

## Why this architecture?

The central design decision is to keep probabilistic language-model output away from financial arithmetic:

- The model proposes only an account, VAT category, counterparty, and review flag.
- Application code validates the proposal against the chart of accounts and transaction direction.
- The ledger engine calculates VAT splits and debit/credit lines using integer fils.
- Every posting is checked for equality between total debits and credits.
- Corrections are represented by voiding the previous posting and creating a replacement, preserving an audit trail.

This makes the model responsible for classification—not arithmetic or ledger integrity.

## Architecture

```mermaid
flowchart TD
    A[Bank statement CSV] --> B[CSV parser]
    B --> C{Known vendor rule?}
    C -->|Yes| D[Vendor memory]
    C -->|No| E[Fine-tuned model via OpenAI-compatible API]
    D --> F[Classification validator]
    E --> F
    F -->|Invalid or uncertain| G[Human review queue]
    F -->|Valid| H[Deterministic ledger engine]
    G -->|Correction| I[Save vendor rule]
    I --> H
    H --> J[Balanced journal entries]
    J --> K[Ledger and trial balance]
```

The application and model-training pipeline are maintained in separate repositories:

- **Application:** this repository — Node.js, Express, and MySQL.
- **Model and training pipeline:** [UAE Ledger fine-tuned Qwen model](https://github.com/abdoulsalamally/uae_ledger_ai_finetuned_model_Qwen2.5-3B-Instruct).

## Project origin and development journey

Ledger AI grew out of an earlier exploration of how a compact language model could understand and classify bank transactions for UAE small businesses. The model research, accounting taxonomy work, synthetic-data generation, fine-tuning experiments, and evaluation pipeline predate the development of this application repository.

The application was built later as the product layer around that earlier model work. It connects model inference to a practical bookkeeping workflow, while keeping financial calculations and ledger integrity inside deterministic application code.

The two repositories therefore document different stages of one connected project—not two unrelated products:

1. **Earlier model engineering:** define the transaction-classification task, build the chart-of-accounts labels and synthetic datasets, fine-tune Qwen 2.5 3B, evaluate its outputs, and prepare an inference endpoint.
2. **Application engineering:** build the CSV ingestion and workspace experience, integrate the model endpoint, validate classifications, apply deterministic VAT and double-entry rules, and support human review.
3. **System integration:** connect the two components through an OpenAI-compatible inference interface, with the model proposing classifications and the application enforcing accounting rules.

GitHub repository creation or publication dates should not be read as the start dates of the underlying work. The model repository preserves the earlier experimentation; this repository documents the later application integration.

### Explore both parts of the project

- [Ledger AI application — Node.js, Express, and MySQL](https://github.com/abdoulsalamally/uae_ledger_ai_app)
- [Ledger AI model engineering — Qwen 2.5 3B fine-tuning and evaluation](https://github.com/abdoulsalamally/uae_ledger_ai_finetuned_model_Qwen2.5-3B-Instruct)

## Key engineering features

### Transaction classification and ledger posting

- CSV import supporting common `Amount` or `Debit/Credit` layouts and multiple date formats.
- Vendor-description normalisation and reusable vendor classification rules.
- Model output parsing and schema / business-rule validation.
- Chart-of-accounts checks, including allowed transaction directions.
- VAT-aware journal posting in integer fils rather than floating-point currency arithmetic.
- Suspense and review handling for invalid or uncertain classifications.
- Corrections that preserve the posting history.

### Workspace isolation and authentication

- A private guest workspace is created on first use; signup is not required to try the demo.
- Optional email/password registration can claim and retain a guest workspace.
- Passwords are hashed with Node.js `scrypt` and per-user salts.
- Session cookies are HttpOnly; the database stores a SHA-256 hash of the session token.
- Data queries are scoped to the current workspace.
- Inactive guest workspaces are removed after the configured retention period.

### Operational safeguards

- Configurable limits for uploads, rows, guest usage, signed-in usage, and total daily model calls.
- Login-attempt throttling and per-IP request limits.
- A labelled mock classifier mode for local development without a model endpoint.
- Docker deployment support and a `/healthz` health-check endpoint.

## Technology stack

| Area | Technologies |
|---|---|
| Backend | Node.js 18+, Express |
| Database | MySQL 8, mysql2 |
| AI inference | Fine-tuned Qwen 2.5 3B, vLLM, OpenAI-compatible API |
| Data handling | CSV parsing, JSON schema / business-rule validation |
| Security | scrypt password hashing, HttpOnly cookies, hashed session tokens, workspace scoping |
| Testing | Node.js built-in test/assert tooling and API integration tests |
| Deployment | Docker, Dokploy |

## Model evaluation

The current stored benchmark evaluates the fine-tuned model on **300 generated UAE-style bank transactions**, including **75 held-out transactions from vendors excluded from the training examples**.

| Metric | Fine-tuned model |
|---|---:|
| Valid JSON output | 100.0% |
| Rule-valid classifications | 100.0% |
| Balanced postings | 100.0% |
| Account classification accuracy | 94.0% |
| VAT classification accuracy | 96.3% |
| Exact-match accuracy | 94.0% |
| Auto-post precision | 94.5% |
| Exact match on unseen vendors | 78.7% |

**How to interpret these results:** the evaluation data is synthetic and generated using the same generator as the training data. These numbers are useful for comparing iterations of this prototype, but they do not establish performance on real bank statements. Real-world statements vary in format, description quality, vendor coverage, and tax treatment. A human review step remains important.

The current demo simplifies UAE VAT treatment (for example, reverse charge is not modelled). The benchmark is not an independent accounting or tax validation.

Detailed benchmark data is in `data/eval_results.json` and in the companion model repository.

## Run locally

### Prerequisites

- Node.js 18 or newer
- MySQL 8
- npm

### 1. Clone and install

```bash
git clone https://github.com/abdoulsalamally/uae_ledger_ai_app.git
cd uae_ledger_ai_app
npm install
```

### 2. Create a database

For example, using the MySQL CLI:

```sql
CREATE DATABASE ledger_ai
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;
```

### 3. Configure environment variables

Copy `.env.example` to `.env` in the repository root and set your local MySQL credentials:

```dotenv
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_USER=your_mysql_user
MYSQL_PASSWORD=your_mysql_password
MYSQL_DATABASE_NAME=ledger_ai
```

To use the fine-tuned model, also configure:

```dotenv
MODEL_URL=https://your-model-endpoint/v1
MODEL_KEY=your-model-api-key
MODEL_NAME=ledger
```

If `MODEL_URL` is not configured, the application uses a clearly labelled mock classifier. Do not commit your `.env` file or real credentials.

### 4. Start the application

```bash
npm start
```

Open [http://localhost:3000](http://localhost:3000).

The application creates its database tables on startup by default. See `schema.sql` and the environment options if you need to manage schema creation separately.

## Run tests

The engine tests run without a database:

```bash
npm test
```

To enable the API integration tests, configure a dedicated test MySQL account with permission to create and drop databases:

```bash
TEST_MYSQL_HOST=127.0.0.1
TEST_MYSQL_USER=your_test_user
TEST_MYSQL_PASSWORD=your_test_password
npm test
```

On Windows PowerShell, set the variables for the current terminal before running `npm test`:

```powershell
$env:TEST_MYSQL_HOST = "127.0.0.1"
$env:TEST_MYSQL_USER = "your_test_user"
$env:TEST_MYSQL_PASSWORD = "your_test_password"
npm test
```

The API tests use a throwaway database and remove it when the test run completes. Do not point these variables at a database containing important data.

## Deploy with Docker / Dokploy

A Dockerfile is included. The container listens on port `3000` and exposes `/healthz` for health checks.

For a Dokploy deployment:

1. Create a MySQL database and a dedicated database user.
2. Deploy this repository as a Dockerfile-based application.
3. Set the required `MYSQL_*` variables and the model endpoint variables in the deployment environment.
4. Set `TRUST_PROXY=1` when running behind the trusted reverse proxy so Express can handle secure cookies and client IPs correctly.
5. Configure the domain and HTTPS termination at the proxy.

Use TLS for database connections over untrusted networks. The public-key retrieval option documented in `.env.example` is intended only for a private Docker network; do not use it as a substitute for TLS over the public internet.

The per-IP limiter is held in process memory. The current deployment design is intended for a single application replica; a multi-replica deployment needs a shared rate-limit store.

## Repository map

| File | Responsibility |
|---|---|
| `server.js` | Express application and HTTP API |
| `engine.js` | Model prompt, classification validation, vendor normalisation, journal posting |
| `model.js` | OpenAI-compatible inference client and mock mode |
| `csv.js` | Bank-statement CSV parsing |
| `auth.js` | Guest workspaces, accounts, password hashing, and sessions |
| `db.js`, `dbconfig.js` | MySQL access, transactions, and schema setup |
| `schema.sql` | Database schema |
| `limits.js`, `config.js` | Usage limits and configuration |
| `test-engine.js` | Accounting, parsing, and validation tests |
| `test-api.js` | API and workspace-isolation integration tests |
| `data/eval_results.json` | Stored model benchmark results |
| `public/` | Demo interface |

## Current limitations and next steps

- Synthetic evaluation only; test against appropriately anonymised real statements before making operational claims.
- UAE VAT rules are simplified; reverse charge and other edge cases need qualified accounting review.
- The prototype supports one company and one AED bank account per workspace.
- CSV import is supported; PDF statement extraction and receipt OCR are not implemented.
- Password reset and email verification are not implemented.
- Per-IP throttling is in-memory and needs a shared store before horizontal scaling.
- Improve confidence calibration and review thresholds, then evaluate on a separately collected, consented, and anonymised real-world dataset.

## License

The original application source code and project-authored documentation in this repository are released under the [MIT License](LICENSE), Copyright (c) 2026 abdoulsalamally. Third-party components and assets remain under their own licenses; for example, the IBM Plex Sans font files include a separate license at `public/fonts/LICENSE.txt`. The MIT license does not grant rights to third-party software, fonts, models, or other materials.
