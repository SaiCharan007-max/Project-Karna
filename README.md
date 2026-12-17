# Project KARNA (`v1.0`)

**KARNA** is a fault-tolerant, single-node file storage and resumable upload system built with **Node.js**, **Express**, **PostgreSQL**, **Redis + BullMQ**, **React + Vite**, and **Supabase Auth**.

KARNA separates durable upload state (PostgreSQL) from asynchronous verification triggers (Redis/BullMQ) and local filesystem byte storage (`storage/temp`, `storage/chunks`, `storage/finished`). It prioritizes correctness under retries, duplicate requests, worker crashes, concurrent completions, and temporary Redis outages.

> **Scope note:** KARNA `v1.0` implements authenticated, user-isolated single-node file storage with streaming normal uploads and 64 MiB resumable chunked uploads. Distributed multi-node replication and AI/RAG pipelines are **future roadmap items** and are **not** implemented yet.

---

## Key Features Implemented

### Authentication & Ownership
- **Supabase Email/Password Auth**: Signup, email verification confirmation + resend, login, forgot password, password recovery update, and logout via `@supabase/supabase-js`.
- **Stateless Server JWT Verification**: Express middleware (`requireAuth`) validates `Authorization: Bearer <token>` on every request using `supabase.auth.getUser(token)`, attaches `{ id, email }` to `req.user`, returns `401` for missing/malformed/invalid/expired tokens, and ignores any user ID supplied by the client.
- **Database-Level Ownership Isolation**: Every upload/file row stores `owner_id` (Supabase user UUID). Listing, storage usage, metadata, chunk uploads, status polling, completion, download, rename, and deletion queries are all scoped to `owner_id = req.user.id`.

### Upload Engine & Integrity Validation
- **Normal Streaming Multipart Upload (`POST /files/upload`)**: Parses uploads with Busboy and Node.js `stream.pipeline`, computes SHA-256 on the fly without buffering files into memory, maintains a 20-second activity heartbeat, and atomically moves verified files into `storage/finished`.
- **64 MiB Resumable Chunked Uploads**: Splits files in the browser with `Blob.slice()` into 64 MiB (`67,108,864` byte) chunks, computes SHA-256 per chunk and for the whole file, and uploads raw binary chunks idempotently.
- **Three Layers of Integrity Verification**:
  1. **Per-chunk worker verification**: Background worker checks byte size and SHA-256 before moving `.uploading` → `.part` and committing to `upload_chunks`.
  2. **Assembly-time chunk verification**: Final assembly re-validates every recorded `.part` file on disk before concatenating into `storage/temp`.
  3. **Whole-file SHA-256 validation**: Final assembled file size and SHA-256 are verified before moving into `storage/finished` and marking the upload `completed`.
- **Concurrency & Recovery**:
  - Row locks (`FOR UPDATE`), fencing tokens (`claim_token`, `assembly_token`), unique constraints, and `30s` leases protect against stale workers and concurrent `/complete` requests.
  - Redis outages do not block `PUT /chunks` responses (`202 Accepted`); pending attempts remain durable in PostgreSQL and are reconciled automatically when Redis reconnects.

### Frontend Workspace
- Protected React + Vite SaaS interface with collapsible sidebar, top navigation bar, profile menu, and responsive mobile drawer:
  - **Overview**: Account storage metrics (`usedBytes`, `completedFiles`, `activeUploads`, `failedUploads`, `missingFiles`), recent completed files, and upload activity.
  - **My Files**: Grid/list toggle, search (`/` or `Ctrl+K`), status filter, sorting (`date`, `name`, `size`), inline previews (image, PDF, video, audio, text up to 1 MB) and authenticated downloads, file inspector drawer, rename, and delete confirmation.
  - **Uploads**: Drag-and-drop dropzone, protocol switch (Resumable 64 MiB chunks or Normal Multipart for files `< 64 MiB`), pause/resume/retry/cancel controls, dual accepted/verified progress bars, and `localStorage` reload recovery.
  - **Settings**: User profile details, inline password update, password reset email trigger, and sign out.

---

## Technology Stack

| Layer | Technology |
| --- | --- |
| **Frontend** | React 19, Vite 8 (`@vitejs/plugin-react`), `@supabase/supabase-js` |
| **Backend** | Node.js (ESM), Express 5, Busboy, Node.js Streams |
| **Database** | PostgreSQL (`pg`) |
| **Queue & Scheduling** | Redis (`ioredis`), BullMQ (`Queue`, `Worker`, `upsertJobScheduler`) |
| **Authentication** | Supabase Auth (client SDK + server `getUser(token)` verification) |
| **Storage** | Local filesystem (`server/storage/{temp,chunks,finished}`) |
| **Testing** | Node.js built-in test runner (`node --test`), `vite build` |

