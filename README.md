# Project KARNA (`v1.0`)

**KARNA** is a fault-tolerant file storage and resumable upload platform built with **Node.js**, **Express**, **PostgreSQL**, **Redis + BullMQ**, **React + Vite**, **Supabase Auth**, and pluggable **Local Filesystem** or **Amazon S3 Multipart** storage.

KARNA separates durable upload state (PostgreSQL) from asynchronous verification triggers (Redis/BullMQ) and payload storage (`STORAGE_PROVIDER=local` or `STORAGE_PROVIDER=s3`). It prioritizes data integrity, user isolation, crash recovery, and clean UI/UX across desktop and mobile browsers.

> **Scope note:** KARNA `v1.0` implements authenticated, user-isolated file storage supporting both single-node local filesystem storage (normal multipart + 64 MiB chunked uploads) and direct-to-S3 64 MiB multipart uploads with server-side whole-file SHA-256 verification. Distributed multi-node local replication and AI/RAG pipelines are **future roadmap items** and are **not** implemented yet.

---

## Key Features Implemented

### Authentication & Ownership
- **Supabase Email/Password Auth**: Signup, email verification confirmation + resend, login, forgot password, password recovery update, and sign-out via `@supabase/supabase-js`.
- **Stateless Server JWT Verification**: Express middleware (`requireAuth`) validates `Authorization: Bearer <token>` on every `/files/*` request using `supabase.auth.getUser(token)`, attaches `{ id, email }` to `req.user`, returns `401` for missing/malformed/invalid/expired tokens, and ignores any client-supplied user ID.
- **Database-Level Ownership Isolation**: Every upload/file row stores `owner_id` (Supabase user UUID). Listing, storage usage, metadata, part URLs, uploads, completion, abort, downloads, renames, and deletion queries are scoped to `owner_id = req.user.id`.

### Pluggable Storage (`local` & `s3`)
- **Local Filesystem Provider (`STORAGE_PROVIDER=local`, default)**:
  - **Normal Streaming Multipart (`POST /files/upload`)**: Parses `multipart/form-data` via Busboy and `stream.pipeline`, hashes incrementally without buffering into RAM, maintains a `20s` heartbeat, and moves verified files into `storage/finished`.
  - **64 MiB Resumable Chunks**: Slices files in the browser (`Blob.slice`), uploads binary chunks idempotently (`PUT /files/uploads/:fileId/chunks/:chunkId`), verifies per-chunk SHA-256 in BullMQ workers, re-validates `.part` files during assembly, and verifies the whole-file SHA-256 before completion.
- **Amazon S3 Multipart Provider (`STORAGE_PROVIDER=s3`)**:
  - **Direct Browser-to-S3 Transfers**: Browser slices files into 64 MiB Blob parts and uploads concurrently (`concurrency = 4`) via short-lived presigned `PUT` URLs (`requestChecksumCalculation: "WHEN_REQUIRED"`, no Supabase headers sent to S3).
  - **Authoritative `ListParts` Resumability**: Generates presigned URLs only for missing parts, recovers uploaded parts across browser refreshes, classifies S3 `403` errors accurately (refreshing only expired URLs while failing fast and cancelling sibling in-flight XHRs on fatal authorization errors), and aborts incomplete sessions with quota release.
  - **Post-Completion Server SHA-256 Verification**: `CompleteMultipartUpload` transitions sessions to `PENDING_VERIFICATION`; a BullMQ worker streams `GetObject` incrementally to verify whole-file byte size and SHA-256 before marking the file `AVAILABLE`.
  - **Direct Presigned Downloads & Previews**: Serves short-lived `GetObject` presigned URLs (`GET /files/:id/download-url`) instead of proxying large files through Express.
- **Concurrency & Crash Recovery**:
  - Row locks (`FOR UPDATE`), fencing tokens (`claim_token`, `assembly_token`), owner quota advisory locks, unique constraints, and `30s` leases prevent stale workers or concurrent completions from corrupting state.
  - Temporary Redis outages do not block durable PostgreSQL commits; schedulers reconcile pending work automatically once Redis reconnects.

