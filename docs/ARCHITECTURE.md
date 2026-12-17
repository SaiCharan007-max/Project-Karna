# KARNA Architecture & Engineering Guide (`v1.0`)

This document describes KARNA's current single-node architecture, concurrency and recovery invariants, authentication/ownership boundaries, design trade-offs, and planned future extensions.

---

## 1. High-Level Architecture

KARNA follows a strict separation of responsibilities:

1. **PostgreSQL is the source of truth** for upload sessions, active chunk attempts, verified chunk records, assembly locks, and file ownership.
2. **Redis + BullMQ is the wake-up and scheduling mechanism** (`chunk-verification`, `file-upload-recovery-unfinished`, and `file-upload-recovery-completed`). Redis data loss never deletes upload progress because workers claim work directly from PostgreSQL.
3. **Local disk holds binary payloads** in three isolated directories under `server/storage/`:
   - `storage/temp/` — temporary normal upload files (`<uploadId>.tmp`) and in-flight assemblies (`<uploadId>.<assemblyToken>.tmp`)
   - `storage/chunks/<uploadId>/` — in-flight chunk uploads (`<n>.<attemptId>.uploading`) and verified immutable chunks (`<n>.part`)
   - `storage/finished/` — finalized verified files (`<uploadId><ext>`)
4. **Supabase Auth provides identity**, verified statelessly by the backend via `supabase.auth.getUser(token)`.

```mermaid
flowchart TB
    subgraph Client["React + Vite Client"]
        AuthCtx["AuthContext (Supabase Session)"]
        Chunker["resumableUpload.js (64 MiB Blob.slice + SHA-256)"]
        Api["uploadsApi.js (Bearer JWT + 401 refresh)"]
    end

    subgraph Server["Express Backend (Controller -> Service -> Repository)"]
        AuthMW["requireAuth (getUser(token))"]
        Ctrl["files / chunks / fileRetrieval Controllers"]
        Svc["files / chunks / verification / recovery Services"]
        Repo["PostgreSQL Repositories"]
    end

    Supa["Supabase Auth"]
    PG[("PostgreSQL")]
    Redis[("Redis + BullMQ")]
    Workers["BullMQ Workers (Chunk & Recovery)"]
    FS[("Local Storage<br/>temp / chunks / finished")]

    AuthCtx <--> Supa
    Api -- "HTTPS + Authorization: Bearer" --> AuthMW
    AuthMW -- "Verify JWT" --> Supa
    AuthMW --> Ctrl --> Svc --> Repo --> PG
    Svc -- "Stream I/O + Rename" --> FS
    Svc -. "Non-blocking trigger" .-> Redis
    Redis --> Workers
    Workers --> Repo
    Workers --> FS
```

---

## 2. Component Responsibilities

### Backend (`server/src/`)
- **Entry & App**:
  - `server.js`: Verifies PostgreSQL connectivity, starts Express listening immediately (independent of Redis availability), initializes scheduler reconciliation, and handles `SIGINT`/`SIGTERM` graceful shutdown.
  - `app.js`: Configures CORS (`FRONTEND_URL`, custom upload/range headers), JSON body parsing, public `/health` route, `/files` authentication middleware gate, and global `errorHandler`.
- **Middleware (`middleware/`)**:
  - `auth.middleware.js` (`createRequireAuth` / `requireAuth`): Extracts `Bearer <token>`, calls `supabase.auth.getUser(token)`, validates the UUID, sets `req.user = { id, email }`, returns `401` on invalid/missing/expired tokens and `500` on unexpected auth service/config failures.
  - `errorHandler.js`: Maps `AppError` (`isOperational`) cleanly and hides unexpected `500` details behind `"Internal server error"`.
