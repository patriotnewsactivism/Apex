/**
 * Signed outbound hook for sibling apps (BuildMyBot2 auto-demo previews,
 * Atlas CRM / AtlasDesk). No-op when the URL or secret is unset.
 *
 * This never places a call, sends a text, or emails a lead. It POSTs JSON
 * to an operator-configured HTTPS endpoint. Consent checks stay on Apex's
 * existing outbound path.
 */
import { isIcpIndustry } from './industry-taxonomy.js';
import { signWebhookPayload } from './reporting-integrations.js';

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
  event: 'lead.qualified' | 'call.booked';
  icp: boolean;
}

export interface PortfolioWebhookConfig {
  url: string | null;
  secret: string | null;
  disabledReason: string | null;
}

export function portfolioWebhookConfig(
  env: Record<string, string | undefined> = process.env,
): PortfolioWebhookConfig {
  const url = env.APEX_PORTFOLIO_WEBHOOK_URL?.trim() || env.APEX_OUTBOUND_WEBHOOK_URL?.trim() || null;
  const secret = env.APEX_PORTFOLIO_WEBHOOK_SECRET?.trim() || env.APEX_OUTBOUND_WEBHOOK_SECRET?.trim() || null;
  if (!url || !secret) {
    return { url, secret, disabledReason: 'portfolio webhook URL or secret is unset' };
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return { url, secret, disabledReason: 'portfolio webhook URL must be https' };
    }
  } catch {
    return { url, secret, disabledReason: 'portfolio webhook URL is invalid' };
  }
  return { url, secret, disabledReason: null };
}

export function buildPortfolioWebhookPayload(input: {
  event: PortfolioWebhookPayload['event'];
  externalId: string;
  businessName: string;
  websiteUrl?: string | null;
  industry?: string | null;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
}): PortfolioWebhookPayload {
  const idempotency = `${input.event}:${input.externalId}`;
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
    event: input.event,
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
  } = {},
): Promise<{ sent: boolean; skipped: boolean; reason: string | null; status?: number }> {
  const config = opts.config ?? portfolioWebhookConfig();
  if (config.disabledReason || !config.url || !config.secret) {
    return { sent: false, skipped: true, reason: config.disabledReason };
  }
  const body = JSON.stringify(payload);
  const fetchFn = opts.fetchFn ?? (async (url, init) => {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
    return { status: res.status };
  });
  try {
    const res = await fetchFn(config.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-apex-event': payload.event,
        'x-apex-delivery': payload.idempotency_key,
        'x-apex-signature': signWebhookPayload(config.secret, body),
      },
      body,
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
    console.warn('[portfolio-webhook] qualified lead notify failed:', err instanceof Error ? err.message : String(err));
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
}): Promise<void> {
  await emitPortfolioWebhook(buildPortfolioWebhookPayload({
    event: 'call.booked',
    externalId: input.meetingId,
    businessName: input.businessName,
    websiteUrl: input.websiteUrl,
    industry: input.industry,
    contactName: input.contactName,
    contactEmail: input.contactEmail,
    contactPhone: input.contactPhone,
  })).catch((err) => {
    console.warn('[portfolio-webhook] booked call notify failed:', err instanceof Error ? err.message : String(err));
  });
}
