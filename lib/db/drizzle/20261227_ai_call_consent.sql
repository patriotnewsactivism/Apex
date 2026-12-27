-- Written agreement to AI sales calls. Additive only.
-- One row per signed form. The evidence columns are write-once and rows are
-- never deleted: a trigger rejects both. Only revocation, and the id of the
-- call job staged from the agreement, may be filled in later, once each.
-- A new phone, text, or all-channel opt-out revokes every open agreement for
-- that number or contact, whichever code path wrote the opt-out.
-- Statements are split on the "-- STATEMENT" marker by lib/db/src/crm-migration.ts.

-- STATEMENT
CREATE TABLE IF NOT EXISTS consent_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  contact_id uuid NOT NULL,
  channel text NOT NULL,
  status text NOT NULL DEFAULT 'unknown',
  consent_type text,
  scope text,
  source text,
  evidence jsonb,
  granted_at timestamptz,
  revoked_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE UNIQUE INDEX IF NOT EXISTS consent_records_org_contact_channel_unique
  ON consent_records (organization_id, contact_id, channel);

-- STATEMENT
CREATE TABLE IF NOT EXISTS contact_outreach_gates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  contact_id uuid NOT NULL,
  channel text NOT NULL,
  gate text NOT NULL DEFAULT 'pending',
  last_checked_at timestamptz,
  next_review_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE UNIQUE INDEX IF NOT EXISTS contact_outreach_gates_org_contact_channel_unique
  ON contact_outreach_gates (organization_id, contact_id, channel);

-- STATEMENT
CREATE TABLE IF NOT EXISTS ai_call_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id text NOT NULL,
  contact_id uuid NOT NULL,
  phone_e164 varchar(20) NOT NULL,
  full_name text NOT NULL,
  signature text NOT NULL,
  business_name text NOT NULL,
  email text NOT NULL,
  timezone text NOT NULL,
  seller_name text NOT NULL,
  disclosure_version text NOT NULL,
  disclosure_text text NOT NULL,
  disclosure_sha256 text NOT NULL,
  email_opt_in boolean NOT NULL DEFAULT false,
  page_url text NOT NULL,
  ip_address text,
  user_agent text,
  source text NOT NULL DEFAULT 'web',
  campaign text,
  email_send_id text,
  lead_id text,
  granted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  revoked_by text,
  call_job_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- STATEMENT
CREATE INDEX IF NOT EXISTS ai_call_consents_phone_idx
  ON ai_call_consents (phone_e164, granted_at DESC);

-- STATEMENT
CREATE INDEX IF NOT EXISTS ai_call_consents_contact_idx
  ON ai_call_consents (contact_id);

-- STATEMENT
CREATE OR REPLACE FUNCTION ai_call_consents_protect()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ai_call_consents is a legal record; DELETE is not allowed'
      USING ERRCODE = '55000';
  END IF;
  IF (to_jsonb(NEW) - 'revoked_at' - 'revoked_reason' - 'revoked_by' - 'call_job_id')
     IS DISTINCT FROM
     (to_jsonb(OLD) - 'revoked_at' - 'revoked_reason' - 'revoked_by' - 'call_job_id') THEN
    RAISE EXCEPTION 'ai_call_consents evidence cannot be changed'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND (
       NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
    OR NEW.revoked_reason IS DISTINCT FROM OLD.revoked_reason
    OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by) THEN
    RAISE EXCEPTION 'a revoked agreement cannot be restored; a new signed form is required'
      USING ERRCODE = '55000';
  END IF;
  IF OLD.call_job_id IS NOT NULL AND NEW.call_job_id IS DISTINCT FROM OLD.call_job_id THEN
    RAISE EXCEPTION 'a call was already staged from this agreement'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;

-- STATEMENT
DROP TRIGGER IF EXISTS ai_call_consents_protect ON ai_call_consents;

-- STATEMENT
CREATE TRIGGER ai_call_consents_protect
  BEFORE UPDATE OR DELETE ON ai_call_consents
  FOR EACH ROW
  EXECUTE FUNCTION ai_call_consents_protect();

-- STATEMENT
CREATE OR REPLACE FUNCTION ai_call_consents_revoke_on_opt_out()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.channel IN ('phone', 'sms', 'all') THEN
    UPDATE ai_call_consents
       SET revoked_at = now(),
           revoked_reason = left('opt-out: ' || NEW.reason, 200),
           revoked_by = coalesce(NEW.source, 'suppressions')
     WHERE revoked_at IS NULL
       AND (phone_e164 = NEW.phone_e164 OR contact_id = NEW.contact_id);
  END IF;
  RETURN NEW;
END;
$$;

-- STATEMENT
DROP TRIGGER IF EXISTS ai_call_consents_revoke_on_opt_out ON suppressions;

-- STATEMENT
CREATE TRIGGER ai_call_consents_revoke_on_opt_out
  AFTER INSERT ON suppressions
  FOR EACH ROW
  EXECUTE FUNCTION ai_call_consents_revoke_on_opt_out();
