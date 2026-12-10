-- 001: chunk upload integrity
--
-- Brings a database created from the earlier schema.sql up to the current one
-- without dropping data. Safe to run more than once. Runs in one transaction,
-- so it either applies completely or not at all.
--
-- Run with: node scripts/runSql.js src/database/migrations/001_chunk_upload_integrity.sql

BEGIN;

-- Never used by the code, and it blocked DROP TABLE uploads in schema.sql.
DROP TABLE IF EXISTS active_chunk_uploads;

-- Fencing token for assembly. A new value is set whenever an upload enters
-- 'assembling' or recovery takes over a stalled assembly; heartbeat, completion
-- and revert only succeed while the caller still holds the current value.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS assembly_token UUID;

-- Leases and the assembly heartbeat compare these columns against NOW().
-- With TIMESTAMP (no time zone) the comparison depends on the session TimeZone
-- and is wrong for an hour around a DST change. Existing values are read in the
-- session TimeZone, which is how they were written.
ALTER TABLE uploads
    ALTER COLUMN created_at TYPE TIMESTAMPTZ,
    ALTER COLUMN updated_at TYPE TIMESTAMPTZ;

ALTER TABLE upload_chunks
    ALTER COLUMN created_at TYPE TIMESTAMPTZ,
    ALTER COLUMN updated_at TYPE TIMESTAMPTZ;

ALTER TABLE chunk_upload_attempts
    ALTER COLUMN lease_expires_at TYPE TIMESTAMPTZ,
    ALTER COLUMN created_at TYPE TIMESTAMPTZ,
    ALTER COLUMN updated_at TYPE TIMESTAMPTZ;

-- Constraints. Dropped first so the script can be re-run.
-- If existing rows violate one, the whole migration fails and nothing changes.

ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_status_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_status_check CHECK (
    status IN ('initiated', 'in_progress', 'assembling', 'completed', 'failed', 'storage_missing')
);

-- Chunked uploads have both values; normal uploads have neither.
-- Written without AND/OR over nullable comparisons: a CHECK that evaluates to
-- NULL passes, so "chunk_size > 0 AND total_chunks > 0" alone would accept a
-- NULL total_chunks.
ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_chunk_layout_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_chunk_layout_check CHECK (
    (chunk_size IS NULL) = (total_chunks IS NULL)
    AND (chunk_size IS NULL OR (chunk_size > 0 AND total_chunks > 0))
);

-- A token outside 'assembling' would mean a status change forgot to clear it.
ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_assembly_token_check;
ALTER TABLE uploads ADD CONSTRAINT uploads_assembly_token_check CHECK (
    assembly_token IS NULL OR status = 'assembling'
);

ALTER TABLE upload_chunks DROP CONSTRAINT IF EXISTS upload_chunks_values_check;
ALTER TABLE upload_chunks ADD CONSTRAINT upload_chunks_values_check CHECK (
    chunk_number >= 0 AND size >= 0 AND status = 'uploaded'
);

ALTER TABLE chunk_upload_attempts DROP CONSTRAINT IF EXISTS chunk_upload_attempts_values_check;
ALTER TABLE chunk_upload_attempts ADD CONSTRAINT chunk_upload_attempts_values_check CHECK (
    chunk_number >= 0 AND expected_size >= 0
);

-- A streaming attempt without a lease could never expire, and recovery would
-- never remove it, blocking that chunk forever.
ALTER TABLE chunk_upload_attempts DROP CONSTRAINT IF EXISTS chunk_upload_attempts_status_check;
ALTER TABLE chunk_upload_attempts ADD CONSTRAINT chunk_upload_attempts_status_check CHECK (
    status = 'pending_verification'
    OR (status = 'streaming' AND lease_expires_at IS NOT NULL)
);

-- Indexes for the sweeps. (upload_id, chunk_number) lookups already use the
-- indexes behind the UNIQUE constraints.

-- Stale-assembly claim, pending/completed upload recovery.
CREATE INDEX IF NOT EXISTS uploads_status_updated_at_idx
    ON uploads (status, updated_at);

-- Pending-attempt claim and expired-stream cleanup.
CREATE INDEX IF NOT EXISTS chunk_upload_attempts_status_lease_idx
    ON chunk_upload_attempts (status, lease_expires_at);

COMMIT;
