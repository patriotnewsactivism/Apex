// Appointment booking & owner SMS notification for Daniel's outbound campaign,
// plus configurable watchdog timings and live-transfer default-off guard.

import { DANIEL_FROM_NUMBER } from '@workspace/core';

/**
 * PR #492 live-transfer kill switch guard: defaults to OFF when combined.
 * Daniel books appointments directly on the call instead of transferring.
 */
export function isLiveTransferEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OUTBOUND_DANIEL_TRANSFER ?? '').trim().toLowerCase();
  return raw === 'on' || raw === 'true' || raw === '1';
}

function envMs(name: string, fallback: number, min: number, max: number, env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env[name]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function silenceCheckMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(4_000, envMs('OUTBOUND_SILENCE_CHECK_MS', 6_000, 3_000, 30_000, env));
}

export function silenceHangupMs(env: NodeJS.ProcessEnv = process.env): number {
  return envMs('OUTBOUND_SILENCE_HANGUP_MS', 15_000, 6_000, 60_000, env);
}

export function ringbackTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return envMs('OUTBOUND_RINGBACK_TIMEOUT_MS', 40_000, 15_000, 120_000, env);
}

export function holdTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return envMs('OUTBOUND_DANIEL_HOLD_TIMEOUT_MS', 75_000, 30_000, 120_000, env);
}

export function openerRepromptMs(env: NodeJS.ProcessEnv = process.env): number {
  return envMs('OUTBOUND_OPENER_REPROMPT_MS', 4_000, 4_000, 8_000, env);
}

export function voicemailSilenceMs(env: NodeJS.ProcessEnv = process.env): number {
  return envMs('OUTBOUND_VOICEMAIL_SILENCE_MS', 3_500, 1_200, 8_000, env);
}

/** Cap machine / voicemail / IVR calls at ~45 s so Dave's 570 s / Assembly of Faith 72 s stalls never happen. */
export function machineMaxDurationMs(env: NodeJS.ProcessEnv = process.env): number {
  return envMs('OUTBOUND_MACHINE_MAX_DURATION_MS', 45_000, 20_000, 90_000, env);
}

export interface AppointmentSmsInput {
  businessName: string;
  contactName: string;
  callbackAt: string;
  phone: string;
  email: string | null;
}

export interface AppointmentSmsResult {
  sent: boolean;
  reason?: string;
  providerId?: string | null;
  text: string;
}

let smsFetchImpl: typeof fetch = (...args) => fetch(...args);
export function setAppointmentSmsFetchForTests(replacement: typeof fetch | null): void {
  smsFetchImpl = replacement ?? ((...args) => fetch(...args));
}

export function formatAppointmentOwnerSms(input: AppointmentSmsInput): string {
  const who = input.contactName.trim() || 'Contact';
  const email = input.email?.trim() || 'none';
  return `APEX Appointment: ${input.businessName} | ${who} | ${input.callbackAt} | ${input.phone} | ${email}`;
}

/**
 * Notify Matthew immediately on TELNYX_OWNER_NUMBER via Telnyx SMS when Daniel
 * locks in an appointment on a call. Never throws.
 */
export async function notifyOwnerOfAppointment(
  input: AppointmentSmsInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AppointmentSmsResult> {
  const text = formatAppointmentOwnerSms(input);
  const to = (env.TELNYX_OWNER_NUMBER ?? '').trim();
  const apiKey = (env.TELNYX_API_KEY ?? '').trim();
  const from = (env.TELNYX_MESSAGING_NUMBER || env.OUTBOUND_CAMPAIGN_FROM_NUMBER || DANIEL_FROM_NUMBER).trim();

  if (!to || !apiKey || !from) {
    console.warn('[campaign] appointment owner SMS skipped: TELNYX_OWNER_NUMBER or TELNYX_API_KEY not set');
    return { sent: false, reason: 'missing_env', text };
  }

  try {
    const res = await smsFetchImpl('https://api.telnyx.com/v2/messages', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from, to, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const err = await res.text().catch(() => '');
      console.warn(`[campaign] appointment owner SMS failed (${res.status}): ${err.slice(0, 160)}`);
      return { sent: false, reason: `http_${res.status}`, text };
    }
    const json = await res.json().catch(() => null) as { data?: { id?: string } } | null;
    return { sent: true, providerId: json?.data?.id ?? null, text };
  } catch (error) {
    console.warn('[campaign] appointment owner SMS error:', error instanceof Error ? error.message : String(error));
    return { sent: false, reason: 'network_error', text };
  }
}
