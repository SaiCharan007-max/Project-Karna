DROP TABLE IF EXISTS chunk_upload_attempts;
DROP TABLE IF EXISTS upload_chunks;
DROP TABLE IF EXISTS uploads;


CREATE TABLE uploads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    original_name TEXT NOT NULL,
    mime_type TEXT,
    extension VARCHAR(20),

    expected_size BIGINT,
    expected_hash TEXT,
    total_size BIGINT,
    actual_hash TEXT,

    storage_path TEXT,

    status TEXT NOT NULL,

    idempotency_key UUID NOT NULL UNIQUE,

    -- Only set for chunked uploads; NULL for normal Busboy uploads.
    chunk_size BIGINT,
    total_chunks INTEGER,

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE active_chunk_uploads (
    upload_id UUID NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
    chunk_number INTEGER NOT NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (upload_id, chunk_number)
);

CREATE TABLE upload_chunks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    upload_id UUID NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,

    chunk_number INTEGER NOT NULL,

    size BIGINT NOT NULL,

    hash TEXT NOT NULL,

    storage_path TEXT NOT NULL,

    status TEXT NOT NULL,

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

    UNIQUE (upload_id, chunk_number)
);


-- A chunk request that is streaming or waiting for background verification.
-- The row is deleted once the chunk is verified (moved to upload_chunks) or rejected.
CREATE TABLE chunk_upload_attempts (
    id UUID PRIMARY KEY,

    upload_id UUID NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,

    chunk_number INTEGER NOT NULL,

    expected_size BIGINT NOT NULL,

    expected_hash TEXT NOT NULL,

    temp_path TEXT NOT NULL,

    -- 'streaming' or 'pending_verification'
    status TEXT NOT NULL,

    -- streaming: renewed while bytes arrive; pending_verification: set when a worker claims it.
    lease_expires_at TIMESTAMP,

    -- New random value on every worker claim. A worker may only change files or
    -- rows while this still matches its claim, so a worker whose lease expired
    -- cannot act after another worker has reclaimed the attempt.
    claim_token UUID,

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

    -- Only one active attempt per chunk.
    UNIQUE (upload_id, chunk_number)
);
