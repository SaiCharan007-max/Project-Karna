-- 004: Amazon S3 multipart upload metadata
--
-- Extends the existing uploads table with storage-provider abstraction and S3
-- multipart upload lifecycle metadata while preserving all existing local rows.
-- Safe to run more than once.
--
-- Run with: node scripts/runSql.js src/database/migrations/004_s3_multipart_uploads.sql

BEGIN;

ALTER TABLE uploads
    ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'local',
    ADD COLUMN IF NOT EXISTS bucket TEXT,
    ADD COLUMN IF NOT EXISTS storage_key TEXT,
    ADD COLUMN IF NOT EXISTS s3_upload_id TEXT,
    ADD COLUMN IF NOT EXISTS total_parts INTEGER,
    ADD COLUMN IF NOT EXISTS upload_status TEXT,
    ADD COLUMN IF NOT EXISTS attempt_id UUID,
    ADD COLUMN IF NOT EXISTS verification_attempts INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS aborted_at TIMESTAMPTZ;

ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_status_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_status_check CHECK (
    status IN ('initiated', 'in_progress', 'assembling', 'completed', 'failed', 'storage_missing', 'aborted')
);

ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_storage_provider_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_storage_provider_check CHECK (
    storage_provider IN ('local', 's3')
);

ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_upload_status_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_upload_status_check CHECK (
    upload_status IS NULL
    OR upload_status IN (
        'INITIATING',
        'UPLOADING',
        'COMPLETING',
        'PENDING_VERIFICATION',
        'AVAILABLE',
        'ABORTED',
        'FAILED'
    )
);

ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_chunk_layout_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_chunk_layout_check CHECK (
    (
        storage_provider = 'local'
        AND (chunk_size IS NULL) = (total_chunks IS NULL)
        AND (chunk_size IS NULL OR (chunk_size > 0 AND total_chunks > 0))
    )
    OR (
        storage_provider = 's3'
        AND total_chunks IS NULL
        AND chunk_size IS NOT NULL
        AND chunk_size > 0
        AND total_parts IS NOT NULL
        AND total_parts > 0
        AND total_parts <= 10000
    )
);

ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_s3_metadata_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_s3_metadata_check CHECK (
    storage_provider = 'local'
    OR (
        bucket IS NOT NULL
        AND storage_key IS NOT NULL
        AND attempt_id IS NOT NULL
        AND total_parts IS NOT NULL
        AND total_parts > 0
        AND total_parts <= 10000
        AND chunk_size IS NOT NULL
        AND chunk_size > 0
        AND upload_status IS NOT NULL
    )
);

ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_verification_attempts_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_verification_attempts_check CHECK (
    verification_attempts >= 0
);

CREATE UNIQUE INDEX IF NOT EXISTS uploads_s3_bucket_storage_key_uidx
    ON uploads (bucket, storage_key)
    WHERE storage_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS uploads_s3_status_updated_at_idx
    ON uploads (storage_provider, upload_status, updated_at)
    WHERE storage_provider = 's3';

CREATE INDEX IF NOT EXISTS uploads_owner_provider_status_idx
    ON uploads (owner_id, storage_provider, status);

COMMIT;
