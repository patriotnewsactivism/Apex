-- Structured context on goals so APEX-Stream ingest can keep the source
-- event (source_event_id, event_type, evidence_hash) without a second table.
-- Additive and idempotent.

ALTER TABLE goals ADD COLUMN IF NOT EXISTS context jsonb;
