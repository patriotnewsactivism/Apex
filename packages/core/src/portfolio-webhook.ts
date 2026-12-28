/**
 * Signed outbound hook for BuildMyBot2 POST /api/webhooks/apex.
 *
 * Headers match buildmybot2 docs/INTEGRATIONS_APEX.md:
 *   X-Apex-Timestamp: unix seconds
 *   X-Apex-Signature: sha256=<HMAC-SHA256 hex of "${timestamp}.${rawBody}">
 *
 * JSON carries idempotency_key, external_id, business_name, website_url,
 * industry, and contact, plus optional source, event_type, and booked_at.
 *
 * No-op when the BuildMyBot webhook URL or secret is unset. Never places a
 * call, sends a text, or emails a lead. Consent checks stay on Apex's
 * existing outbound path.
 */
import { createHmac } from 'node:crypto';
import { isIcpIndustry } from './industry-taxonomy.js';

export interface PortfolioWebhookPayload {
  idempotency_key: string;
  external_id: string;
  business_name: string;
  website_url: string | null;
  industry: string | null;
  contact: {
    name: string | null;
    email: string | null;
    phone: string | null;
  };
  source?: string;
  event_type?: string;
  booked_at?: string;
  icp?: boolean;
}

export interface PortfolioWebhookConfig {
  url: string | null;
  secret: string | null;
  disabledReason: string | null;
}

const DEFAULT_PATH = '/api/webhooks/apex';

const CONFIG_PAIRS: Array<[string, string]> = [
  ['BUILDMYBOT_WEBHOOK_URL', 'BUILDMYBOT_WEBHOOK_SECRET'],
  ['APEX_BUILDMYBOT_WEBHOOK_URL', 'APEX_BUILDMYBOT_WEBHOOK_SECRET'],
  ['APEX_PORTFOLIO_WEBHOOK_URL', 'APEX_PORTFOLIO_WEBHOOK_SECRET'],
  ['APEX_OUTBOUND_WEBHOOK_URL', 'APEX_OUTBOUND_WEBHOOK_SECRET'],
];

function firstCompletePair(
  env: Record<string, string | undefined>,
): { url: string; secret: string } | null {
  for (const [urlKey, secretKey] of CONFIG_PAIRS) {
    const url = env[urlKey]?.trim() || '';
    const secret = env[secretKey]?.trim() || '';
    if (url && secret) return { url, secret };
  }
  return null;
}

function resolveWebhookUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const path = parsed.pathname.replace(/\/+$/, '');
  if (!path) return `${parsed.origin}${DEFAULT_PATH}`;
  if (path.endsWith(DEFAULT_PATH)) {
    parsed.pathname = path;
    return parsed.toString();
  }
  return parsed.toString();
}

export function portfolioWebhookConfig(
  env: Record<string, string | undefined> = process.env,
): PortfolioWebhookConfig {
  const pair = firstCompletePair(env);
  if (!pair) {
    return { url: null, secret: null, disabledReason: 'BuildMyBot webhook URL or secret is unset' };
  }
  try {
    const parsed = new URL(pair.url);
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return { url: pair.url, secret: pair.secret, disabledReason: 'BuildMyBot webhook URL must be https' };
    }
    return { url: resolveWebhookUrl(pair.url), secret: pair.secret, disabledReason: null };
  } catch {
    return { url: pair.url, secret: pair.secret, disabledReason: 'BuildMyBot webhook URL is invalid' };
  }
}

export function signBuildMyBotPayload(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

export function buildPortfolioWebhookPayload(input: {
  event: 'lead.qualified' | 'call.booked' | 'lead.booked';
  externalId: string;
  businessName: string;
  websiteUrl?: string | null;
  industry?: string | null;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  bookedAt?: Date | string | null;
}): PortfolioWebhookPayload {
  const eventType = input.event === 'call.booked' ? 'lead.booked' : input.event;
  const idempotency = `${eventType}:${input.externalId}`;
  const bookedAt = input.bookedAt
    ? (input.bookedAt instanceof Date ? input.bookedAt.toISOString() : input.bookedAt)
    : undefined;
  return {
    idempotency_key: idempotency,
    external_id: input.externalId,
    business_name: input.businessName,
    website_url: input.websiteUrl ?? null,
    industry: input.industry ?? null,
    contact: {
      name: input.contactName ?? null,
      email: input.contactEmail ?? null,
      phone: input.contactPhone ?? null,
    },
    source: 'apex',
    event_type: eventType,
    ...(bookedAt ? { booked_at: bookedAt } : {}),
    icp: isIcpIndustry(input.industry),
  };
}

export type PortfolioFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number }>;

export async function emitPortfolioWebhook(
  payload: PortfolioWebhookPayload,
  opts: {
    config?: PortfolioWebhookConfig;
    fetchFn?: PortfolioFetch;
    now?: Date;
  } = {},
): Promise<{ sent: boolean; skipped: boolean; reason: string | null; status?: number }> {
  const config = opts.config ?? portfolioWebhookConfig();
  if (config.disabledReason || !config.url || !config.secret) {
    return { sent: false, skipped: true, reason: config.disabledReason };
  }
  const rawBody = JSON.stringify(payload);
  const timestamp = String(Math.floor((opts.now ?? new Date()).getTime() / 1000));
  const fetchFn = opts.fetchFn ?? (async (url, init) => {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8_000) });
    return { status: res.status };
  });
  try {
    const res = await fetchFn(config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Apex-Timestamp': timestamp,
        'X-Apex-Signature': signBuildMyBotPayload(config.secret, timestamp, rawBody),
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

export async function notifyQualifiedLead(input: {
  leadId: string;
  businessName: string;
  websiteUrl?: string | null;
  industry?: string | null;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
}): Promise<void> {
  await emitPortfolioWebhook(buildPortfolioWebhookPayload({
    event: 'lead.qualified',
    externalId: input.leadId,
    businessName: input.businessName,
    websiteUrl: input.websiteUrl,
    industry: input.industry,
    contactName: input.contactName,
    contactEmail: input.contactEmail,
    contactPhone: input.contactPhone,
  })).catch((err) => {
    console.warn('[buildmybot-webhook] qualified lead notify failed:', err instanceof Error ? err.message : String(err));
  });
}

export async function notifyBookedCall(input: {
  meetingId: string;
  businessName: string;
  websiteUrl?: string | null;
  industry?: string | null;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  bookedAt?: Date | string | null;
}): Promise<void> {
  await emitPortfolioWebhook(buildPortfolioWebhookPayload({
    event: 'lead.booked',
    externalId: input.meetingId,
    businessName: input.businessName,
    websiteUrl: input.websiteUrl,
    industry: input.industry,
    contactName: input.contactName,
    contactEmail: input.contactEmail,
    contactPhone: input.contactPhone,
    bookedAt: input.bookedAt ?? new Date(),
  })).catch((err) => {
    console.warn('[buildmybot-webhook] booked call notify failed:', err instanceof Error ? err.message : String(err));
  });
}