- **Controllers (`controllers/`)**: Extract `req.user.id`, HTTP headers, params, and query parameters; never accept client-supplied owner IDs.
- **Services (`service/`)**: Enforce validation, streaming pipelines, SHA-256 digests, heartbeats, ownership rules, and database transactions:
  - `files.service.js`: Normal Busboy streaming upload.
  - `chunks.service.js`: Resumable upload initialization, chunk streaming, status aggregation, and assembly.
  - `chunkVerification.service.js`: Background verification worker service.
  - `chunkRecovery.service.js`: Reclaims expired chunk/assembly leases, cleans orphan temp files, and finishes/reverts stalled assemblies.
  - `fileUploadRecovery.service.js`: Reconciles stale normal uploads and audits completed files on disk (`storage_missing` detection).
  - `fileRetrieval.service.js`: Scoped listing, storage usage, metadata DTOs, rename, transactional delete, and HTTP byte-range downloads with path-traversal protection.
- **Repositories (`repositories/`)**: Execute parameterized SQL with row-level locks (`FOR UPDATE`, `FOR UPDATE SKIP LOCKED`), unique constraints, and `owner_id` filtering.
- **Queues, Schedulers, & Workers (`config/bullmq.js`, `queues/`, `schedulers/`, `workers/`)**:
  - `bullmq.js`: Separate fail-fast producer settings (`enableOfflineQueue: false`, `maxRetriesPerRequest: 1`, `2000ms` timeouts) vs blocking BullMQ worker settings (`maxRetriesPerRequest: null`).
  - `fileUpload.schedulers.js`: Reconciles recurring job schedulers via `upsertJobScheduler` when Redis connects/reconnects and triggers immediate pending verification/recovery sweeps.

### Frontend (`client/src/`)
- `context/AuthContext.jsx`: Persists and restores Supabase sessions (`getSession`, `onAuthStateChange`), handles `PASSWORD_RECOVERY`, login, signup, confirmation resend, password reset, and logout.
- `api/uploadsApi.js`: Single centralized HTTP/XHR client attaching `Authorization: Bearer <token>`, refreshing expired tokens once on `401`, invoking unauthorized session reset on persistent `401`, and translating HTTP/network errors.
- `lib/resumableUpload.js` & `lib/sha256.js`: Streaming whole-file and per-chunk SHA-256 hashing (`4 MiB` slices in `O(1)` memory), `64 MiB` chunk loop with status-driven resume/retry, and `localStorage` single-session state persistence (`karna-resumable-session`).
- `App.jsx` + `components/`: Workspace shell (`Sidebar`, `TopBar`, `OverviewPage`, `FileExplorer`, `UploadsPage`, `UploadDrawer`, `FileModals`, `SettingsPage`).

---

## 3. Normal Upload Lifecycle

1. Client computes SHA-256 and opens `POST /files/upload` with `Idempotency-Key`, `expected-size`, and `expected-hash`.
2. `files.service.js` parses the Busboy `file` stream and inserts a row into `uploads` (`status = 'in_progress'`, `chunk_size = NULL`, `total_chunks = NULL`, `owner_id = req.user.id`) with `ON CONFLICT (idempotency_key) DO NOTHING`.
   - On key conflict, metadata and `existingUpload.owner_id === ownerId` must match (otherwise `409`); an already-`completed` upload returns `200` idempotently.
3. A `Transform` stream counts bytes and updates `crypto.createHash("sha256")` while piping to `storage/temp/<uploadId>.tmp` (`flags: "wx"`).
4. A `20s` heartbeat (`filesRepo.touchUpload`) keeps `updated_at` current while streaming so `reconcileUploadsPending` (`60s` stale threshold) never aborts an active slow upload.
5. After verifying `actualHash === expectedHash` and `size === expectedSize`, a transaction locks the upload row (`FOR UPDATE`), verifies `status === 'in_progress'`, renames `.tmp` → `storage/finished/<uploadId><ext>`, and commits `status = 'completed'`.

---

## 4. Resumable Upload Lifecycle

