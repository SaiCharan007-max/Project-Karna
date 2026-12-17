# KARNA Development & Setup Guide

This guide explains how to set up, configure, test, and run Project KARNA locally.

---

## 1. Prerequisites

- **Node.js**: v20+ recommended (verified on Node.js v24.19.0; ESM `"type": "module"`).
- **PostgreSQL**: v14+ (local or container) with an empty database created for KARNA.
- **Redis**: v6+ (required by BullMQ workers and schedulers; tests use Redis DB `15`).
- **Supabase Project**: Used for user Authentication (`Email` provider enabled). Database metadata and local files stay on PostgreSQL and local disk — do **not** configure Supabase Storage for KARNA files.

---

## 2. Install Dependencies

Clone the repository and install dependencies for both `server` and `client`:

```bash
git clone https://github.com/SaiCharan007-max/Project-Karna.git
cd Project-Karna
```

**Backend:**
```bash
cd server
npm install
```

**Frontend:**
```bash
cd ../client
npm install
```

---

## 3. Environment Configuration

Never commit real `.env` files or secrets (`.gitignore` excludes `.env` and `.env.*`).

### Backend (`server/.env`)

Create `server/.env` (see [server/.env.example](../server/.env.example) for variable names):

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | Yes | Express listen port (default `3000`) |
| `NODE_ENV` | Optional | `development` or `production` |
| `DB_HOST` | Yes | PostgreSQL host (e.g. `localhost`) |
| `DB_PORT` | Yes | PostgreSQL port (e.g. `5432`) |
| `DB_NAME` | Yes | PostgreSQL database name |
| `DB_USER` | Yes | PostgreSQL username |
| `DB_PASSWORD` | Yes | PostgreSQL password |
| `REDIS_URL` | Yes | Redis connection URL (e.g. `redis://127.0.0.1:6379`) |
| `FRONTEND_URL` | Yes | Allowed CORS origin(s), comma-separated (e.g. `http://localhost:5173`) |
| `SUPABASE_URL` | Yes | Supabase Project URL (`https://<project-ref>.supabase.co`) |
| `SUPABASE_PUBLISHABLE_KEY` | Yes | Supabase public publishable (or `anon`) key used with `getUser(token)` |

Optional tuning variables read by [chunkVerificationJobs.js](../server/src/constants/chunkVerificationJobs.js):
- `MAX_VERIFICATION_ATTEMPTS` (default `5`)
- `STALE_ASSEMBLY_TIMEOUT_SECONDS` (default `120`)
- `UPLOAD_EXPIRATION_SECONDS` (default `86400`)
- `TEMP_FILE_MIN_AGE_MS` (default `300000`)

> **Security rule:** Never configure `SUPABASE_SECRET_KEY` / `service_role` keys in frontend files, and backend JWT validation uses only `SUPABASE_PUBLISHABLE_KEY`.

### Frontend (`client/.env`)

Create `client/.env`:

| Variable | Required | Description |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | Yes | Supabase Project URL (`https://<project-ref>.supabase.co`) |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Yes | Supabase public publishable (or `anon`) key |
| `VITE_API_URL` | Optional | Backend origin if not using Vite's `/files` proxy (`http://localhost:3000`) |

> **Important:** Vite only exposes variables prefixed with `VITE_` to browser code. Missing `VITE_` or putting an API key into `VITE_SUPABASE_URL` triggers a configuration screen in `AuthScreen`.

### Supabase Auth Settings
In **Supabase Dashboard → Authentication → URL Configuration**:
- Add your local frontend URL (e.g. `http://localhost:5173`) to **Site URL** and **Redirect URLs** so email verification and password recovery links return to the application.

---

## 4. Database Setup & Migrations

Use [server/scripts/runSql.js](../server/scripts/runSql.js) to apply SQL files against the database configured in `server/.env`.

### Option A — Fresh Database
Applies the full schema including `uploads`, `upload_chunks`, `chunk_upload_attempts`, constraints, `owner_id`, and indexes:

```bash
cd server
node scripts/runSql.js src/database/schema.sql
```

### Option B — Existing Pre-Auth Database
Run incremental migrations in order (all migrations are idempotent):

```bash
cd server
node scripts/runSql.js src/database/migrations/001_chunk_upload_integrity.sql
node scripts/runSql.js src/database/migrations/002_chunk_verification_attempts.sql
node scripts/runSql.js src/database/migrations/003_upload_owner_id.sql
```

### Legacy Row Handling
`003_upload_owner_id.sql` adds `owner_id UUID` as nullable without modifying existing rows. Existing records with `owner_id IS NULL` remain preserved in PostgreSQL and are inaccessible (`404`) through authenticated API endpoints rather than being assigned to arbitrary users.

---

## 5. Redis Setup

Ensure Redis is running and reachable at `REDIS_URL` before starting the backend (for example via local Redis service, WSL, or Docker):

```bash
docker run -d --name karna-redis -p 6379:6379 redis:7-alpine
```

If Redis is temporarily stopped after startup, Express stays responsive: chunks continue saving to PostgreSQL (`202 Accepted`), and schedulers reconcile automatically once Redis reconnects.

---

## 6. Running the Application Locally

Start the backend (API + BullMQ workers + schedulers) and frontend dev server in separate terminals:

**Terminal 1 — Backend (`nodemon src/server.js`):**
```bash
cd server
npm run dev
```

**Terminal 2 — Frontend (Vite dev server on `http://localhost:5173`):**
```bash
cd client
npm run dev
```

Vite proxies `/files/*` requests to `VITE_API_URL` or `http://localhost:3000` (configured in [client/vite.config.js](../client/vite.config.js)).

**Production frontend build check:**
```bash
cd client
npm run build
```

---

## 7. Running Tests

### Backend Tests
Backend tests create isolated throwaway schemas in PostgreSQL (`tests/helpers/testDb.js`) and use Redis DB `15`. Run them sequentially (`--test-concurrency=1`) so Redis DB `15` recovery tests do not collide:

**PowerShell:**
```powershell
cd server
$files = Get-ChildItem -Path tests -Filter "*.test.js" | Sort-Object Name | ForEach-Object { $_.FullName }
node --test --test-concurrency=1 @files
```

**macOS / Linux / Git Bash:**
```bash
cd server
node --test --test-concurrency=1 tests/*.test.js
```

### Frontend Tests
Runs unit/integration checks for `uploadsApi` (Bearer token attachment, `401` refresh retry, HTTP/network error mapping) and `resumableUpload` (`64 MiB` chunking & `localStorage` session matching):

```bash
cd client
node --test tests/uploadsApi.test.js
```
