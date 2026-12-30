-- One-off SQL to retag today's (2026-12-30) pickup_hangup sessions and clean false
-- @donmatthews.live captured emails (e.g. oremaildaniel@donmatthews.live).
-- DO NOT RUN AUTOMATICALLY — review and execute manually against prod DB 'apex'.

BEGIN;

-- 1. Backup affected tables first
CREATE TABLE IF NOT EXISTS outbound_call_sessions_bak_20261230_pickup_hangup AS
SELECT * FROM outbound_call_sessions
WHERE created_at >= '2026-12-30 00:00:00-06'::timestamptz;

CREATE TABLE IF NOT EXISTS outbound_call_leads_bak_20261230_email_cleanup AS
SELECT * FROM outbound_call_leads
WHERE captured_email ILIKE '%@donmatthews.live%';

-- 2. Retag today's human pickups where Daniel spoke his opener and the person hung up before a real exchange
UPDATE outbound_call_sessions
SET outcome = 'pickup_hangup',
    updated_at = NOW()
WHERE created_at >= '2026-12-30 00:00:00-06'::timestamptz
  AND test_call = FALSE
  AND answered_at IS NOT NULL
  AND COALESCE(voicemail_left, FALSE) = FALSE
  AND COALESCE(amd_decision, '') <> 'machine'
  AND COALESCE(amd_result, '') NOT ILIKE '%machine%'
  AND COALESCE(amd_result, '') NOT ILIKE '%beep%'
  AND COALESCE(outcome, '') NOT IN (
    'voicemail', 'voicemail_no_message', 'appointment_set', 'interested',
    'callback_requested', 'dnc', 'not_interested', 'wrong_contact', 'ivr', 'pickup_hangup'
  )
  AND transcript LIKE '%Agent:%'
  AND (
    transcript NOT LIKE '%Them:%'
    OR (
      -- At most one short greeting line from Them:
      (LENGTH(transcript) - LENGTH(REPLACE(transcript, 'Them:', ''))) / 5 = 1
      AND transcript ~* 'Them:\s*(hello|hi|hey|yes|yeah|yep|speaking)[.!?\s]*($|\n)'
    )
  );

-- 3. Clear false captured emails from Daniel's own voicemail line (@donmatthews.live)
UPDATE outbound_call_sessions
SET captured_email = NULL,
    updated_at = NOW()
WHERE captured_email ILIKE '%@donmatthews.live%'
   OR id IN (
     '8dc78751-0000-0000-0000-000000000000', -- prefix match below handles full UUIDs
     '430aad2f-0000-0000-0000-000000000000'
   )
   OR id::text LIKE '8dc78751%'
   OR id::text LIKE '430aad2f%'
   OR id::text LIKE 'fdbd20a2%'
   OR id::text LIKE 'd279d5ea%';

UPDATE outbound_call_leads
SET captured_email = NULL,
    updated_at = NOW()
WHERE captured_email ILIKE '%@donmatthews.live%';

COMMIT;
