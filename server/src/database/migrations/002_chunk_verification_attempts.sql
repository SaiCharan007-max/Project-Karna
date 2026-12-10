-- 002: count verification claims per chunk attempt
--
-- Every worker claim increments verification_attempts. The worker uses it to
-- give up on an attempt that keeps failing (unreadable file, rename that keeps
-- failing, crash loop) instead of retrying it forever: the attempt is rejected
-- and the client re-sends the chunk. Existing attempts start at 0.
-- Safe to run more than once.
--
-- Run with: node scripts/runSql.js src/database/migrations/002_chunk_verification_attempts.sql

BEGIN;

ALTER TABLE chunk_upload_attempts
    ADD COLUMN IF NOT EXISTS verification_attempts INTEGER NOT NULL DEFAULT 0;

ALTER TABLE chunk_upload_attempts DROP CONSTRAINT IF EXISTS chunk_upload_attempts_verification_attempts_check;
ALTER TABLE chunk_upload_attempts ADD CONSTRAINT chunk_upload_attempts_verification_attempts_check CHECK (
    verification_attempts >= 0
);

COMMIT;
