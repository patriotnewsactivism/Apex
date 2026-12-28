import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  authorizeRevenueOpsWebhook,
  verifyRevenueOpsSignature,
  webhookSecretFromCredentials,
} from '../revenue-ops-webhook-auth.js';

describe('revenue ops webhook auth', () => {
  const secret = 'test-webhook-secret';
  const rawBody = Buffer.from('{"event_id":"evt_1","event":"call.hangup"}');

  it('fails closed when the secret is missing', () => {
    const decision = authorizeRevenueOpsWebhook({
      secret: undefined,
      rawBody,
      signatureHeader: 'anything',
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.status).toBe(503);
  });

  it('fails closed when the raw body is unavailable', () => {
    const decision = authorizeRevenueOpsWebhook({
      secret,
      rawBody: null,
      signatureHeader: 'anything',
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.status).toBe(401);
  });

  it('accepts a matching HMAC-SHA256 signature', () => {
    const signature = createHmac('sha256', secret).update(rawBody).digest('base64');
    expect(verifyRevenueOpsSignature(rawBody, signature, secret)).toBe(true);
    expect(authorizeRevenueOpsWebhook({ secret, rawBody, signatureHeader: signature }).ok).toBe(true);
  });

  it('reads a webhook secret out of decrypted credentials', () => {
    expect(webhookSecretFromCredentials({ webhookSecret: 'abc' })).toBe('abc');
    expect(webhookSecretFromCredentials({ apiKey: 'nope' })).toBeNull();
  });

  it('mounts the router before admin auth and short-circuits duplicates', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const route = readFileSync(new URL('../routes/revenue-ops-webhooks.ts', import.meta.url), 'utf8');
    const authAt = index.indexOf("app.use('/api', requireAdminAuth)");
    const mountAt = index.indexOf("app.use('/api/revenue-ops', createRevenueOpsWebhookRouter())");
    expect(mountAt).toBeGreaterThan(0);
    expect(mountAt).toBeLessThan(authAt);
    expect(index).toContain('rawBody = buf');
    expect(route).toContain("stored === 'duplicate'");
    expect(route).toContain('authorizeRevenueOpsWebhook');
    expect(route).not.toContain('skipping signature verification');
  });
});