---

## Architecture

PostgreSQL is the **source of truth** for upload sessions, verified chunks, active chunk attempts, and file ownership. Redis/BullMQ triggers background verification and periodic recovery sweeps, while binary payloads live on the local filesystem.

```mermaid
flowchart LR
    Browser["React + Vite Client<br/>(64 MiB Blob.slice + SHA-256)"]
    Supa["Supabase Auth<br/>(Email/Password + JWT)"]
    API["Express API<br/>(requireAuth + Controllers/Services)"]
    PG[("PostgreSQL<br/>uploads, upload_chunks,<br/>chunk_upload_attempts")]
    Redis[("Redis + BullMQ<br/>chunk-verification &<br/>recovery queues")]
    Worker["BullMQ Workers<br/>(Verify, Recover, Cleanup)"]
    Disk[("Local Filesystem<br/>storage/temp, chunks, finished")]

    Browser -- "Sign up / Sign in" --> Supa
    Browser -- "HTTPS + Bearer JWT" --> API
    API -- "getUser(token)" --> Supa
    API -- "SQL + Row Locks" --> PG
    API -- "Stream chunks / files" --> Disk
    API -. "Best-effort enqueue" .-> Redis
    Redis --> Worker
    Worker -- "Claim & verify chunks / recover" --> PG
    Worker -- "Verify / rename / cleanup" --> Disk
```

Detailed architectural walkthroughs and interview-oriented explanations are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Upload Lifecycles

### 1. Normal Multipart Upload
1. Client sends `POST /files/upload` with `Authorization`, `Idempotency-Key`, `expected-size`, and `expected-hash` headers and `multipart/form-data` body.
2. Express validates the JWT (`req.user.id`), parses the file stream via Busboy, and streams bytes directly to `storage/temp/<uploadId>.tmp` while computing byte count and SHA-256.
3. A `20s` heartbeat renews `updated_at` in PostgreSQL so slow uploads are not marked stale (`60s` threshold).
4. Once `actualHash === expectedHash` and `size === expectedSize`, the server locks the `uploads` row (`FOR UPDATE`), renames `.tmp` → `storage/finished/<uploadId><ext>`, and commits `status = 'completed'`.

### 2. Resumable Chunked Upload

```mermaid
sequenceDiagram
    participant C as React Client
    participant A as Express API
    participant P as PostgreSQL
    participant Q as Redis / BullMQ
    participant W as Verification Worker
    participant D as Local Disk

    C->>C: Compute whole-file SHA-256 (streaming)
    C->>A: POST /files/uploads (Idempotency-Key, metadata)
    A->>P: INSERT uploads (status='initiated', owner_id=req.user.id)
    A-->>C: 201 { uploadId, chunkSize: 67108864, totalChunks }

    loop For each missing 64 MiB chunk
        C->>C: Slice chunk + compute chunk SHA-256
        C->>A: PUT /files/uploads/:id/chunks/:n (X-Chunk-Hash, binary stream)
        A->>P: Lock upload, INSERT chunk_upload_attempts (status='streaming')
        A->>D: Stream to storage/chunks/:id/:n.:attemptId.uploading
        A->>P: Mark status='pending_verification'
        A--)Q: Enqueue verify-chunks (non-blocking if Redis is down)
        A-->>C: 202 { uploadId, chunkNumber, status: "pending_verification" }
    end

    W->>P: Claim pending attempt (claim_token + 30s lease)
    W->>D: Verify size + SHA-256, rename to :n.part
    W->>P: In one tx: INSERT upload_chunks, DELETE attempt

    C->>A: GET /files/uploads/:id/status (poll until missing/pending empty)
    C->>A: POST /files/uploads/:id/complete
    A->>P: Lock upload, set status='assembling', assembly_token
    A->>D: Re-verify .part files, stream into temp, compute final SHA-256
    A->>P: Re-verify assembly_token under lock, rename to finished/, mark completed
    A-->>C: 200 { uploadId, status: "completed" }
```

---

## Database Design

Defined in [server/src/database/schema.sql](server/src/database/schema.sql) and incremental migrations under [server/src/database/migrations/](server/src/database/migrations):

