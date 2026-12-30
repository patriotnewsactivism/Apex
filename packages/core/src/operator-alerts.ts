// Alerts from Apex to the operator's own phone and inbox (see "Operator
// alerts" in send-safeguard.ts). Each text and email still passes
// assertSendAllowed before Telnyx or Resend is called. Nothing here throws:
// an alert that cannot go out is logged with the destination masked and the
// caller carries on, because a missed alert must never break the request that
// raised it. The desk badge on Pilot applications shows the same news.

import {
  OPERATOR_ALERT_MESSAGES,
  assertSendAllowed,
  maskRehearsalDestination,
  openOutboundSendJob,
  operatorAlertAllowlist,
  operatorAlertText,
  recordOutboundSendResult,
  runWithSendCaller,
  SendSafeguardError,
  type OperatorAlertKind,
  type SendChannel,
} from './send-safeguard.js';

import { postResendEmail } from './resend-client.js';

const TELNYX_MESSAGES_URL = 'https://api.telnyx.com/v2/messages';

export interface OperatorAlertDelivery {
  channel: 'sms' | 'email';
  to: string;
  status: 'sent' | 'failed' | 'blocked' | 'skipped';
  reason?: string;
}

type Fetch = typeof fetch;

export async function sendOperatorAlert(
  kind: OperatorAlertKind,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: Fetch } = {},
): Promise<OperatorAlertDelivery[]> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const { phones, emails } = operatorAlertAllowlist(env);
  const out: OperatorAlertDelivery[] = [];
  if (phones.size === 0 && emails.size === 0) return out;
  return runWithSendCaller('background-job', async () => {
    for (const phone of phones) out.push(await deliver(kind, 'sms', phone, env, fetchImpl));
    for (const email of emails) out.push(await deliver(kind, 'email', email, env, fetchImpl));
    const summary = out.map((row) => `${row.channel}:${row.to}:${row.status}${row.reason ? `(${row.reason})` : ''}`).join(' ');
    console.log(`[operator-alert] ${kind} ${summary}`);
    return out;
  });
}

async function deliver(
  kind: OperatorAlertKind,
  channel: 'sms' | 'email',
  destination: string,
  env: NodeJS.ProcessEnv,
  fetchImpl: Fetch,
): Promise<OperatorAlertDelivery> {
  const masked = maskRehearsalDestination(channel as SendChannel, destination);
  const text = operatorAlertText(kind, channel)!;
  const provider = channel === 'sms' ? smsProvider(env) : emailProvider(env);
  if (!provider) return { channel, to: masked, status: 'skipped', reason: `${channel === 'sms' ? 'Telnyx messaging' : 'Resend'} not configured` };

  let jobId: string;
  let recipientId: string;
  try {
    const opened = await openOutboundSendJob({
      caller: 'background-job',
      createdBy: 'operator-alert',
      operatorAlert: kind,
      recipients: [{ channel, destination, messageText: text, payload: { kind: `operator_alert_${channel}` } }],
    });
    jobId = opened.jobId;
    recipientId = opened.recipientIds[0]!;
    await assertSendAllowed(jobId, destination, channel);
  } catch (error) {
    const reason = error instanceof SendSafeguardError ? error.reason : 'safeguard_error';
    return { channel, to: masked, status: 'blocked', reason };
  }

  try {
    if (channel === 'sms') {
      const res = await fetchImpl(TELNYX_MESSAGES_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.key}` },
        body: JSON.stringify({ from: provider.from, to: destination, text }),
      });
      const body = res.ok ? await res.json().catch(() => null) as { data?: { id?: string } } | null : null;
      await recordOutboundSendResult(jobId, recipientId, res.ok ? 'sent' : 'failed', body?.data?.id ?? null).catch(() => undefined);
      return res.ok
        ? { channel, to: masked, status: 'sent' }
        : { channel, to: masked, status: 'failed', reason: `provider ${res.status}` };
    }
    const sent = await postResendEmail({
      apiKey: provider.key,
      from: provider.from,
      to: [destination],
      subject: OPERATOR_ALERT_MESSAGES[kind].emailSubject,
      text,
    }, fetchImpl);
    await recordOutboundSendResult(jobId, recipientId, sent.ok ? 'sent' : 'failed', sent.id).catch(() => undefined);
    return sent.ok
      ? { channel, to: masked, status: 'sent' }
      : { channel, to: masked, status: 'failed', reason: sent.error || `provider ${sent.status}` };
  } catch {
    await recordOutboundSendResult(jobId, recipientId, 'failed').catch(() => undefined);
    return { channel, to: masked, status: 'failed', reason: 'provider unreachable' };
  }
}

function smsProvider(env: NodeJS.ProcessEnv): { key: string; from: string } | null {
  const key = env.TELNYX_API_KEY?.trim();
  const from = env.TELNYX_MESSAGING_NUMBER?.trim();
  return key && from ? { key, from } : null;
}

function emailProvider(env: NodeJS.ProcessEnv): { key: string; from: string } | null {
  const key = env.RESEND_API_KEY?.trim();
  const email = env.RESEND_FROM_EMAIL?.trim();
  if (!key || !email) return null;
  return { key, from: `Apex <${email}>` };
}
