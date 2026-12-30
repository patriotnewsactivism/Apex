-- Follow-up email capture for outbound campaign calls. Additive only.

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS captured_email text;

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS email_declined boolean NOT NULL DEFAULT false;

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS email_unsubscribed boolean NOT NULL DEFAULT false;

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS follow_up_email_sent_at timestamptz;

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS intro_email_sent_at timestamptz;

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS intro_email_status text;

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS intro_resend_id text;

-- STATEMENT
ALTER TABLE outbound_call_leads ADD COLUMN IF NOT EXISTS call_after timestamptz;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS captured_email text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS follow_up_email_status text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS follow_up_resend_id text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS amd_result text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS amd_decision text;

-- STATEMENT
ALTER TABLE outbound_call_sessions ADD COLUMN IF NOT EXISTS voicemail_left boolean NOT NULL DEFAULT false;

-- STATEMENT
CREATE TABLE IF NOT EXISTS outbound_call_followup_emails (
  id text PRIMARY KEY,
  campaign_id text NOT NULL,
  lead_id text NOT NULL,
  session_id text NOT NULL,
  to_email text NOT NULL,
  status text NOT NULL,
  resend_id text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE UNIQUE INDEX IF NOT EXISTS outbound_call_followup_emails_lead_uidx
  ON outbound_call_followup_emails (campaign_id, lead_id);
