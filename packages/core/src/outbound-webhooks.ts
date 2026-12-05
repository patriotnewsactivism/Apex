// Generic outbound webhook sender loop (overhaul Phase 6 gap closure).
//
// Phase 6 built signing, the retry schedule, and the audit ledger table
// but no sender. This module is the sender:
//
//   enqueueOutboundWebhook  — queue one delivery (idempotent on
//                             deliveryKey; dry-run rows are audit-only)
//   drainOutboundWebhooks   — claim due rows, POST signed JSON through an
//                             injected fetch, record the outcome in the
//                             audit ledger, schedule capped retries
//   startOutboundWebhookLoop— interval wrapper for the runtime bootstrap
//
// Fail-closed by construction: without an explicit enabled flag, target
// URL, and signing secret in config, drain sends nothing and reports why.
// Dry-run/test mode builds and signs the exact request, records a
// dry_run audit row, and never calls fetch. Tests inject fetch; no test
// path can reach a real external endpoint.
//
// This is a generic integration webhook (operator-configured endpoint),
// not outreach: it carries event JSON to a system Matthew configured,
// never messages to people, and it does not bypass the send safeguard
// for email/SMS/call channels.

import crypto from 'node:crypto';
import { and, asc, eq, inArray, isNull, lte, or } from 'drizzle-orm';
import { db, webhookDeliveries } from '@workspace/db';
import {
  nextWebhookAttempt,
  signWebhookPayload,
} from './reporting-integrations.js';

export interface OutboundWebhookConfig {
  enabled: boolean;
  targetUrl: string | null;
  secret: string | null;
  /** Why sending is disabled, when it is. Null when ready. */
  disabledReason: string | null;
}

/**
 * Config from env, fail-closed: APEX_OUTBOUND_WEBHOOK_ENABLED must be
 * explicitly true AND url + secret present. Anything else = no sends.
 */
export function outboundWebhookConfig(
  env: Record<string, string | undefined> = process.env,
): OutboundWebhookConfig {
  const enabled = ['1', 'true', 'on', 'yes'].includes(
    (env.APEX_OUTBOUND_WEBHOOK_ENABLED ?? '').trim().toLowerCase(),
  );
  const targetUrl = env.APEX_OUTBOUND_WEBHOOK_URL?.trim() || null;
  const secret = env.APEX_OUTBOUND_WEBHOOK_SECRET?.trim() || null;
  let disabledReason: string | null = null;
  if (!enabled) disabledReason = 'APEX_OUTBOUND_WEBHOOK_ENABLED is not true (fail closed)';
  else if (!targetUrl) disabledReason = 'APEX_OUTBOUND_WEBHOOK_URL is not configured (fail closed)';
  else if (!secret) disabledReason = 'APEX_OUTBOUND_WEBHOOK_SECRET is not configured (fail closed)';
  else {
    try {
      const url = new URL(targetUrl);
      if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
        disabledReason = 'APEX_OUTBOUND_WEBHOOK_URL must be https (fail closed)';
      }
    } catch {
      disabledReason = 'APEX_OUTBOUND_WEBHOOK_URL is not a valid URL (fail closed)';
    }
  }
  return { enabled, targetUrl, secret, disabledReason };
}

export interface OutboundWebhookEvent {
  eventType: string;
  payload: Record<string, unknown>;
  /** Idempotency key; defaults to a hash of eventType + payload. */
  deliveryKey?: string;
  provider?: string;
  targetUrl?: string;
}

export function deliveryKeyFor(event: OutboundWebhookEvent): string {
  if (event.deliveryKey?.trim()) return event.deliveryKey.trim();
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ t: event.eventType, p: event.payload }))
    .digest('hex')
    .slice(0, 32);
  return `wh_${hash}`;
}

export interface QueuedDelivery {
  id: string;
  deliveryKey: string;
  status: string;
  deduped: boolean;
  dryRun: boolean;
}

/** Store seam so tests run the full loop against memory, never a network. */
export interface WebhookDeliveryStore {
  insert(row: DeliveryRow): Promise<'inserted' | 'duplicate'>;
  listDue(now: Date, limit: number): Promise<DeliveryRow[]>;
  update(id: string, patch: Partial<DeliveryRow>): Promise<void>;
  all(): Promise<DeliveryRow[]>;
}

