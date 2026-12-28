-- Newsroom calls by Marcus Cole and Hank Vance. Additive only.
-- newsroom_call_oks holds one row per person the operator marked as OK to call.
-- Those rows are write-once and never deleted: a trigger rejects both. Only
-- revocation may be filled in later, once. A phone, text, or all-channel
-- opt-out revokes every open OK for that number, whichever code wrote it.
-- Statements are split on the "-- STATEMENT" marker by lib/db/src/crm-migration.ts.

-- STATEMENT
CREATE TABLE IF NOT EXISTS newsroom_call_oks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164 varchar(20) NOT NULL,
  person_name text,
  basis text NOT NULL,
  note text,
  wording_version text NOT NULL,
  wording_text text NOT NULL,
  timezones text NOT NULL,
  source text NOT NULL,
  recorded_by text NOT NULL,
  granted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text
);

-- STATEMENT
CREATE INDEX IF NOT EXISTS newsroom_call_oks_phone_idx
  ON newsroom_call_oks (phone_e164, granted_at DESC);

-- STATEMENT
CREATE TABLE IF NOT EXISTS newsroom_call_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  caller text NOT NULL,
  call_type text NOT NULL,
  opening text NOT NULL,
  brief text NOT NULL,
  status text NOT NULL DEFAULT 'ready',
  status_note text,
  send_job_id text,
  at_once integer NOT NULL,
  max_minutes integer NOT NULL,
  cap_cents integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE TABLE IF NOT EXISTS newsroom_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid,
  ok_id uuid NOT NULL,
  send_job_id text,
  caller text NOT NULL,
  call_type text NOT NULL,
  person_name text,
  phone_e164 varchar(20) NOT NULL,
  opening text NOT NULL,
  brief text NOT NULL,
  max_minutes integer NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  note text,
  not_before timestamptz,
  provider_call_id text,
  provider_account_id text,
  conversation_id text,
  dialed_at timestamptz,
  answered_at timestamptz,
  ended_at timestamptz,
  seconds integer,
  cost_cents integer NOT NULL DEFAULT 0,
  opted_out boolean NOT NULL DEFAULT false,
  summary text,
  transcript jsonb,
  transcript_tries integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE INDEX IF NOT EXISTS newsroom_calls_campaign_idx
  ON newsroom_calls (campaign_id, status);

-- STATEMENT
CREATE INDEX IF NOT EXISTS newsroom_calls_phone_idx
  ON newsroom_calls (phone_e164, dialed_at);

-- STATEMENT
CREATE INDEX IF NOT EXISTS newsroom_calls_recent_idx
  ON newsroom_calls (created_at DESC);

-- STATEMENT
CREATE OR REPLACE FUNCTION newsroom_call_oks_protect()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'newsroom_call_oks is a legal record; DELETE is not allowed'
      USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - 'revoked_at' - 'revoked_reason')
     IS DISTINCT FROM
     (to_jsonb(OLD) - 'revoked_at' - 'revoked_reason') THEN
    RAISE EXCEPTION 'newsroom_call_oks cannot be changed'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND (
       NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
    OR NEW.revoked_reason IS DISTINCT FROM OLD.revoked_reason) THEN
    RAISE EXCEPTION 'a revoked OK cannot be restored; record a new one'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

-- STATEMENT
DROP TRIGGER IF EXISTS newsroom_call_oks_protect ON newsroom_call_oks;

-- STATEMENT
CREATE TRIGGER newsroom_call_oks_protect
  BEFORE UPDATE OR DELETE ON newsroom_call_oks
  FOR EACH ROW
  EXECUTE FUNCTION newsroom_call_oks_protect();

-- STATEMENT
CREATE OR REPLACE FUNCTION newsroom_call_oks_revoke_on_opt_out()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.channel IN ('phone', 'sms', 'all') THEN
    UPDATE newsroom_call_oks
       SET revoked_at = now(),
           revoked_reason = left('opt-out: ' || NEW.reason, 200)
     WHERE revoked_at IS NULL
       AND (phone_e164 = NEW.phone_e164
            OR phone_e164 IN (SELECT c.phone_e164 FROM contacts c WHERE c.id = NEW.contact_id));
  END IF;
  RETURN NEW;
END;
$$;

-- STATEMENT
DROP TRIGGER IF EXISTS newsroom_call_oks_revoke_on_opt_out ON suppressions;

-- STATEMENT
CREATE TRIGGER newsroom_call_oks_revoke_on_opt_out
  AFTER INSERT ON suppressions
  FOR EACH ROW
  EXECUTE FUNCTION newsroom_call_oks_revoke_on_opt_out();