1. **Initialize (`POST /files/uploads`)**:
   - Validates `fileName`, `expectedSize > 0`, `expectedHash` (64-hex SHA-256), and UUID `Idempotency-Key`.
   - Computes `totalChunks = Math.ceil(expectedSize / 67108864)` (`64 MiB`) and inserts `uploads` with `status = 'initiated'` and `owner_id = req.user.id`.
   - Replay of the same `Idempotency-Key` with matching metadata & `owner_id` returns the existing session (`200`); mismatched metadata or owner returns `409`.
2. **Upload Chunk (`PUT /files/uploads/:fileId/chunks/:chunkId`)**:
   - Under `lockUpload(client, fileId)` (`FOR UPDATE`), checks `upload.owner_id === ownerId` (`404`), accepting statuses (`initiated` or `in_progress`), valid `chunkNumber < total_chunks`, and whether the chunk is already in `upload_chunks` (`409`).
   - Inserts `chunk_upload_attempts` (`status = 'streaming'`, `lease_expires_at = NOW() + 60s`, unique `(upload_id, chunk_number)`). Concurrent requests for the same chunk hit the unique conflict and receive `409`.
   - Streams raw binary bytes through an early size limiter (`receivedBytes > expectedChunkSize` aborts) into `storage/chunks/<fileId>/<n>.<attemptId>.uploading`, renewing the `30s` streaming lease (`renewStreamingLease`).
   - Marks `status = 'pending_verification'`, best-effort enqueues `verify-chunks` on BullMQ, and returns **`202 Accepted`**.
3. **Status Polling (`GET /files/uploads/:fileId/status`)**:
   - Reads `upload_chunks` (`uploadedChunks`) and `chunk_upload_attempts` (`uploadingChunks`, `pendingVerificationChunks`) in a single `UNION ALL` query, and computes exact `missingChunks`.
   - Clients upload only `missingChunks` and poll while `pendingVerificationChunks` / `uploadingChunks` remain non-empty.

---

## 5. Chunk Verification Lifecycle

```mermaid
stateDiagram-v2
    [*] --> streaming: PUT /chunks creates attempt + 60s lease
    streaming --> pending_verification: Stream finishes & lease valid
    streaming --> deleted: Stream aborted / expired lease reclaimed
    pending_verification --> claimed: Worker claimPendingAttempt (claim_token + 30s lease)
    claimed --> uploaded: Size + SHA-256 valid -> rename .uploading to .part, INSERT upload_chunks, DELETE attempt
    claimed --> pending_verification: Transient IO/DB error -> releaseClaimedAttempt (if attempts <= 5)
    claimed --> rejected: Invalid size/hash or attempts > 5 -> DELETE attempt + unlink .uploading
```

Key fencing & idempotency rules in `chunkVerification.service.js`:
- **Claim fencing (`claim_token`)**: Each `claimPendingAttempt` assigns a fresh random `claim_token`, increments `verification_attempts`, and sets `lease_expires_at = NOW() + 30s` (`FOR UPDATE SKIP LOCKED`).
- **Crash-after-rename recovery**: If a worker renamed `<n>.<attemptId>.uploading` to `<n>.part` and crashed before committing PostgreSQL, the next worker checks `<n>.part` if `<attemptId>.uploading` is missing.
- **Transactional commit**: `lockUpload` → verify upload still accepts chunks → verify `attempt.claim_token` matches → `INSERT INTO upload_chunks ON CONFLICT DO NOTHING` → `DELETE FROM chunk_upload_attempts` → `COMMIT`. If a stale worker lost its claim (`claim_token` mismatch), it rolls back without touching the new owner's `.part` file.

---

## 6. Assembly Lifecycle (`POST /files/uploads/:fileId/complete`)