export interface DeliveryRow {
  id: string;
  deliveryKey: string | null;
  direction: string;
  provider: string;
  eventType: string;
  targetUrl: string | null;
  status: string;
  attempt: number;
  nextAttemptAt: Date | null;
  signatureValid: boolean | null;
  responseStatus: number | null;
  payload: Record<string, unknown>;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export const dbWebhookDeliveryStore: WebhookDeliveryStore = {
  async insert(row) {
    const inserted = await db
      .insert(webhookDeliveries)
      .values({
        id: row.id,
        deliveryKey: row.deliveryKey,
        direction: row.direction,
        provider: row.provider,
        eventType: row.eventType,
        targetUrl: row.targetUrl,
        status: row.status,
        attempt: row.attempt,
        nextAttemptAt: row.nextAttemptAt,
        signatureValid: row.signatureValid,
        responseStatus: row.responseStatus,
        payload: row.payload,
        lastError: row.lastError,
      })
      .onConflictDoNothing()
      .returning({ id: webhookDeliveries.id });
    return inserted.length > 0 ? 'inserted' : 'duplicate';
  },
  async listDue(now, limit) {
    const rows = await db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.direction, 'outbound'),
          inArray(webhookDeliveries.status, ['queued', 'retry_scheduled']),
          or(
            isNull(webhookDeliveries.nextAttemptAt),
            lte(webhookDeliveries.nextAttemptAt, now),
          ),
        ),
      )
      .orderBy(asc(webhookDeliveries.createdAt))
      .limit(limit);
    return rows as DeliveryRow[];
  },
  async update(id, patch) {
    await db
      .update(webhookDeliveries)
      .set({
        status: patch.status,
        attempt: patch.attempt,
        nextAttemptAt: patch.nextAttemptAt,
        responseStatus: patch.responseStatus,
        lastError: patch.lastError,
        updatedAt: new Date(),
      })
      .where(eq(webhookDeliveries.id, id));
  },
  async all() {
    return (await db.select().from(webhookDeliveries).limit(500)) as DeliveryRow[];
  },
};

export function createInMemoryWebhookStore(): WebhookDeliveryStore & { rows: DeliveryRow[] } {
  const rows: DeliveryRow[] = [];
  return {
    rows,
    async insert(row) {
      if (row.deliveryKey && rows.some((r) => r.deliveryKey === row.deliveryKey)) {
        return 'duplicate';
      }
      rows.push({ ...row });
      return 'inserted';
    },
    async listDue(now, limit) {
      return rows
        .filter(
          (r) =>
            r.direction === 'outbound' &&
            (r.status === 'queued' || r.status === 'retry_scheduled') &&
            (!r.nextAttemptAt || r.nextAttemptAt <= now),
        )
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async update(id, patch) {
      const row = rows.find((r) => r.id === id);
      if (row) Object.assign(row, patch, { updatedAt: new Date() });
    },
    async all() {
      return rows.map((r) => ({ ...r }));
    },
  };
}

/**
 * Queue one outbound delivery. Idempotent on deliveryKey. In dry-run
 * mode the row is recorded with status dry_run and is never picked up
 * by the sender loop — it is proof of what would be sent, not a send.
 */
export async function enqueueOutboundWebhook(
  event: OutboundWebhookEvent,
  opts: {
    config?: OutboundWebhookConfig;
    store?: WebhookDeliveryStore;
    dryRun?: boolean;
    now?: Date;
  } = {},
): Promise<QueuedDelivery> {
  const config = opts.config ?? outboundWebhookConfig();
  const store = opts.store ?? dbWebhookDeliveryStore;
  const dryRun = opts.dryRun === true;
  const deliveryKey = deliveryKeyFor(event);
  const now = opts.now ?? new Date();
  const row: DeliveryRow = {
    id: `whd_${crypto.createHash('sha256').update(deliveryKey).digest('hex').slice(0, 32)}`,
    deliveryKey,
    direction: 'outbound',
    provider: event.provider ?? 'generic',
    eventType: event.eventType,
    targetUrl: event.targetUrl ?? config.targetUrl,
    status: dryRun ? 'dry_run' : 'queued',
    attempt: 0,
    nextAttemptAt: dryRun ? null : now,
    signatureValid: null,
    responseStatus: null,
    payload: event.payload,
    lastError: dryRun ? 'dry-run: recorded, not sent' : null,
    createdAt: now,
    updatedAt: now,
  };
  const outcome = await store.insert(row);
  return {
    id: row.id,
    deliveryKey,
    status: row.status,
    deduped: outcome === 'duplicate',
    dryRun,
  };
}

export type WebhookFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number }>;

export interface DrainResult {
  sent: number;
  delivered: number;
  retryScheduled: number;
  failed: number;
  skipped: number;
  disabledReason: string | null;
  dryRun: boolean;
  /** Signed requests built in dry-run (headers carry the signature). */
  previews: Array<{ deliveryKey: string | null; url: string; signature: string; body: string }>;
}

/** Build the exact signed request for a delivery row. Pure. */
export function buildSignedWebhookRequest(
  row: Pick<DeliveryRow, 'eventType' | 'payload' | 'deliveryKey'>,
  targetUrl: string,
  secret: string,
): { url: string; headers: Record<string, string>; body: string } {
  const body = JSON.stringify({
    event: row.eventType,
    deliveryKey: row.deliveryKey,
    data: row.payload,
  });
  return {
    url: targetUrl,
    headers: {
      'content-type': 'application/json',
      'x-apex-event': row.eventType,
      'x-apex-delivery': row.deliveryKey ?? '',
      'x-apex-signature': signWebhookPayload(secret, body),
    },
    body,
  };
}

