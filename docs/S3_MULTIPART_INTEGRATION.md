# KARNA Amazon S3 Multipart Upload Integration

## Overview

KARNA supports both **local filesystem storage** (`STORAGE_PROVIDER=local`, default) and **Amazon S3 multipart storage** (`STORAGE_PROVIDER=s3`) behind a storage provider boundary.

- **Bucket:** `karna-user-storage-412807292894` (`ap-south-1`, SSE-S3 `AES256`, private with Block Public Access enabled)
- **Object Key Format:** `users/{ownerId}/files/{fileId}/attempts/{attemptId}` (never exposes `original_name`)
- **Chunk / Part Size:** `64 MiB` (`67,108,864` bytes), 1-based part numbers (`1..10000`)
- **Direct Browser Transfer:** Browser uploads raw `Blob` slices directly to S3 via short-lived presigned `PUT` URLs (`concurrency = 4`), and downloads/previews directly via short-lived presigned `GET` URLs.
- **Post-Completion Integrity:** After S3 `CompleteMultipartUpload`, the upload enters `PENDING_VERIFICATION` and a BullMQ worker streams `GetObject` incrementally to verify the whole-file SHA-256 before marking the file `AVAILABLE` (`completed`).

---

## Database Schema

Apply the unified schema ([server/src/database/schema.sql](../server/src/database/schema.sql), which includes all local and S3 multipart columns, constraints, and indexes):

```bash
cd server
node scripts/runSql.js src/database/schema.sql
```

---

## Manual AWS S3 CORS Configuration

Apply this CORS policy manually in the **AWS Console → S3 → `karna-user-storage-412807292894` → Permissions → Cross-origin resource sharing (CORS)**.

Replace `http://localhost:5173` with your exact deployed frontend origin(s) (do not use `"*"` in production):

```json
[
  {
    "AllowedHeaders": [
      "Content-Type",
      "Content-Length",
      "Range"
    ],
    "AllowedMethods": [
      "PUT",
      "GET",
      "HEAD"
    ],
    "AllowedOrigins": [
      "http://localhost:5173"
    ],
    "ExposeHeaders": [
      "ETag",
      "Content-Length",
      "Content-Type",
      "Accept-Ranges",
      "Content-Range"
    ],
    "MaxAgeSeconds": 3600
  }
]
```

### Frontend Header Comparison

- **Part `PUT` (`uploadPartToPresignedUrl`):** Sends raw `Blob` data with no custom headers (`Authorization` is never sent to S3; `Content-Length` and optional `Content-Type` are handled by the browser). S3Client uses `requestChecksumCalculation: "WHEN_REQUIRED"`, so no `x-amz-checksum-*` headers or query parameters are required or exposed. The browser reads `ETag` from `ExposeHeaders`.
- **Direct `GET` / Preview (`fetchFileForDownload`, `<img>`, `<video>`, `<audio>`, `<iframe>`):** Uses presigned `GetObject` URLs; media seeking/streaming uses `Range` (`AllowedHeaders`) and `Accept-Ranges` / `Content-Range` (`ExposeHeaders`).

### Recommended S3 Lifecycle Rule (Cost Safety)

In **AWS Console → S3 → `karna-user-storage-412807292894` → Management → Lifecycle rules**, ensure an **Abort incomplete multipart uploads** rule (e.g., `1` or `2` days) is configured as a safety net in addition to KARNA's backend abort & recovery sweeps.

---

## Required IAM Permissions (`karna-storage-app`)

KARNA executes `CreateMultipartUpload`, `UploadPart` (presigned), `ListParts`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `GetObject` (presigned + worker stream), `HeadObject`, `ListObjectsV2` (fallback when `HeadObject` on a missing key returns `403`), and `DeleteObject` against keys under `users/*`.

**Why `HeadObject` + `s3:ListBucket` matters:** In S3, `HeadObject` on a **non-existent** key returns `403 AccessDenied` instead of `404 NotFound` unless the caller has `s3:ListBucket` **without** a conflicting `s3:prefix` condition—because `HeadObject` is an object-level API call and does not carry the `s3:prefix` condition key. To keep bucket listing strictly scoped to `users/*` without granting bucket-wide `s3:ListBucket`, KARNA falls back to `ListObjectsV2(Prefix=key, MaxKeys=1)` when `HeadObject` returns `403`.