1. Transaction locks `uploads` (`FOR UPDATE`) and checks ownership (`owner_id === ownerId`), returning `200` immediately if already `completed`, or `409` if `assembling`, `failed`, or any chunks remain `uploading`/`pending_verification`/`missing`.
2. Transitions `uploads.status = 'assembling'` and issues a fresh `assembly_token` (`tempPath = storage/temp/<fileId>.<assemblyToken>.tmp`).
3. **Layer 2 verification**: Checks every recorded `0..totalChunks-1` `.part` file exists and matches its recorded byte size, then sequentially streams each `.part` into `tempPath` while computing the whole-file SHA-256 and renewing a `30s` assembly heartbeat (`touchAssemblingUpload`).
4. **Layer 3 verification**: Confirms total assembled `size === expected_size` and `actualHash === expected_hash`.
   - Damaged/missing `.part` files are un-recorded (`discardRecordedChunks`), returning `409` with `missingChunks` so the client only re-sends affected chunks.
   - Whole-file hash mismatch marks the upload `failed` (`422`).
5. **Pre-rename fencing**: Acquires a final transaction lock on `uploads`, re-verifies `status === 'assembling'` and `assembly_token === assemblyToken`, renames `tempPath` → `storage/finished/<fileId><ext>`, commits `status = 'completed'`, and removes `storage/chunks/<fileId>/`.

---

## 7. Authentication & Database Ownership Model

- **Middleware**: `requireAuth` checks `Authorization: Bearer <jwt>`, validates the token via Supabase Auth (`getUser(token)`), validates the returned UUID, and binds `req.user = { id, email }`. Spoofed `ownerId` / `userId` values in bodies or query parameters are ignored.
- **Database schema (`uploads.owner_id`)**:
  - Added idempotently by `003_upload_owner_id.sql` along with `uploads_owner_id_created_at_idx (owner_id, created_at DESC)`.
  - `owner_id` is nullable so pre-authentication legacy records are neither destroyed nor arbitrarily reassigned; authenticated user queries always filter by `owner_id = $userId`, returning `404` when an authenticated user requests an unowned row or another user's ID.
  - Because `idempotency_key` is globally `UNIQUE`, if User B replays an `Idempotency-Key` belonging to User A, `initializeUpload` / `uploadFile` detects `existingUpload.owner_id !== ownerId` and rejects with HTTP `409` without exposing User A's upload ID or metadata.

---

## 8. Background Worker Processing & Failure Handling

| Queue | Worker | Concurrency | Jobs & Cadence |
| --- | --- | --- | --- |
| `chunk-verification` | `chunkVerification.worker.js` | `3` | `verify-chunks` (immediate + every `30s`), `recover-uploads` (every `30s`), `cleanup-temp-files` (every `10m`) |
| `file-upload-recovery-unfinished` | `fileUploadRecovery.worker.js` | `1` | `reconcile-pending` (every `10m` + immediate on Redis ready) |
| `file-upload-recovery-completed` | `fileUploadRecovery.worker.js` | `1` | `reconcile-completed` (every `15m`) |

- Maintenance jobs (`recover-uploads`, `cleanup-temp-files`) synchronize via single-flight guards + PostgreSQL advisory locks (`pg_try_advisory_lock`) so at most one worker runs maintenance while chunk verification slots stay free.

| Failure Scenario | System Behavior |
| --- | --- |
| **Redis unavailable during upload** | Producer queue fails fast (`enableOfflineQueue: false`, `2000ms` timeout); `PUT /chunks` still commits `pending_verification` to PostgreSQL and returns `202`. When Redis reconnects, `reconcileSchedulers(..., { triggerRecovery: true })` re-registers schedulers and immediately enqueues `verify-chunks` + `recover-uploads`. |
| **Redis restarts / loses data** | Pending attempts remain in PostgreSQL (`chunk_upload_attempts`), and scheduler reconciliation re-creates all recurring BullMQ schedulers without restarting Express. |
| **Client disconnects mid-chunk** | Streaming pipeline aborts, cleans `.uploading` file and attempt row; if the server crashed mid-stream, `recoverUploads` deletes attempts whose `60s` streaming lease expired. |
| **Worker crashes after `.uploading` → `.part` rename** | Next verification claim finds `<n>.part` on disk, re-verifies SHA-256, records `upload_chunks`, and removes the attempt. |
| **API process crashes during assembly** | After `STALE_ASSEMBLY_TIMEOUT_SECONDS` (`120s`), `recoverUploads` either completes a valid file in `finished/` or valid `.part` set, or reverts `assembling` → `in_progress` and deletes the stalled assembler's temp file (`<fileId>.<oldToken>.tmp`). |
| **Concurrent `POST /complete` requests** | Serialized by `uploads` `FOR UPDATE` row lock; the second sees `status = 'assembling'` (`409`) or `completed` (`200` idempotent). |

