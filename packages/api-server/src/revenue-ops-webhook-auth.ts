/**
 * Revenue-ops webhook authentication helpers. Pure: no database, no network.
 * The router fails closed when the secret or the raw body is missing.
 */
import crypto from 'node:crypto';

export function bufferFromRawBody(req: { rawBody?: Buffer }, cap = 256 * 1024): Buffer | null {
  const raw = req.rawBody;
  if (!raw || raw.length === 0) return null;
  return raw.length <= cap ? raw : raw.subarray(0, cap);
}

function signaturesMatch(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** HMAC-SHA256 over the exact request bytes. Accepts base64 or sha256=<hex>. */
export function verifyRevenueOpsSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader || rawBody.length === 0) return false;
  const given = signatureHeader.trim();
  const hex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const base64 = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
  if (given.toLowerCase().startsWith('sha256=')) {
    return signaturesMatch(given.slice('sha256='.length).toLowerCase(), hex);
  }
  return signaturesMatch(given, base64) || signaturesMatch(given.toLowerCase(), hex);
}

export function webhookSecretFromCredentials(plain: Record<string, unknown> | null | undefined): string | null {
  if (!plain) return null;
  for (const key of ['webhookSecret', 'webhook_secret', 'secret', 'signingSecret', 'signing_secret']) {
    const value = plain[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export type RevenueOpsAuthDecision =
  | { ok: true }
  | { ok: false; status: 401 | 403 | 503; error: string };

export function authorizeRevenueOpsWebhook(input: {
  secret: string | undefined | null;
  rawBody: Buffer | null;
  signatureHeader: string | undefined;
}): RevenueOpsAuthDecision {
  if (!input.secret?.trim()) {
    return { ok: false, status: 503, error: 'Webhook secret is not configured' };
  }
  if (!input.rawBody || input.rawBody.length === 0) {
    return { ok: false, status: 401, error: 'Raw body unavailable' };
  }
  if (!input.signatureHeader?.trim()) {
    return { ok: false, status: 401, error: 'Signature missing' };
  }
  if (!verifyRevenueOpsSignature(input.rawBody, input.signatureHeader, input.secret.trim())) {
    return { ok: false, status: 403, error: 'Invalid signature' };
  }
  return { ok: true };
}
