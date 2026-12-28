/**
 * POST /api/ingest/apex-stream-event
 *
 * One-way, HMAC-SHA256-signed ingest from APEX-Stream. Creates a goal whose
 * context carries the source event, plus an approval task. Idempotent on
 * source_event_id. No AWS SDK, no shared database.
 */
import { Router, type Request, type Response } from 'express';
import { db, goals, tasks, approvals } from '@workspace/db';
import { desc, eq, sql } from 'drizzle-orm';
import {
  apexStreamApprovalId,
  apexStreamGoalId,
  apexStreamIngestSecret,
  apexStreamTaskId,
  parseApexStreamEvent,
  verifyApexStreamSignature,
} from '@workspace/core';

const CEO_AGENT_ID = 'apex-ceo-001';

export async function lastStreamEventAt(): Promise<string | null> {
  try {
    const [row] = await db
      .select({ context: goals.context, createdAt: goals.createdAt })
      .from(goals)
      .where(sql`${goals.context}->>'source' = 'apex-stream'`)
      .orderBy(desc(goals.createdAt))
      .limit(1);
    if (!row) return null;
    const received = typeof row.context?.received_at === 'string' ? row.context.received_at : null;
    return received ?? row.createdAt.toISOString();
  } catch {
    return null;
  }
}

export function createApexStreamIngestRouter(): Router {
  const router = Router();

  router.post('/apex-stream-event', async (req: Request, res: Response) => {
    const secret = apexStreamIngestSecret();
    if (!secret) {
      return res.status(503).json({ error: 'APEX-Stream ingest secret is not configured' });
    }
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!rawBody || rawBody.length === 0) {
      return res.status(401).json({ error: 'Raw body unavailable' });
    }
    const signature = (req.headers['x-apex-stream-signature'] as string | undefined)
      ?? (req.headers['x-apex-signature'] as string | undefined);
    if (!verifyApexStreamSignature(secret, rawBody, signature)) {
      return res.status(403).json({ error: 'Invalid signature' });
    }

    const parsed = parseApexStreamEvent(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const event = parsed.event;
    const goalId = apexStreamGoalId(event.source_event_id);
    const taskId = apexStreamTaskId(event.source_event_id);
    const approvalId = apexStreamApprovalId(event.source_event_id);

    const [existing] = await db.select({ id: goals.id }).from(goals).where(eq(goals.id, goalId)).limit(1);
    if (existing) {
      return res.status(200).json({
        received: true,
        duplicate: true,
        goalId,
        source_event_id: event.source_event_id,
      });
    }

    const receivedAt = new Date();
    const context = {
      source: 'apex-stream',
      source_event_id: event.source_event_id,
      event_type: event.event_type,
      evidence_hash: event.evidence_hash,
      source_id: event.source_id ?? null,
      occurred_at: event.occurred_at ?? null,
      received_at: receivedAt.toISOString(),
      payload: event.payload ?? {},
    };
    const title = event.title?.trim()
      || (event.event_type === 'comment.flagged'
        ? `Review flagged comment ${event.source_event_id}`
        : `Review anomaly ${event.source_event_id}`);
    const description = event.summary?.trim()
      || `APEX-Stream ${event.event_type} (${event.source_event_id}), evidence ${event.evidence_hash}.`;

    try {
      await db.insert(goals).values({
        id: goalId,
        title,
        description,
        status: 'active',
        priority: 3,
        assignedAgentId: CEO_AGENT_ID,
        createdAt: receivedAt,
        context,
      }).onConflictDoNothing();

      const [stored] = await db.select({ id: goals.id }).from(goals).where(eq(goals.id, goalId)).limit(1);
      if (!stored) {
        return res.status(500).json({ error: 'Could not persist the ingest goal' });
      }

      await db.insert(tasks).values({
        id: taskId,
        goalId,
        title: `Approve review of ${event.event_type}`,
        description,
        status: 'awaiting_approval',
        priority: 3,
        assignedAgentId: CEO_AGENT_ID,
        createdByAgentId: CEO_AGENT_ID,
        createdAt: receivedAt,
        updatedAt: receivedAt,
        context,
      }).onConflictDoNothing();

      await db.insert(approvals).values({
        id: approvalId,
        taskId,
        agentId: CEO_AGENT_ID,
        toolName: 'apex_stream_ingest',
        toolArgs: context,
        reason: `APEX-Stream ${event.event_type} needs operator review before Apex acts on it.`,
        status: 'pending',
        kind: 'approval',
        createdAt: receivedAt,
      }).onConflictDoNothing();
    } catch (err) {
      const [again] = await db.select({ id: goals.id }).from(goals).where(eq(goals.id, goalId)).limit(1);
      if (again) {
        return res.status(200).json({
          received: true,
          duplicate: true,
          goalId,
          source_event_id: event.source_event_id,
        });
      }
      console.error('[apex-stream-ingest] failed:', err instanceof Error ? err.message : String(err));
      return res.status(500).json({ error: 'Ingest storage failed' });
    }

    return res.status(201).json({
      received: true,
      duplicate: false,
      goalId,
      taskId,
      approvalId,
      source_event_id: event.source_event_id,
      event_type: event.event_type,
    });
  });

  return router;
}