| Table | Purpose | Key Constraints & Indexes |
| --- | --- | --- |
| `uploads` | Master upload & file metadata (`normal` when `chunk_size`/`total_chunks` are `NULL`; `resumable` when both are non-null) | `idempotency_key` `UNIQUE`, `owner_id UUID`, `assembly_token UUID`, status `CHECK`, layout `CHECK`, indexes on `(status, updated_at)` and `(owner_id, created_at DESC)` |
| `upload_chunks` | Verified immutable chunks (`status = 'uploaded'`) ready for assembly | `FOREIGN KEY (upload_id)` `ON DELETE CASCADE`, `UNIQUE (upload_id, chunk_number)` |
| `chunk_upload_attempts` | Active `'streaming'` or `'pending_verification'` chunk attempts with claim fencing & retry counter | `FOREIGN KEY (upload_id)` `ON DELETE CASCADE`, `UNIQUE (upload_id, chunk_number)`, `claim_token`, `lease_expires_at`, `verification_attempts >= 0` |

---

## API Reference

All `/files/*` routes require `Authorization: Bearer <supabase_access_token>` and enforce `owner_id = req.user.id`. Unauthorized requests return `401`; cross-user resource lookups return `404`; cross-user `Idempotency-Key` collisions return `409`.

| Method | Route | Auth | Purpose | Request | Success Response |
| --- | --- | --- | --- | --- | --- |
| `GET` | `/health` | Public | Health check | — | `200` `{ "status": "OK" }` |
| `POST` | `/files/upload` | Bearer JWT | Normal streaming upload | Headers: `Idempotency-Key` (UUID), `expected-size`, `expected-hash`; Body: `multipart/form-data` (`file`) | `201` `{ "success": true, "id", "path", "size" }` (`200` on idempotent completed replay) |
| `POST` | `/files/uploads` | Bearer JWT | Initialize resumable upload | Header: `Idempotency-Key` (UUID); JSON `{ fileName, mimeType?, expectedSize, expectedHash }` | `201` / `200` `{ uploadId, status, chunkSize, totalChunks }` |
| `PUT` | `/files/uploads/:fileId/chunks/:chunkId` | Bearer JWT | Upload raw binary chunk | Header: `X-Chunk-Hash` (SHA-256 hex); Body: raw binary bytes | `202` `{ uploadId, chunkNumber, status: "pending_verification" }` |
| `GET` | `/files/uploads/:fileId/status` | Bearer JWT | Query chunk progress | — | `200` `{ uploadId, status, totalChunks, uploadedChunks, uploadingChunks, pendingVerificationChunks, missingChunks }` |
| `POST` | `/files/uploads/:fileId/complete` | Bearer JWT | Assemble & finalize upload | — | `200` `{ uploadId, status: "completed", size, hash }` (`409` if chunks pending/missing) |
| `GET` | `/files` | Bearer JWT | List user's files & usage | Query: `q`, `sortBy` (`name\|size\|date`), `sortOrder` (`asc\|desc`), `status`, `limit`, `offset` | `200` `{ files, total, limit, offset, storageUsage }` |
| `GET` | `/files/usage` | Bearer JWT | User storage summary | — | `200` `{ usedBytes, completedFiles, activeUploads, missingFiles, failedUploads }` |
| `GET` | `/files/:id/meta` | Bearer JWT | File metadata DTO | — | `200` `{ id, name, mimeType, extension, size, expectedSize, hash, status, chunkSize, totalChunks, verifiedChunks, createdAt, updatedAt }` |
| `GET` | `/files/:id` | Bearer JWT | Download or inline stream | Query: `inline=1` (optional); Header: `Range` (optional byte range) | `200` / `206` binary stream with `Content-Disposition` |
| `PATCH` | `/files/:id` | Bearer JWT | Rename file metadata | JSON `{ name }` | `200` updated file DTO |
| `DELETE` | `/files/:id` | Bearer JWT | Delete upload/file & disk files | — | `200` `{ "deleted": true, "id" }` |

---

## Project Structure