### Frontend Workspace
- Protected React + Vite interface with collapsible sidebar, sticky top bar, profile menu, **Light & Dark theme system** (`ThemeContext` + pre-paint loader + toggles in `TopBar`, `AuthScreen`, and `SettingsPage`), and responsive mobile layout with safe-area support:
  - **Overview**: Account storage metrics (`usedBytes`, `completedFiles`, `activeUploads`, `failedUploads`, `missingFiles`), recent completed files, and live/server upload activity.
  - **My Files**: Grid/list toggle, search (`/` or `Ctrl+K`), status filter, sorting (`date`, `name`, `size`), inline previews (`resolvePreviewUrl` for S3 presigned URLs or local blobs across image, PDF, video, audio, and text), downloads, metadata inspector drawer, rename, and delete confirmation.
  - **Uploads**: Drag-and-drop dropzone, transfer mode toggle in local mode (Resumable vs Standard), pause/resume/retry/cancel controls, dual accepted/verified progress bars, incomplete session cleanup, and `localStorage` reload recovery.
  - **Settings**: Account profile details, Light/Dark appearance selector, inline password update, password reset email trigger, and sign out.

---

## Technology Stack

| Layer | Technology |
| --- | --- |
| **Frontend** | React 19, Vite 8 (`@vitejs/plugin-react`), `@supabase/supabase-js` |
| **Backend** | Node.js (ESM), Express 5, Busboy, Node.js Streams |
| **Database** | PostgreSQL (`pg`, supports local `DB_*` vars and TLS `DATABASE_URL`) |
| **Queue & Scheduling** | Redis (`ioredis`), BullMQ (`Queue`, `Worker`, `upsertJobScheduler`) |
| **Authentication** | Supabase Auth (client SDK + server `getUser(token)` verification) |
| **Storage** | Local filesystem (`server/storage/{temp,chunks,finished}`) & AWS SDK v3 (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`) |
| **Testing** | Node.js built-in test runner (`node --test`), `vite build` |

---

## Architecture

PostgreSQL is the **source of truth** for upload sessions, verified local chunks, active chunk attempts, S3 session metadata, and file ownership. Redis/BullMQ schedules verification and recovery sweeps, while binary payloads live either on local disk (`local`) or in a private Amazon S3 bucket (`s3`).

```mermaid
flowchart LR
    Browser["React + Vite Client<br/>(64 MiB Blob.slice + SHA-256)"]
    Supa["Supabase Auth<br/>(Email/Password + JWT)"]
    API["Express API<br/>(requireAuth + Controllers/Services)"]
    PG[("PostgreSQL<br/>uploads, upload_chunks,<br/>chunk_upload_attempts")]
    Redis[("Redis + BullMQ<br/>chunk-verification &<br/>recovery queues")]
    Worker["BullMQ Workers<br/>(Verify, Recover, Cleanup)"]
    Disk[("Local Filesystem<br/>storage/temp, chunks, finished")]
    S3[("Amazon S3 Bucket<br/>Private + SSE-S3")]

    Browser -- "Sign up / Sign in" --> Supa
    Browser -- "HTTPS + Bearer JWT" --> API
    Browser -. "Presigned PUT / GET (S3 mode)" .-> S3
    API -- "getUser(token)" --> Supa
    API -- "SQL + Row Locks" --> PG
    API -- "Local streams" --> Disk
    API -- "Multipart / Presign" --> S3
    API -. "Best-effort enqueue" .-> Redis
    Redis --> Worker
    Worker -- "Claim & verify / recover" --> PG
    Worker -- "Local verify / cleanup" --> Disk
    Worker -- "Stream GetObject verify" --> S3
```

Detailed documentation:
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Local upload architecture, failure handling, and roadmap
- [docs/S3_MULTIPART_INTEGRATION.md](docs/S3_MULTIPART_INTEGRATION.md) — S3 multipart flow, CORS JSON, IAM notes, and tuning variables

---

## Upload Lifecycles

### 1. Normal Multipart Upload (`STORAGE_PROVIDER=local`)
1. Client sends `POST /files/upload` with `Authorization`, `Idempotency-Key`, `expected-size`, and `expected-hash` headers and `multipart/form-data` body.
2. Express validates the JWT (`req.user.id`), parses the file stream via Busboy, and streams bytes to `storage/temp/<uploadId>.tmp` while computing byte count and SHA-256.
3. A `20s` heartbeat renews `updated_at` in PostgreSQL so active uploads are not marked stale (`60s` threshold).
4. Once `actualHash === expectedHash` and `size === expectedSize`, the server locks the `uploads` row (`FOR UPDATE`), renames `.tmp` → `storage/finished/<uploadId><ext>`, and commits `status = 'completed'`.

### 2. Resumable Chunked Upload (`STORAGE_PROVIDER=local`)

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

### 3. Direct-to-S3 Multipart Upload (`STORAGE_PROVIDER=s3`)
1. Client hashes the file incrementally and initializes via `POST /files/uploads` (`Idempotency-Key`), reserving quota under an owner advisory lock and creating an `INITIATING` → `UPLOADING` session with an opaque key `users/{ownerId}/files/{fileId}/attempts/{attemptId}`.
2. Client requests presigned URLs in batches via `POST /files/uploads/:fileId/part-urls`; backend inspects S3 `ListParts` and signs URLs only for missing parts.
3. Browser `PUT`s raw 64 MiB Blob slices directly to S3 (`concurrency = 4`) without auth headers.
4. Client calls `POST /files/uploads/:fileId/complete`; backend atomically locks `COMPLETING`, verifies all parts via `ListParts`, calls `CompleteMultipartUpload`, transitions to `PENDING_VERIFICATION`, and enqueues verification (`202 Accepted`).
5. BullMQ worker inspects `HeadObject`, streams `GetObject` incrementally to verify whole-file SHA-256 and byte length, and marks the file `AVAILABLE` (`completed`) — or deletes the S3 object and marks it `FAILED` on mismatch.

---

## Database Design

Defined in the unified schema [server/src/database/schema.sql](server/src/database/schema.sql):

| Table | Purpose | Key Constraints & Indexes |
| --- | --- | --- |
| `uploads` | Master upload & file metadata (`normal`, `local` chunked, and `s3` multipart) | `idempotency_key` `UNIQUE`, `owner_id UUID`, `assembly_token UUID`, status/provider/layout/S3 `CHECK` constraints, indexes on `(status, updated_at)`, `(owner_id, created_at DESC)`, and S3 keys/statuses |
| `upload_chunks` | Verified local immutable chunks (`status = 'uploaded'`) ready for assembly | `FOREIGN KEY (upload_id)` `ON DELETE CASCADE`, `UNIQUE (upload_id, chunk_number)` |
| `chunk_upload_attempts` | Active local `'streaming'` or `'pending_verification'` attempts with claim fencing & retry counter | `FOREIGN KEY (upload_id)` `ON DELETE CASCADE`, `UNIQUE (upload_id, chunk_number)`, `claim_token`, `lease_expires_at`, `verification_attempts >= 0` |

---

## API Reference

All `/files/*` routes require `Authorization: Bearer <supabase_access_token>` and enforce `owner_id = req.user.id`. Unauthorized requests return `401`; cross-user resource lookups return `404`; cross-user `Idempotency-Key` collisions return `409`.

| Method | Route | Auth | Purpose | Request / Notes | Success Response |
| --- | --- | --- | --- | --- | --- |
| `GET` | `/health` | Public | Health check | — | `200` `{ "status": "OK" }` |
| `GET` | `/files/uploads/config` | Bearer JWT | Active storage provider config | Exposes provider, chunk size, limit, base (no secrets) | `200` `{ storageProvider, chunkSize, maxFileSizeBytes, partNumberBase }` |
| `POST` | `/files/upload` | Bearer JWT | Normal streaming upload (`local`) | Headers: `Idempotency-Key`, `expected-size`, `expected-hash`; Body: `multipart/form-data` (`file`) | `201` `{ "success": true, "id", "path", "size" }` (`200` on replay) |
| `POST` | `/files/uploads` | Bearer JWT | Initialize resumable / S3 upload | Header: `Idempotency-Key`; JSON `{ fileName, mimeType?, expectedSize, expectedHash }` | `201` / `200` session DTO (`storageProvider`, `totalChunks` or `totalParts`) |
| `PUT` | `/files/uploads/:fileId/chunks/:chunkId` | Bearer JWT | Upload raw binary chunk (`local`) | Header: `X-Chunk-Hash` (SHA-256 hex); Body: raw binary bytes | `202` `{ uploadId, chunkNumber, status: "pending_verification" }` |
| `POST` | `/files/uploads/:fileId/part-urls` | Bearer JWT | Presign missing S3 part `PUT` URLs (`s3`) | JSON `{ partNumbers: [1, ...] }` | `200` `{ uploadId, urls, alreadyUploadedParts, expiresIn, totalParts }` |
| `GET` | `/files/uploads/:fileId/parts` | Bearer JWT | Authoritative S3 `ListParts` state (`s3`) | — | `200` `{ uploadId, uploadStatus, uploadedParts, missingParts, parts }` |
| `GET` | `/files/uploads/:fileId/status` | Bearer JWT | Query chunk / part upload progress | Works for both `local` and `s3` | `200` status DTO with uploaded & missing chunks/parts |
| `POST` | `/files/uploads/:fileId/complete` | Bearer JWT | Finalize local assembly or S3 upload | Returns `200` (`local`) or `202` (`s3` verification queued) | `200` / `202` completion DTO (`409` if incomplete) |
| `POST` | `/files/uploads/:fileId/abort` | Bearer JWT | Abort S3 multipart upload (`s3`) | Aborts S3 upload & sets `aborted` | `200` `{ aborted: true, uploadId, status, uploadStatus }` |
| `GET` | `/files` | Bearer JWT | List user's files & usage | Query: `q`, `sortBy` (`name\|size\|date`), `sortOrder` (`asc\|desc`), `status`, `limit`, `offset` | `200` `{ files, total, limit, offset, storageUsage }` |
| `GET` | `/files/usage` | Bearer JWT | User storage summary | — | `200` `{ usedBytes, completedFiles, activeUploads, missingFiles, failedUploads }` |
| `GET` | `/files/:id/meta` | Bearer JWT | File metadata DTO | — | `200` file metadata (`storageProvider`, `uploadStatus`, `totalParts`, etc.) |
| `GET` | `/files/:id/download-url` | Bearer JWT | Short-lived S3 presigned `GET` URL (`s3`) | Query: `inline=1` or `disposition=inline` | `200` `{ url, expiresIn, storageProvider, fileName, mimeType, size }` |
| `GET` | `/files/:id` | Bearer JWT | Download or inline stream (`local`) | Query: `inline=1` (optional); Header: `Range` (optional) | `200` / `206` binary stream with `Content-Disposition` |
| `PATCH` | `/files/:id` | Bearer JWT | Rename file metadata | JSON `{ name }` | `200` updated file DTO |
| `DELETE` | `/files/:id` | Bearer JWT | Delete upload/file & stored data | Deletes local files or S3 object / incomplete multipart | `200` `{ "deleted": true, "id" }` |

---

## Project Structure

```text
Project-Karna/
├── client/                         # React + Vite frontend
│   ├── src/
│   │   ├── api/uploadsApi.js       # Auth HTTP client (401 refresh), XHR uploads, S3 PUT & error classification, preview resolver
│   │   ├── components/             # AuthScreen, Sidebar, TopBar, ThemeToggle, OverviewPage, FileExplorer, UploadsPage, UploadDrawer, FileModals, SettingsPage, Icons
│   │   ├── context/                # AuthContext.jsx, ThemeContext.jsx
│   │   ├── hooks/                  # useUploadTransfers.js (queue, pause/resume/cancel, localStorage hydration)
│   │   ├── lib/                    # supabase.js, resumableUpload.js, s3MultipartUpload.js, uploadCommon.js, sha256.js, formatters.js
│   │   ├── App.jsx                 # Theme & Auth providers, workspace shell
│   │   └── styles.css              # Light & Dark design system + mobile layout
│   ├── tests/                      # uploadsApi.test.js, s3MultipartUpload.test.js
│   ├── index.html
│   ├── package.json
│   └── vite.config.js              # Dev server proxy (/files -> VITE_API_URL)
├── docs/
│   ├── ARCHITECTURE.md             # Deep architecture, failure handling, & future roadmap
│   ├── DEVELOPMENT.md              # Local setup, env vars, & test guide
│   └── S3_MULTIPART_INTEGRATION.md # Amazon S3 setup, CORS JSON, & behavior details
├── server/                         # Express backend + BullMQ workers
│   ├── scripts/runSql.js           # SQL schema runner
│   ├── src/
│   │   ├── config/                 # db.js (local + DATABASE_URL/SSL), bullmq.js (REDIS_URL parser), storage.js, supabase.js
│   │   ├── constants/              # chunkSize.js (64 MiB), chunkVerificationJobs.js
│   │   ├── controllers/            # files, chunks, fileRetrieval
│   │   ├── database/               # Unified PostgreSQL schema.sql
│   │   ├── middleware/             # auth.middleware.js, errorHandler.js
│   │   ├── queues/                 # chunkVerification.queue.js, fileUploadRecovery.queue.js
│   │   ├── repositories/           # PostgreSQL queries (chunks, files, fileRetrieval, fileUploadRecovery, s3Uploads)
│   │   ├── routes/                 # health, files, chunks, fileRetrieval
│   │   ├── schedulers/             # fileUpload.schedulers.js
│   │   ├── service/                # files, chunks, chunkVerification, chunkRecovery, fileUploadRecovery, fileRetrieval, s3Uploads, s3Verification
│   │   ├── storage/                # s3StorageAdapter.js (AWS SDK v3 wrapper)
│   │   ├── utils/                  # AppError.js, asyncHandler.js, storage.utils.js, validation.js
│   │   ├── workers/                # chunkVerification.worker.js, fileUploadRecovery.worker.js
│   │   ├── app.js                  # Express app factory, CORS, & route protection
│   │   └── server.js               # Startup & graceful shutdown
│   ├── tests/                      # Auth, repo, schema, S3 adapter/service/verification, resilience & E2E integration tests
│   ├── .env.example
│   └── package.json
├── .gitignore
└── README.md
```

---

## Local Setup & Production Configuration

See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and [docs/S3_MULTIPART_INTEGRATION.md](docs/S3_MULTIPART_INTEGRATION.md) for full instructions.

1. Ensure **Node.js**, **PostgreSQL**, **Redis**, and a **Supabase** project are available.
2. Configure environment variables (see [server/.env.example](server/.env.example)):
   - **Backend (`server/.env` or Render Environment):**
     - `PORT`, `NODE_ENV`, `FRONTEND_URL` (comma-separated allowed origins)
     - PostgreSQL: local `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, or managed `DATABASE_URL` (+ optional `DB_SSL=true|false`)
     - `REDIS_URL` (`redis://...` or `rediss://...`)
     - `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`
     - `STORAGE_PROVIDER` (`local` default, or `s3`; S3 mode uses `AWS_REGION`, `AWS_S3_BUCKET`, and IAM credentials via `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` or `AWS_PROFILE` — do **not** set `AWS_PROFILE` alongside static keys in cloud containers)
   - **Frontend (`client/.env` or Render Static Site Environment):**
     - `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, and `VITE_API_URL` (required in production when client and API have different origins)
3. Install dependencies and apply the unified database schema:
   ```bash
   cd server && npm install
   node scripts/runSql.js src/database/schema.sql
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

Backend tests run with isolated throwaway PostgreSQL schemas and Redis DB `15` (so development data in `public` is not altered), isolating `STORAGE_PROVIDER=local` unless an S3 suite runs with mocked S3 clients.

- **Backend suite** (`13` test files):
  ```bash
  cd server && npm test
  ```
  Verified result: **114 passed, 0 failed, 0 skipped**.
- **Frontend client tests** (`2` test files):
  ```bash
  cd client && node --test tests/*.test.js
  ```
  Verified result: **11 passed, 0 failed, 0 skipped**.
- **Frontend production build**:
  ```bash
  cd client && npm run build
  ```
  Verified result: builds cleanly (`81` modules transformed).

---

## Current Limitations

- **Single active browser resume session**: `karna-resumable-session` in `localStorage` tracks one active resumable upload per browser; reloading mid-upload requires re-selecting the local file so the browser can slice remaining parts/chunks.
- **Buffered downloads/previews in `local` mode**: In `STORAGE_PROVIDER=local`, HTML media tags cannot send `Authorization` headers, so previews/downloads load into in-memory `Blob` URLs (`STORAGE_PROVIDER=s3` uses direct short-lived presigned URLs instead).
- **State-driven view navigation**: Switching between Overview, My Files, Uploads, and Settings is kept in React state rather than URL paths.
- **Legacy pre-auth rows**: Rows in `uploads` with `owner_id IS NULL` are preserved in PostgreSQL and remain inaccessible (`404`) through user-authenticated APIs.

---

## Roadmap

Future directions (documented architecturally in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#future-architecture-roadmap), **not implemented** in `v1.0`):

1. **Distributed Local Storage**: Storage node registration, heartbeats, placement metadata, multi-node chunk replication, and automated node failure recovery.
2. **RAG & Document Intelligence**: Asynchronous document text extraction, semantic chunking, embedding generation, vector indexing, and grounded LLM retrieval with citations.
