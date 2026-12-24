/**
 * Guard: operator alerts (a new pilot application texts and emails the
 * operator) skip only the two confirmations, only for the operator's own
 * allowlisted number and address, only with the fixed wording, and only up to
 * the daily cap. The kill switch, the lockout and do-not-contact still apply.
 *
 * No database, no provider calls: a fake fetch records what would go out.
 * Run: pnpm --filter @workspace/core exec tsx scripts/verify-operator-alerts.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MemorySendSafeguardStore,
  OPERATOR_ALERT_MESSAGES,
  SendSafeguard,
  SendSafeguardError,
  installSendSafeguardForTests,
  operatorAlertAllowlist,
  operatorAlertDailyCap,
  runWithSendCaller,
  type CreateSendJobInput,
} from '../packages/core/src/send-safeguard.ts';
import { sendOperatorAlert } from '../packages/core/src/operator-alerts.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(here, '..', p), 'utf8');
let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`  ✅ ${name}`);
    return;
  }
  failures += 1;
  console.error(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
}

// Fictional test values only. Real destinations live in server env.
const PHONE = '+18325550123';
const EMAIL = 'operator@example.com';
const OTHER = '+17135550199';
const SMS = OPERATOR_ALERT_MESSAGES.pilot_application.sms;
const MAIL = OPERATOR_ALERT_MESSAGES.pilot_application.email;

function engine(): { store: MemorySendSafeguardStore; safeguard: SendSafeguard } {
  const store = new MemorySendSafeguardStore();
  store.clock = new Date('2026-12-24T04:00:00.000Z');
  return { store, safeguard: new SendSafeguard(store) };
}

async function attempt(
  safeguard: SendSafeguard,
  input: Partial<CreateSendJobInput> & { recipients: CreateSendJobInput['recipients'] },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    return await runWithSendCaller(input.caller ?? 'background-job', async () => {
      const created = await safeguard.createJob({
        caller: 'background-job',
        createdBy: 'operator-alert',
        operatorAlert: 'pilot_application',
        ...input,
      });
      const first = input.recipients[0]!;
      await safeguard.assertSendAllowed(created.job.id, first.destination, first.channel);
      return { ok: true as const };
    });
  } catch (error) {
    return { ok: false, reason: error instanceof SendSafeguardError ? error.reason : `unexpected:${String(error)}` };
  }
}

const sms = (destination = PHONE, messageText = SMS) => ({ recipients: [{ channel: 'sms' as const, destination, messageText }] });
const mail = (destination = EMAIL, messageText = MAIL) => ({ recipients: [{ channel: 'email' as const, destination, messageText }] });

async function main(): Promise<void> {
  console.log('── configuration ──');
  const unset = operatorAlertAllowlist({});
  check('allowlist unset → alerts off', unset.phones.size === 0 && unset.emails.size === 0);
  const list = operatorAlertAllowlist({ APEX_OPERATOR_ALERT_DESTINATIONS: ' (832) 555-0123 , Operator@Example.com, junk, a@b' });
  check('allowlist normalizes phone and email, drops junk', list.phones.has(PHONE) && list.emails.has(EMAIL) && list.phones.size === 1 && list.emails.size === 1);
  check('daily cap defaults to 10', operatorAlertDailyCap({}) === 10);
  check('daily cap is configurable and bounded', operatorAlertDailyCap({ APEX_OPERATOR_ALERT_DAILY_CAP: '3' }) === 3 && operatorAlertDailyCap({ APEX_OPERATOR_ALERT_DAILY_CAP: '999' }) === 50);
  check('alert wording carries no placeholders for applicant text', !/\{\{|\$\{/.test(SMS + MAIL));

  console.log('\n── allowlist unset: nothing qualifies ──');
  delete process.env.APEX_OPERATOR_ALERT_DESTINATIONS;
  {
    const { safeguard } = engine();
    const r = await attempt(safeguard, sms());
    check('alert to an unlisted number is refused', !r.ok && r.reason === 'operator_alert_rejected', JSON.stringify(r));
  }

  process.env.APEX_OPERATOR_ALERT_DESTINATIONS = `${PHONE},${EMAIL}`;

  console.log('\n── allowlisted, fixed wording: goes out without confirmations ──');
  {
    const { store, safeguard } = engine();
    const t = await attempt(safeguard, sms());
    check('text alert to the operator clears', t.ok, JSON.stringify(t));
    const m = await attempt(safeguard, mail('OPERATOR@example.com'));
    check('email alert to the operator clears (case-insensitive)', m.ok, JSON.stringify(m));
    const audited = store.events.filter((row) => row.eventType === 'operator_alert');
    check('each alert writes an operator_alert audit row', audited.length === 2);
    check('audit rows mask the destination', audited.every((row) => !JSON.stringify(row.detail).includes('5550123') && !JSON.stringify(row.detail).includes('operator@')));
  }

  console.log('\n── every other shape is refused ──');
  {
    const { safeguard } = engine();
    const cases: Array<[string, Parameters<typeof attempt>[1]]> = [
      ['someone else\'s number', sms(OTHER)],
      ['changed wording', sms(PHONE, `${SMS} Applicant: Jane`)],
      ['email wording on a text', sms(PHONE, MAIL)],
      ['an agent caller', { ...sms(), caller: 'agent' }],
      ['a tool caller', { ...sms(), caller: 'tool' }],
      ['two recipients', { recipients: [...sms().recipients, ...mail().recipients] }],
      ['a phone call', { recipients: [{ channel: 'phone', destination: PHONE, messageText: SMS }] }],
      ['an unknown alert kind', { ...sms(), operatorAlert: 'anything' as never }],
      ['mixed with operatorDirect', { ...sms(), operatorDirect: true }],
    ];
    for (const [label, input] of cases) {
      const r = await attempt(safeguard, input);
      check(`refused: ${label}`, !r.ok && r.reason === 'operator_alert_rejected', JSON.stringify(r));
    }
    const plain = await runWithSendCaller('background-job', () => safeguard.createJob({ caller: 'background-job', createdBy: 'x', recipients: sms().recipients }));
    check('a job without operatorAlert still waits for confirmations', plain.job.status === 'waiting_confirm');
    const forged = await runWithSendCaller('background-job', () => safeguard.createJob({
      caller: 'background-job',
      createdBy: 'x',
      recipients: [{ ...sms().recipients[0]!, payload: { operatorAlert: 'pilot_application' } }],
    }));
    check('a caller-supplied alert marker is stripped', forged.recipients[0]!.payload.operatorAlert === undefined && forged.job.status === 'waiting_confirm');
  }

  console.log('\n── safety switches still apply ──');
  {
    const { store, safeguard } = engine();
    store.killSwitch = true;
    const k = await attempt(safeguard, sms());
    check('kill switch blocks the alert', !k.ok && k.reason === 'kill_switch', JSON.stringify(k));
    store.killSwitch = false;
    store.suppressed.add(`all:${PHONE}`);
    const s = await attempt(safeguard, sms());
    check('do-not-contact blocks the alert', !s.ok && s.reason === 'suppressed', JSON.stringify(s));
    store.code = { ...store.code, locked: true, lockedAt: store.now().toISOString() };
    const l = await attempt(safeguard, mail());
    check('the send-code lockout blocks the alert', !l.ok && l.reason === 'locked', JSON.stringify(l));
  }

  console.log('\n── allowlist re-checked at send time ──');
  {
    const { safeguard } = engine();
    const created = await runWithSendCaller('background-job', () => safeguard.createJob({ caller: 'background-job', createdBy: 'operator-alert', operatorAlert: 'pilot_application', ...sms() }));
    process.env.APEX_OPERATOR_ALERT_DESTINATIONS = EMAIL;
    let reason = 'sent';
    try {
      await runWithSendCaller('background-job', () => safeguard.assertSendAllowed(created.job.id, PHONE, 'sms'));
    } catch (error) {
      reason = error instanceof SendSafeguardError ? error.reason : 'unexpected';
    }
    check('a number removed from the allowlist is blocked before sending', reason === 'operator_alert_rejected', reason);
    process.env.APEX_OPERATOR_ALERT_DESTINATIONS = `${PHONE},${EMAIL}`;
  }

  console.log('\n── daily cap ──');
  {
    const { safeguard } = engine();
    process.env.APEX_OPERATOR_ALERT_DAILY_CAP = '2';
    const a = await attempt(safeguard, sms());
    const b = await attempt(safeguard, mail());
    const c = await attempt(safeguard, sms());
    check('alerts stop at the daily cap', a.ok && b.ok && !c.ok && c.reason === 'operator_alert_rejected', JSON.stringify([a, b, c]));
    delete process.env.APEX_OPERATOR_ALERT_DAILY_CAP;
  }

  console.log('\n── sendOperatorAlert end to end with a fake provider ──');
  {
    const { store, safeguard } = engine();
    installSendSafeguardForTests(safeguard);
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return new Response(JSON.stringify({ data: { id: 'prov_1' }, id: 'prov_1' }), { status: 200 });
    }) as unknown as typeof fetch;
    const env = {
      APEX_OPERATOR_ALERT_DESTINATIONS: `${PHONE},${EMAIL}`,
      TELNYX_API_KEY: 'test-telnyx',
      TELNYX_MESSAGING_NUMBER: '+18325550100',
      RESEND_API_KEY: 'test-resend',
      RESEND_FROM_EMAIL: 'alerts@example.com',
    };
    const result = await sendOperatorAlert('pilot_application', { env, fetchImpl: fakeFetch });
    check('one text and one email go out', result.length === 2 && result.every((row) => row.status === 'sent'), JSON.stringify(result));
    check('the text goes to Telnyx with the fixed wording', calls.some((c) => c.url.includes('api.telnyx.com') && c.body.to === PHONE && c.body.text === SMS));
    check('the email goes to Resend with the fixed wording', calls.some((c) => c.url.includes('api.resend.com') && JSON.stringify(c.body.to) === JSON.stringify([EMAIL]) && c.body.text === MAIL));
    check('results mask the destination', result.every((row) => !row.to.includes('5550123') && !row.to.startsWith('operator')));
    const sent = [...store.recipients.values()].filter((row) => row.status === 'sent');
    check('both recipients are recorded as sent', sent.length === 2);

    calls.length = 0;
    const off = await sendOperatorAlert('pilot_application', { env: { ...env, APEX_OPERATOR_ALERT_DESTINATIONS: '' }, fetchImpl: fakeFetch });
    check('no allowlist → no alerts and no provider calls', off.length === 0 && calls.length === 0);

    store.killSwitch = true;
    const blocked = await sendOperatorAlert('pilot_application', { env, fetchImpl: fakeFetch });
    check('kill switch → nothing reaches a provider, nothing throws', blocked.every((row) => row.status === 'blocked') && calls.length === 0, JSON.stringify(blocked));
    store.killSwitch = false;

    const noProvider = await sendOperatorAlert('pilot_application', { env: { APEX_OPERATOR_ALERT_DESTINATIONS: PHONE }, fetchImpl: fakeFetch });
    check('missing Telnyx config → skipped, not thrown', noProvider.length === 1 && noProvider[0]!.status === 'skipped');
    installSendSafeguardForTests(null);
  }

  console.log('\n── wiring ──');
  const alerts = read('packages/core/src/operator-alerts.ts');
  const gate = alerts.indexOf('assertSendAllowed(jobId');
  check('provider calls come after assertSendAllowed', gate > 0 && alerts.indexOf('fetchImpl(TELNYX_MESSAGES_URL') > gate && alerts.indexOf('fetchImpl(RESEND_EMAILS_URL') > gate);
  const intake = read('packages/api-server/src/routes/pilot-intake.ts');
  check('pilot intake alerts only on a new application', /rows\.length > 0[\s\S]{0,200}notifyOperatorOfPilotApplication/.test(intake));
  check('pilot intake does not wait on the alert', !/await\s+notifyOperatorOfPilotApplication/.test(intake));
  const env = read('.env.example');
  check('.env.example documents the alert allowlist without a real value', env.includes('APEX_OPERATOR_ALERT_DESTINATIONS') && env.includes('APEX_OPERATOR_ALERT_DAILY_CAP'));

  console.log(failures === 0 ? '\nOperator alert checks passed.' : `\n${failures} operator alert check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