/**
 * One sender-loop pass: claim due deliveries, POST each signed through
 * the injected fetch, audit the outcome, schedule capped retries
 * (30s doubling, 1h cap, WEBHOOK_MAX_ATTEMPTS then failed).
 *
 * Fail-closed: disabled config sends nothing. Dry-run builds signed
 * previews and sends nothing, even with a working fetch injected.
 * A delivery whose target differs from the configured URL is skipped,
 * never redirected — config is the only destination authority.
 */
export async function drainOutboundWebhooks(opts: {
  config?: OutboundWebhookConfig;
  store?: WebhookDeliveryStore;
  fetchFn?: WebhookFetch;
  dryRun?: boolean;
  limit?: number;
  now?: Date;
} = {}): Promise<DrainResult> {
  const config = opts.config ?? outboundWebhookConfig();
  const store = opts.store ?? dbWebhookDeliveryStore;
  const dryRun = opts.dryRun === true;
  const now = opts.now ?? new Date();
  const result: DrainResult = {
    sent: 0,
    delivered: 0,
    retryScheduled: 0,
    failed: 0,
    skipped: 0,
    disabledReason: config.disabledReason,
    dryRun,
    previews: [],
  };
  if (config.disabledReason || !config.targetUrl || !config.secret) {
    return result;
  }
  const due = await store.listDue(now, Math.min(100, Math.max(1, opts.limit ?? 25)));
  for (const row of due) {
    if (row.targetUrl && row.targetUrl !== config.targetUrl) {
      result.skipped += 1;
      continue;
    }
    const request = buildSignedWebhookRequest(row, config.targetUrl, config.secret);
    if (dryRun) {
      result.previews.push({
        deliveryKey: row.deliveryKey,
        url: request.url,
        signature: request.headers['x-apex-signature'] as string,
        body: request.body,
      });
      result.skipped += 1;
      continue;
    }
    const fetchFn: WebhookFetch =
      opts.fetchFn ??
      (async (url, init) => {
        const res = await fetch(url, init);
        return { status: res.status };
      });
    const attempt = row.attempt + 1;
    result.sent += 1;
    try {
      const res = await fetchFn(request.url, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
      });
      if (res.status >= 200 && res.status < 300) {
        await store.update(row.id, {
          status: 'delivered',
          attempt,
          nextAttemptAt: null,
          responseStatus: res.status,
          lastError: null,
        });
        result.delivered += 1;
      } else {
        const next = nextWebhookAttempt(attempt, now);
        await store.update(row.id, {
          status: next.status,
          attempt,
          nextAttemptAt: next.nextAttemptAt ? new Date(next.nextAttemptAt) : null,
          responseStatus: res.status,
          lastError: `HTTP ${res.status}`,
        });
        if (next.status === 'failed') result.failed += 1;
        else result.retryScheduled += 1;
      }
    } catch (err) {
      const next = nextWebhookAttempt(attempt, now);
      await store.update(row.id, {
        status: next.status,
        attempt,
        nextAttemptAt: next.nextAttemptAt ? new Date(next.nextAttemptAt) : null,
        responseStatus: null,
        lastError: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
      if (next.status === 'failed') result.failed += 1;
      else result.retryScheduled += 1;
    }
  }
  return result;
}

/**
 * Interval sender loop for the runtime bootstrap. Starts only when
 * config is ready; otherwise returns a disabled handle and logs why —
 * no interval, no sends, fail closed. Overlapping passes are skipped.
 */
export function startOutboundWebhookLoop(opts: {
  config?: OutboundWebhookConfig;
  store?: WebhookDeliveryStore;
  fetchFn?: WebhookFetch;
  intervalMs?: number;
  log?: (msg: string) => void;
} = {}): { enabled: boolean; reason: string | null; stop(): void; runOnce(): Promise<DrainResult> } {
  const config = opts.config ?? outboundWebhookConfig();
  const log = opts.log ?? (() => undefined);
  if (config.disabledReason) {
    log(`Outbound webhook sender disabled: ${config.disabledReason}`);
    return {
      enabled: false,
      reason: config.disabledReason,
      stop: () => undefined,
      runOnce: () => drainOutboundWebhooks({ config, store: opts.store, fetchFn: opts.fetchFn }),
    };
  }
  let running = false;
  const runOnce = async (): Promise<DrainResult> => {
    if (running) {
      return {
        sent: 0, delivered: 0, retryScheduled: 0, failed: 0, skipped: 0,
        disabledReason: null, dryRun: false, previews: [],
      };
    }
    running = true;
    try {
      return await drainOutboundWebhooks({ config, store: opts.store, fetchFn: opts.fetchFn });
    } finally {
      running = false;
    }
  };
  const interval = setInterval(() => {
    runOnce().catch((err) =>
      log(`Outbound webhook drain failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }, Math.max(5_000, opts.intervalMs ?? 60_000));
  interval.unref?.();
  log('Outbound webhook sender loop started (signed, capped retries, audit ledger)');
  return { enabled: true, reason: null, stop: () => clearInterval(interval), runOnce };
}
