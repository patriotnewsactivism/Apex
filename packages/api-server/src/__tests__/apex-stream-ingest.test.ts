import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  apexStreamGoalId,
  parseApexStreamEvent,
  signApexStreamPayload,
  verifyApexStreamSignature,
} from '@workspace/core';

describe('apex stream ingest contract', () => {
  it('accepts anomaly.detected and comment.flagged payloads', () => {
    const parsed = parseApexStreamEvent({
      source_event_id: 'anom_1',
      event_type: 'anomaly.detected',
      evidence_hash: 'abc123',
    });
    expect(parsed.ok).toBe(true);
    expect(parseApexStreamEvent({ source_event_id: 'x', event_type: 'other', evidence_hash: 'h' }).ok).toBe(false);
  });

  it('verifies HMAC-SHA256 signatures and stable goal ids', () => {
    const secret = 'stream-secret';
    const raw = Buffer.from(JSON.stringify({ source_event_id: 'anom_1' }));
    const signature = signApexStreamPayload(secret, raw);
    expect(verifyApexStreamSignature(secret, raw, signature)).toBe(true);
    expect(verifyApexStreamSignature(secret, raw, 'sha256=deadbeef')).toBe(false);
    expect(apexStreamGoalId('anom_1')).toBe(apexStreamGoalId('anom_1'));
    expect(createHmac('sha256', secret).update(raw).digest('hex').length).toBe(64);
  });

  it('mounts the ingest route before admin auth and exposes last_stream_event_at', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const authAt = index.indexOf("app.use('/api', requireAdminAuth)");
    const mountAt = index.indexOf("app.use('/api/ingest', createApexStreamIngestRouter())");
    expect(mountAt).toBeGreaterThan(0);
    expect(mountAt).toBeLessThan(authAt);
    expect(index).toContain('last_stream_event_at: await lastStreamEventAt()');
    const route = readFileSync(new URL('../routes/apex-stream-ingest.ts', import.meta.url), 'utf8');
    expect(route).toContain('goals.context');
    expect(route).not.toMatch(/aws-sdk|@aws-sdk/);
  });
});
