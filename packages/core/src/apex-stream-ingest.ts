/**
 * One-way APEX-Stream → Apex ingest. HMAC-SHA256 over the raw body.
 * No AWS SDK and no shared database: Apex only stores the signed event
 * on a goal/approval task in its own Postgres.
 */
import crypto from 'node:crypto';

export const APEX_STREAM_EVENT_TYPES = ['anomaly.detected', 'comment.flagged'] as const;
export type ApexStreamEventType = (typeof APEX_STREAM_EVENT_TYPES)[number];

export interface ApexStreamIngestEvent {
  source_event_id: string;
  event_type: ApexStreamEventType;
  evidence_hash: string;
  title?: string;
  summary?: string;
  source_id?: string;
  occurred_at?: string;
  payload?: Record<string, unknown>;
}

export function apexStreamIngestSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.APEX_STREAM_INGEST_SECRET?.trim() || null;
}

export function signApexStreamPayload(secret: string, rawBody: string | Buffer): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export function verifyApexStreamSignature(
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!secret || !signatureHeader || rawBody.length === 0) return false;
  const expected = Buffer.from(signApexStreamPayload(secret, rawBody));
  const given = Buffer.from(signatureHeader.trim());
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

export function parseApexStreamEvent(body: unknown):
  | { ok: true; event: ApexStreamIngestEvent }
  | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: 'JSON object required' };
  const row = body as Record<string, unknown>;
  const sourceEventId = typeof row.source_event_id === 'string' ? row.source_event_id.trim() : '';
  const eventType = typeof row.event_type === 'string' ? row.event_type.trim() : '';
  const evidenceHash = typeof row.evidence_hash === 'string' ? row.evidence_hash.trim() : '';
  if (!sourceEventId || sourceEventId.length > 200) {
    return { ok: false, error: 'source_event_id is required' };
  }
  if (!APEX_STREAM_EVENT_TYPES.includes(eventType as ApexStreamEventType)) {
    return { ok: false, error: 'event_type must be anomaly.detected or comment.flagged' };
  }
  if (!evidenceHash || evidenceHash.length > 200) {
    return { ok: false, error: 'evidence_hash is required' };
  }
  return {
    ok: true,
    event: {
      source_event_id: sourceEventId,
      event_type: eventType as ApexStreamEventType,
      evidence_hash: evidenceHash,
      title: typeof row.title === 'string' ? row.title.slice(0, 200) : undefined,
      summary: typeof row.summary === 'string' ? row.summary.slice(0, 2000) : undefined,
      source_id: typeof row.source_id === 'string' ? row.source_id.slice(0, 200) : undefined,
      occurred_at: typeof row.occurred_at === 'string' ? row.occurred_at : undefined,
      payload: row,
    },
  };
}

export function apexStreamGoalId(sourceEventId: string): string {
  const digest = crypto.createHash('sha256').update(sourceEventId).digest('hex').slice(0, 32);
  return `apex-stream-${digest}`;
}

export function apexStreamTaskId(sourceEventId: string): string {
  const digest = crypto.createHash('sha256').update(`task:${sourceEventId}`).digest('hex').slice(0, 32);
  return `apex-stream-task-${digest}`;
}

export function apexStreamApprovalId(sourceEventId: string): string {
  const digest = crypto.createHash('sha256').update(`approval:${sourceEventId}`).digest('hex').slice(0, 32);
  return `apex-stream-approval-${digest}`;
}