---

## 9. Current Design Trade-Offs

- **Single-node local disk (`server/storage/`)**: Keeps I/O simple and streaming zero-copy without object-store latency, at the cost of no cross-machine failover or horizontal shared-disk scaling yet.
- **PostgreSQL-backed queues/polling vs transactional outbox table**: Avoiding an outbox table keeps the schema minimal (3 tables); recovery sweeps (`30s`) plus Redis-ready triggers guarantee eventual processing even if a Redis enqueue drops.
- **Header-only Bearer auth + Blob downloads**: Keeping JWT auth strictly in `Authorization` headers avoids CSRF cookie complexity, meaning protected browser downloads/previews fetch into memory via `Blob` URLs instead of unauthenticated `<img>`/`<a>` links.
- **One `localStorage` resumable entry**: Simple reload recovery without IndexedDB file handles, requiring the user to re-select the local file after a browser refresh.

---

## Future Architecture Roadmap

> **Important:** Both architectures below describe **planned future phases only**. None of these distributed storage or AI/RAG components exist in KARNA `v1.0`.

### A. Distributed Storage *(Planned — Not Implemented)*

To evolve beyond single-node `server/storage/`:
- **Storage Nodes & Registration**: Dedicated lightweight storage node daemons registering endpoints, disk capacity, and health heartbeats (`storage_nodes` table) with the API coordinator.
- **Placement & Chunk Location Metadata**: Extend `upload_chunks` / chunk replica mapping (`chunk_replicas`) so each 64 MiB chunk is placed across *N* distinct healthy nodes rather than a local directory.
- **Replication & Failure Recovery**: Asynchronous replication workers ensuring target replication factor; background health monitors detecting offline nodes and re-replicating under-replicated chunks from surviving verified replicas using existing SHA-256 verification.

```mermaid
flowchart LR
    API["API Coordinator"] --> Meta[("PostgreSQL<br/>(Uploads + Chunk Replica Map)")]
    API --> NodeA["Storage Node A"]
    API --> NodeB["Storage Node B"]
    API --> NodeC["Storage Node C"]
    RepWorker["Replication & Health Worker"] --> Meta
    RepWorker -. "Re-replicate missing chunks" .-> NodeB
    RepWorker -. "Verify SHA-256" .-> NodeC
```

### B. RAG Integration *(Planned — Not Implemented)*

To enable semantic search and document Q&A over uploaded files:
- **Ingestion Pipeline**: Trigger an asynchronous document-processing job upon `status = 'completed'` for supported text/PDF/document MIME types.
- **Text Extraction & Semantic Chunking**: Extract plain text and split documents into overlapping passage chunks stored with source file ownership (`owner_id`) and byte/page offsets.
- **Embedding Generation & Vector Database**: Compute vector embeddings asynchronously via background workers and index them (e.g., `pgvector` or a dedicated vector store) strictly filtered by `owner_id`.
- **Retrieval & Context-Aware LLM Responses**: Query top-$k$ owner-scoped passages at question time, assemble grounded prompts, and return LLM answers with verifiable file/section citations.

```mermaid
flowchart LR
    Completed["Completed Upload Event"] --> Extract["Text Extraction Worker"]
    Extract --> DocChunk["Document Passage Chunking"]
    DocChunk --> Embed["Embedding Worker"]
    Embed --> VDB[("Vector Index<br/>(Scoped by owner_id)")]
    Query["Authenticated User Query"] --> VDB
    VDB -- "Top-k owned passages" --> Prompt["Prompt Builder + LLM"]
    Prompt --> Answer["Grounded Answer + File Citations"]
```
