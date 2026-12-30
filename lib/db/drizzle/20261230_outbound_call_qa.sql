-- Daniel post-call QA reviews and per-campaign learned conversational rules. Additive only.

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_qa (
  id text PRIMARY KEY,
  session_id text NOT NULL,
  campaign_id text NOT NULL,
  score integer NOT NULL CHECK (score >= 0 AND score <= 100),
  problems jsonb NOT NULL DEFAULT '[]'::jsonb,
  lessons jsonb NOT NULL DEFAULT '[]'::jsonb,
  timings jsonb NOT NULL DEFAULT '{}'::jsonb,
  model text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE UNIQUE INDEX IF NOT EXISTS outbound_call_qa_session_uidx
  ON outbound_call_qa (session_id);

-- STATEMENT
CREATE INDEX IF NOT EXISTS outbound_call_qa_campaign_created_idx
  ON outbound_call_qa (campaign_id, created_at DESC);

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_qa_lessons (
  campaign_id text PRIMARY KEY,
  lessons jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
