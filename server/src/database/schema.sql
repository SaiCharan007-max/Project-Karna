DROP TABLE IF EXISTS chunk_upload_attempts;
DROP TABLE IF EXISTS upload_chunks;
DROP TABLE IF EXISTS uploads;

CREATE TABLE uploads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    -- Supabase auth user UUID owning this upload/file (nullable only for pre-auth rows).
    owner_id UUID,

    original_name TEXT NOT NULL,
    mime_type TEXT,
    extension VARCHAR(20),

    expected_size BIGINT,
    expected_hash TEXT,
    total_size BIGINT,
    actual_hash TEXT,

    storage_path TEXT,
    storage_provider TEXT NOT NULL DEFAULT 'local',
    bucket TEXT,
    storage_key TEXT,
    s3_upload_id TEXT,

    status TEXT NOT NULL,
    upload_status TEXT,

    idempotency_key UUID NOT NULL UNIQUE,

    -- Chunked local uploads use chunk_size + total_chunks; S3 multipart uploads use
    -- chunk_size + total_parts (total_chunks stays NULL); normal uploads leave all NULL.
    chunk_size BIGINT,
    total_chunks INTEGER,
    total_parts INTEGER,
    attempt_id UUID,

    -- Fencing token set while status = 'assembling' so stale workers cannot finalize or revert.
    assembly_token UUID,
    verification_attempts INTEGER NOT NULL DEFAULT 0,

    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    verified_at TIMESTAMPTZ,
    aborted_at TIMESTAMPTZ,

    CONSTRAINT uploads_status_check CHECK (
        status IN ('initiated', 'in_progress', 'assembling', 'completed', 'failed', 'storage_missing', 'aborted')
    ),

    CONSTRAINT uploads_storage_provider_check CHECK (
        storage_provider IN ('local', 's3')
    ),

    CONSTRAINT uploads_upload_status_check CHECK (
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
    ),

    CONSTRAINT uploads_chunk_layout_check CHECK (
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
    ),

    CONSTRAINT uploads_s3_metadata_check CHECK (
        storage_provider = 'local'
        OR (
            bucket IS NOT NULL
            AND storage_key IS NOT NULL
            AND attempt_id IS NOT NULL
            AND upload_status IS NOT NULL
        )
    ),

    CONSTRAINT uploads_assembly_token_check CHECK (
        assembly_token IS NULL OR status = 'assembling'
    ),

    CONSTRAINT uploads_verification_attempts_check CHECK (
        verification_attempts >= 0
    )
);

CREATE INDEX uploads_status_updated_at_idx ON uploads (status, updated_at);
CREATE INDEX uploads_owner_id_created_at_idx ON uploads (owner_id, created_at DESC);
CREATE UNIQUE INDEX uploads_s3_bucket_storage_key_uidx
    ON uploads (bucket, storage_key)
    WHERE storage_key IS NOT NULL;
CREATE INDEX uploads_s3_status_updated_at_idx
    ON uploads (storage_provider, upload_status, updated_at)
    WHERE storage_provider = 's3';
CREATE INDEX uploads_owner_provider_status_idx
    ON uploads (owner_id, storage_provider, status);

CREATE TABLE upload_chunks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    upload_id UUID NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    chunk_number INTEGER NOT NULL,
    size BIGINT NOT NULL,
    hash TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,

    UNIQUE (upload_id, chunk_number),

    CONSTRAINT upload_chunks_values_check CHECK (
        chunk_number >= 0 AND size >= 0 AND status = 'uploaded'
    )
);

-- Active streaming or pending-verification chunk attempts; removed once verified or rejected.
CREATE TABLE chunk_upload_attempts (
    id UUID PRIMARY KEY,
    upload_id UUID NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    chunk_number INTEGER NOT NULL,
    expected_size BIGINT NOT NULL,
    expected_hash TEXT NOT NULL,
    temp_path TEXT NOT NULL,
    status TEXT NOT NULL,
    lease_expires_at TIMESTAMPTZ,
    claim_token UUID,
    verification_attempts INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,

    UNIQUE (upload_id, chunk_number),

    CONSTRAINT chunk_upload_attempts_verification_attempts_check CHECK (
        verification_attempts >= 0
    ),

    CONSTRAINT chunk_upload_attempts_values_check CHECK (
        chunk_number >= 0 AND expected_size >= 0
    ),

    CONSTRAINT chunk_upload_attempts_status_check CHECK (
        status = 'pending_verification'
        OR (status = 'streaming' AND lease_expires_at IS NOT NULL)
    )
);

CREATE INDEX chunk_upload_attempts_status_lease_idx
    ON chunk_upload_attempts (status, lease_expires_at);
