-- Outbound AI call campaigns for web-design sales. Additive only.
-- Separate from lead_campaigns (research) and CRM contacts, with an optional
-- contact_id so a lead can be merged later. Statements split on "-- STATEMENT".

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_campaigns (
  id text PRIMARY KEY,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  kill_switch boolean NOT NULL DEFAULT false,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_leads (
  id text PRIMARY KEY,
  campaign_id text NOT NULL,
  contact_id text,
  business_name text NOT NULL,
  industry text,
  what_they_do text,
  city text,
  state text,
  website_url text,
  website_problem text,
  problem_verified_on text,
  main_phone text,
  phone_e164 text,
  phone_line_type text,
  business_email text,
  decision_maker_name text,
  decision_maker_title text,
  decision_maker_direct_contact text,
  years_in_business text,
  google_rating text,
  google_reviews text,
  call_opener text,
  sources text,
  notes text,
  consent_recorded boolean NOT NULL DEFAULT false,
  call_status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  outcome text,
  follow_up_at timestamptz,
  skip_reason text,
  last_attempt_at timestamptz,
  last_attempt_local_day text,
  last_attempt_local_hour integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE UNIQUE INDEX IF NOT EXISTS outbound_call_leads_campaign_phone_uidx
  ON outbound_call_leads (campaign_id, phone_e164)
  WHERE phone_e164 IS NOT NULL;

-- STATEMENT
CREATE INDEX IF NOT EXISTS outbound_call_leads_campaign_status_idx
  ON outbound_call_leads (campaign_id, call_status);

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_sessions (
  id text PRIMARY KEY,
  campaign_id text NOT NULL,
  lead_id text,
  agent_id text NOT NULL DEFAULT 'RT01',
  spoken_name text NOT NULL DEFAULT 'Daniel',
  test_call boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'dialing',
  stage text NOT NULL DEFAULT 'opening',
  sentiment text NOT NULL DEFAULT 'unknown',
  to_number text NOT NULL,
  from_number text,
  conference_name text,
  customer_call_control_id text,
  operator_call_control_id text,
  operator_join_role text,
  transcript text NOT NULL DEFAULT '',
  summary text,
  recording_url text,
  outcome text,
  answered_at timestamptz,
  hello_at timestamptz,
  first_word_at timestamptz,
  hello_to_first_word_ms integer,
  ended_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE INDEX IF NOT EXISTS outbound_call_sessions_campaign_status_idx
  ON outbound_call_sessions (campaign_id, status, created_at DESC);

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_events (
  id text PRIMARY KEY,
  campaign_id text NOT NULL,
  lead_id text,
  call_id text,
  kind text NOT NULL,
  message text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE INDEX IF NOT EXISTS outbound_call_events_campaign_created_idx
  ON outbound_call_events (campaign_id, created_at DESC);

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_dnc (
  id text PRIMARY KEY,
  phone_e164 text NOT NULL,
  reason text,
  source text NOT NULL,
  campaign_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE UNIQUE INDEX IF NOT EXISTS outbound_call_dnc_phone_uidx
  ON outbound_call_dnc (phone_e164);

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS agent_id text NOT NULL DEFAULT 'RT01';

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS spoken_name text NOT NULL DEFAULT 'Daniel';

-- STATEMENT
CREATE INDEX IF NOT EXISTS outbound_call_sessions_agent_idx
  ON outbound_call_sessions (campaign_id, agent_id);
