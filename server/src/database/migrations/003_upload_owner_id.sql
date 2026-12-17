-- 003: upload ownership
--
-- Adds owner_id (Supabase Auth user UUID) to uploads so every file and upload
-- session is scoped to its owner. Nullable so existing pre-auth rows remain
-- intact; all authenticated API writes populate owner_id. Safe to run more than once.
--
-- Run with: node scripts/runSql.js src/database/migrations/003_upload_owner_id.sql

BEGIN;

ALTER TABLE uploads ADD COLUMN IF NOT EXISTS owner_id UUID;

CREATE INDEX IF NOT EXISTS uploads_owner_id_created_at_idx
    ON uploads (owner_id, created_at DESC);

COMMIT;