```text
Project-Karna/
├── client/                         # React + Vite frontend
│   ├── src/
│   │   ├── api/uploadsApi.js       # Centralized authenticated HTTP/XHR client (401 refresh + error mapping)
│   │   ├── components/             # AuthScreen, Sidebar, TopBar, OverviewPage, FileExplorer, UploadsPage, UploadDrawer, FileModals, SettingsPage, Icons
│   │   ├── context/AuthContext.jsx # Supabase auth session & action provider
│   │   ├── lib/                    # supabase.js, resumableUpload.js (64 MiB chunker + localStorage state), sha256.js, formatters.js
│   │   ├── App.jsx                 # Auth gate & workspace shell
│   │   └── styles.css              # Application design system
│   ├── tests/uploadsApi.test.js    # API client & chunking unit tests
│   ├── index.html
│   ├── package.json
│   └── vite.config.js              # Dev server proxy (/files -> VITE_API_URL)
├── docs/
│   ├── ARCHITECTURE.md             # Deep architecture, failure handling, & future roadmap
│   └── DEVELOPMENT.md              # Local setup, migrations, env vars, & test guide
├── server/                         # Express backend + BullMQ workers
│   ├── scripts/runSql.js           # SQL schema/migration runner
│   ├── src/
│   │   ├── config/                 # db.js, bullmq.js, supabase.js
│   │   ├── constants/              # chunkSize.js (64 MiB), chunkVerificationJobs.js
│   │   ├── controllers/            # files, chunks, fileRetrieval
│   │   ├── database/               # schema.sql + migrations/001..003
│   │   ├── middleware/             # auth.middleware.js, errorHandler.js
│   │   ├── queues/                 # chunkVerification.queue.js, fileUploadRecovery.queue.js
│   │   ├── repositories/           # PostgreSQL queries & transactions
│   │   ├── routes/                 # health, files, chunks, fileRetrieval
│   │   ├── schedulers/             # fileUpload.schedulers.js
│   │   ├── service/                # files, chunks, chunkVerification, chunkRecovery, fileUploadRecovery, fileRetrieval
│   │   ├── workers/                # chunkVerification.worker.js, fileUploadRecovery.worker.js
│   │   ├── app.js                  # Express app factory & route protection
│   │   └── server.js               # Startup & graceful shutdown
│   ├── tests/                      # Automated unit, repository, migration, auth, resilience, and E2E integration tests
│   ├── .env.example
│   └── package.json
├── .gitignore
└── README.md
```

---

## Local Setup

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for complete step-by-step instructions. Summary:

1. Ensure **Node.js**, **PostgreSQL**, **Redis**, and a **Supabase** project are available.
2. Configure environment variables (see [server/.env.example](server/.env.example)):
   - `server/.env`: `PORT`, `NODE_ENV`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `REDIS_URL`, `FRONTEND_URL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`
   - `client/.env`: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, optional `VITE_API_URL`
3. Install dependencies and apply database schema/migrations:
   ```bash
   cd server && npm install
   node scripts/runSql.js src/database/schema.sql
   # Or on an existing database:
   # node scripts/runSql.js src/database/migrations/003_upload_owner_id.sql
   ```
4. Start backend and frontend dev servers in separate terminals:
   ```bash
   cd server && npm run dev
   ```
   ```bash
   cd client && npm install && npm run dev
   ```

---

## Testing

Backend tests run with isolated throwaway PostgreSQL schemas and Redis DB `15` (so development data in `public` is not altered).

- **Backend suite** (10 test files, run sequentially due to shared Redis DB `15` recovery tests):
  ```powershell
  cd server
  $files = Get-ChildItem -Path tests -Filter "*.test.js" | Sort-Object Name | ForEach-Object { $_.FullName }
  node --test --test-concurrency=1 @files
  ```
  Verified result: **93 passed, 0 failed, 0 skipped**. (Note: `auth.test.js` mocks `supabase.auth.getUser` for offline determinism.)
- **Frontend client tests**:
  ```bash
  cd client && node --test tests/uploadsApi.test.js
  ```
  Verified result: **4 passed, 0 failed, 0 skipped**.
- **Frontend production build**:
  ```bash
  cd client && npm run build
  ```
  Verified result: builds cleanly (`76 modules transformed`).

---

## Current Limitations

- **Single-node local storage**: Files and chunks are written only to `server/storage/` on one host; there is no multi-node replication yet.
- **Single-session `localStorage` resumability**: `karna-resumable-session` stores one active resumable upload per browser; reloading mid-queue requires re-selecting the local file so the browser can read remaining byte slices.
- **Buffered authenticated downloads/previews**: Because HTML `<a>`, `<img>`, `<iframe>`, `<video>`, and `<audio>` tags cannot attach `Authorization` headers, the frontend fetches protected files via `fetch()` into in-memory `Blob` URLs.
- **State-driven view navigation**: Switching between Overview, My Files, Uploads, and Settings is kept in React state rather than URL paths.
- **Legacy pre-auth rows**: Rows in `uploads` with `owner_id IS NULL` are preserved in PostgreSQL and remain inaccessible (`404`) through user-authenticated APIs.

---

## Roadmap

Future directions (documented architecturally in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#future-architecture-roadmap), **not implemented** in `v1.0`):

1. **Distributed Storage**: Storage node registration, heartbeats, placement metadata, multi-node chunk replication, and automated node failure recovery.
2. **RAG & Document Intelligence**: Asynchronous document text extraction, semantic chunking, embedding generation, vector indexing, and grounded LLM retrieval with citations.
