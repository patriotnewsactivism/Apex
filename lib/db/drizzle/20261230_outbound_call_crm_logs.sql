-- CRM call logs and website-contact capture for outbound campaigns. Additive only.

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS website_contact_name text;

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS website_contact_role text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS hangup_cause text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS ring_ms integer;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS duration_ms integer;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS website_contact_name text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS website_contact_role text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS callback_at text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS crm_contact_id text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS crm_logged_at timestamptz;

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_crm_logs (
  id text PRIMARY KEY,
  session_id text NOT NULL,
  campaign_id text NOT NULL,
  lead_id text,
  contact_id text,
  rep text NOT NULL,
  spoken_name text NOT NULL,
  test_call boolean NOT NULL DEFAULT false,
  to_number text NOT NULL,
  outcome text NOT NULL DEFAULT 'dialing',
  duration_ms integer NOT NULL DEFAULT 0,
  ring_ms integer NOT NULL DEFAULT 0,
  transcript text NOT NULL DEFAULT '',
  recording_url text,
  website_contact_name text,
  website_contact_role text,
  callback_at text,
  summary text,
  finalized boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE UNIQUE INDEX IF NOT EXISTS outbound_call_crm_logs_session_uidx
  ON outbound_call_crm_logs (session_id);