Apply manually in IAM if `s3:ListBucket` is not already present:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "KarnaListUsersPrefix",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::karna-user-storage-412807292894",
      "Condition": {
        "StringLike": {
          "s3:prefix": [
            "users/*"
          ]
        }
      }
    },
    {
      "Sid": "KarnaObjectMultipartLifecycle",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:DeleteObject",
        "s3:AbortMultipartUpload",
        "s3:ListMultipartUploadParts"
      ],
      "Resource": "arn:aws:s3:::karna-user-storage-412807292894/users/*"
    }
  ]
}
```

**Security implications:**
- `s3:ListBucket` is restricted by `s3:prefix: ["users/*"]`, preventing enumeration of any non-`users/` bucket prefixes.
- Object-level actions are restricted to `users/*` and never allow `s3:PutBucketPolicy`, `s3:PutBucketCors`, or `s3:PutBucketPublicAccessBlock`.
- `s3:ListBucketMultipartUploads` is not used by KARNA and is intentionally omitted.

---

## Backend API Endpoints

All `/files/*` endpoints require a valid Supabase `Authorization: Bearer <token>` header.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/files/uploads/config` | Returns active `storageProvider`, `chunkSize`, `maxFileSizeBytes`, and `partNumberBase` |
| `POST` | `/files/uploads` | Idempotently initializes upload (`Idempotency-Key` UUID required); creates S3 multipart upload when `STORAGE_PROVIDER=s3` |
| `POST` | `/files/uploads/:fileId/part-urls` | Inspects S3 `ListParts` and returns presigned `PUT` URLs only for missing parts (body: `{ "partNumbers": [1, 2, ...] }`) |
| `GET` | `/files/uploads/:fileId/parts` | Returns authoritative uploaded parts from S3 `ListParts` (paginated) |
| `GET` | `/files/uploads/:fileId/status` | Returns upload status and uploaded/missing part numbers (backed by S3 `ListParts` for S3 uploads) |
| `POST` | `/files/uploads/:fileId/complete` | Atomically transitions `UPLOADING -> COMPLETING`, validates S3 `ListParts`, calls `CompleteMultipartUpload`, transitions to `PENDING_VERIFICATION`, enqueues verification job |
| `POST` | `/files/uploads/:fileId/abort` | Transitions `INITIATING`/`UPLOADING -> ABORTED`, releases reserved quota, calls S3 `AbortMultipartUpload` |
| `GET` | `/files/:id/download-url` | Returns a short-lived presigned `GetObject` URL (`?inline=1` for preview) only when `upload_status = 'AVAILABLE'` |

---

## Environment Variables (`server/.env`)

- `STORAGE_PROVIDER`: `local` (default) or `s3`
- `AWS_REGION`: `ap-south-1`
- `AWS_S3_BUCKET`: `karna-user-storage-412807292894`
- `AWS_PROFILE`: `karna-storage-app` (uses local `~/.aws/credentials`; never commit keys or expose to frontend)
- `MAX_FILE_SIZE_BYTES`: Maximum single file size in bytes (default `5368709120` = 5 GiB)
- `USER_STORAGE_QUOTA_BYTES`: Per-user total storage + reserved active upload quota in bytes (default `26843545600` = 25 GiB)
- `S3_PRESIGNED_UPLOAD_TTL_SECONDS`: Upload part presigned URL lifetime in seconds (`60..3600`, default `900`)
- `S3_PRESIGNED_DOWNLOAD_TTL_SECONDS`: Download presigned URL lifetime in seconds (`30..3600`, default `300`)
- `S3_MAX_PART_URL_BATCH`: Maximum part numbers per `/part-urls` request (`1..1000`, default `100`)
- `S3_INITIATING_STALE_TIMEOUT_SECONDS`: Timeout before stale `INITIATING` uploads are failed (`30..3600`, default `300`)
- `S3_COMPLETING_STALE_TIMEOUT_SECONDS`: Timeout before stale `COMPLETING` uploads are reconciled (`30..3600`, default `120`)
- `S3_VERIFICATION_STALE_TIMEOUT_SECONDS`: Claim lease timeout for `PENDING_VERIFICATION` workers (`30..3600`, default `300`)
