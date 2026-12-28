/**
 * Signed outbound sync from Apex calendar timeline events to Atlas CRM
 * POST /api/integrations/apex.
 *
 * Headers and HMAC match atlas-crm docs/INBOUND-SYNC.md:
 *   X-Atlas-Timestamp
 *   X-Atlas-Signature: sha256=<HMAC-SHA256 hex of "${timestamp}.${rawBody}">
 *   X-Atlas-Idempotency-Key: <idempotency_key>
 *
 * timeline.event_kind stays aligned with Apex contact_timeline:
 * booking | reschedule | cancellation | no_show.
 *
 * No-op when ATLAS_CRM_WEBHOOK_URL or ATLAS_CRM_WEBHOOK_SECRET is unset.
 * Never places a call, sends a text, or emails a lead.
 */
import { createHmac } from 'node:crypto';

export const ATLAS_TIMELINE_KINDS = ['booking', 'reschedule', 'cancellation', 'no_show'] as const;
export type AtlasTimelineKind = (typeof ATLAS_TIMELINE_KINDS)[number];

const EVENT_FOR_KIND: Record<AtlasTimelineKind, string> = {
  booking: 'booking.created',
  reschedule: 'booking.rescheduled',
  cancellation: 'booking.cancelled',
  no_show: 'booking.no_show',
};

export interface AtlasCrmWebhookConfig {
  url: string | null;
  secret: string | null;
  disabledReason: string | null;
}

export interface AtlasCrmBookingPayload {
  event: string;
  external_id: string;
  idempotency_key: string;
  occurred_at: string;
  contact: {
    external_id: string | null;
    name: string | null;
    email: string | null;
    phone: string | null;
    company: string | null;
    industry: string | null;
  };
  booking: {
    title: string;
    start: string | null;
    end: string | null;
    status: string | null;
    meeting_url: string | null;
    timezone: string | null;
  };
  timeline: {
    event_kind: AtlasTimelineKind;
    channel: 'calendar';
    summary: string;
  };
}

export function atlasCrmWebhookConfig(
  env: Record<string, string | undefined> = process.env,
): AtlasCrmWebhookConfig {
  const rawUrl = env.ATLAS_CRM_WEBHOOK_URL?.trim() || env.APEX_ATLAS_CRM_WEBHOOK_URL?.trim() || null;
  const secret = env.ATLAS_CRM_WEBHOOK_SECRET?.trim() || env.APEX_ATLAS_CRM_WEBHOOK_SECRET?.trim() || null;
  if (!rawUrl || !secret) {
    return { url: rawUrl, secret, disabledReason: 'Atlas CRM webhook URL or secret is unset' };
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return { url: rawUrl, secret, disabledReason: 'Atlas CRM webhook URL must be https' };
    }
    const path = parsed.pathname.replace(/\/+$/, '');
    const url = path.endsWith('/api/integrations/apex')
      ? parsed.toString().replace(/\/+$/, '')
      : `${parsed.origin}/api/integrations/apex`;
    return { url, secret, disabledReason: null };
  } catch {
    return { url: rawUrl, secret, disabledReason: 'Atlas CRM webhook URL is invalid' };
  }
}

export function isAtlasTimelineKind(kind: string): kind is AtlasTimelineKind {
  return (ATLAS_TIMELINE_KINDS as readonly string[]).includes(kind);
}

export function signAtlasCrmPayload(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

export function buildAtlasCrmBookingPayload(input: {
  kind: AtlasTimelineKind;
  meetingId: string;
  idempotencyKey: string;
  occurredAt: Date;
  summary: string;
  contactId?: string | null;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  company?: string | null;
  industry?: string | null;
  title?: string | null;
  start?: Date | null;
  end?: Date | null;
  status?: string | null;
  meetingUrl?: string | null;
  timezone?: string | null;
}): AtlasCrmBookingPayload {
  return {
    event: EVENT_FOR_KIND[input.kind],
    external_id: input.meetingId,
    idempotency_key: input.idempotencyKey,
    occurred_at: input.occurredAt.toISOString(),
    contact: {
      external_id: input.contactId ?? null,
      name: input.contactName ?? null,
      email: input.contactEmail ?? null,
      phone: input.contactPhone ?? null,
      company: input.company ?? null,
      industry: input.industry ?? null,
    },
    booking: {
      title: input.title?.trim() || input.summary,
      start: input.start ? input.start.toISOString() : null,
      end: input.end ? input.end.toISOString() : null,
      status: input.status ?? null,
      meeting_url: input.meetingUrl ?? null,
      timezone: input.timezone ?? null,
    },
    timeline: {
      event_kind: input.kind,
      channel: 'calendar',
      summary: input.summary,
    },
  };
}

export type AtlasCrmFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number }>;

export async function emitAtlasCrmBookingEvent(
  payload: AtlasCrmBookingPayload,
  opts: {
    config?: AtlasCrmWebhookConfig;
    fetchFn?: AtlasCrmFetch;
    now?: Date;
  } = {},
): Promise<{ sent: boolean; skipped: boolean; reason: string | null; status?: number }> {
  const config = opts.config ?? atlasCrmWebhookConfig();
  if (config.disabledReason || !config.url || !config.secret) {
    return { sent: false, skipped: true, reason: config.disabledReason };
  }
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor((opts.now ?? new Date()).getTime() / 1000));
  const fetchFn = opts.fetchFn ?? (async (url, init) => {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
    return { status: res.status };
  });
  try {
    const res = await fetchFn(config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Atlas-Timestamp': timestamp,
        'X-Atlas-Signature': signAtlasCrmPayload(config.secret, timestamp, rawBody),
        'X-Atlas-Idempotency-Key': payload.idempotency_key,
      },
      body: rawBody,
    });
    return { sent: res.status >= 200 && res.status < 300, skipped: false, reason: null, status: res.status };
  } catch (err) {
    return {
      sent: false,
      skipped: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function notifyAtlasCrmTimeline(input: Parameters<typeof buildAtlasCrmBookingPayload>[0]): Promise<void> {
  await emitAtlasCrmBookingEvent(buildAtlasCrmBookingPayload(input)).catch((err) => {
    console.warn('[atlas-crm-webhook] timeline notify failed:', err instanceof Error ? err.message : String(err));
  });
}
