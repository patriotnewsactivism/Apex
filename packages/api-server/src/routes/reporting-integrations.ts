import crypto from 'crypto';
import { Router } from 'express';
import { desc } from 'drizzle-orm';
import {
  automationRuns,
  db,
  newsroomSequences,
  providerConnections,
  sequences,
  sequenceSteps,
  webhookDeliveries,
} from '@workspace/db';
import {
  MARKETING_PROVIDERS,
  applyEngagementEvent,
  buildIntegrationRegistry,
  crossModuleOverview,
  drainOutboundWebhooks,
  dryRunAutomation,
  enqueueOutboundWebhook,
  explainAutomation,
  listMarketingConnections,
  normalizeEngagementEvent,
  outboundWebhookConfig,
  overviewCsvRows,
  reportRowsToCsv,
  verifyWebhookSignature,
  type AutomationDefinition,
} from '@workspace/core';

// ─── Reporting + integrations routes (overhaul Phase 6) ─────────────────────
//
// Cross-module overview + CSV export, integration registry (connected vs
// stub, honestly), explainable automations with dry-run, and generic
// signed webhook ingestion feeding engagement write-back. Mounted behind
// admin auth; the generic webhook additionally requires a valid HMAC
// signature and fails closed when no secret is configured.

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function loadAutomations(): Promise<AutomationDefinition[]> {
  const [newsroomSeqs, crmSeqs, steps, runs] = await Promise.all([
    db.select().from(newsroomSequences).limit(200),
    db.select().from(sequences).limit(200),
    db.select().from(sequenceSteps).limit(2000),
    db.select().from(automationRuns).orderBy(desc(automationRuns.createdAt)).limit(200),
  ]);
  const lastRun = (id: string) => runs.find((r) => r.automationId === id);
  const fromNewsroom: AutomationDefinition[] = newsroomSeqs.map((s) => ({
    id: `newsroom:${s.id}`,
    name: s.name,
    trigger: 'story published + segment enrollment',
    conditions: [
      { field: 'consent', op: 'eq', value: 'granted' },
      { field: 'suppressed', op: 'eq', value: false },
      { field: 'replied', op: 'eq', value: false },
    ],
    actions: (s.steps ?? []).map(
      (step) => `stage ${step.channel} at day ${step.delayDays} (Pending Sends approval)`,
    ),
    status: s.status === 'active' ? 'active' : 'paused',
    lastRunAt: lastRun(`newsroom:${s.id}`)?.createdAt.toISOString() ?? null,
    lastRunOutcome: lastRun(`newsroom:${s.id}`)?.outcome ?? null,
  }));
  const fromCrm: AutomationDefinition[] = crmSeqs.map((s) => ({
    id: `crm:${s.id}`,
    name: s.name,
    trigger: 'campaign enrollment',
    conditions: [
      { field: 'consent', op: 'eq', value: 'granted' },
      { field: 'suppressed', op: 'eq', value: false },
    ],
    actions: steps
      .filter((step) => step.sequenceId === s.id)
      .sort((a, b) => a.position - b.position)
      .map((step) => `${step.channel} step after ${step.delaySeconds}s`),
    status: s.status === 'active' ? 'active' : 'paused',
    lastRunAt: lastRun(`crm:${s.id}`)?.createdAt.toISOString() ?? null,
    lastRunOutcome: lastRun(`crm:${s.id}`)?.outcome ?? null,
  }));
  return [...fromNewsroom, ...fromCrm];
}

export function createReportingIntegrationsRouter() {
  const router = Router();

  router.get('/overview', async (req, res) => {
    try {
      const overview = await crossModuleOverview({
        from: typeof req.query.from === 'string' ? req.query.from : null,
        to: typeof req.query.to === 'string' ? req.query.to : null,
      });
      res.json(overview);
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.get('/export.csv', async (req, res) => {
    try {
      const overview = await crossModuleOverview({
        from: typeof req.query.from === 'string' ? req.query.from : null,
        to: typeof req.query.to === 'string' ? req.query.to : null,
      });
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="apex-reporting.csv"');
      res.send(reportRowsToCsv(overviewCsvRows(overview)));
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.get('/registry', async (_req, res) => {
    try {
      const [marketing, providerRows] = await Promise.all([
        listMarketingConnections().catch(() => []),
        db.select().from(providerConnections).limit(200).catch(() => []),
      ]);
      const env = (name: string) => Boolean(process.env[name]);
      const registry = buildIntegrationRegistry({
        envConfigured: {
          telnyx: env('TELNYX_API_KEY'),
          cartesia: env('CARTESIA_API_KEY'),
          resend: env('RESEND_API_KEY'),
          stripe: env('STRIPE_SECRET_KEY'),
          google_calendar: env('APEX_GOOGLE_OAUTH_CLIENT_ID'),
          social: false,
        },
        connections: [
          ...marketing.map((m) => ({
            provider: m.provider,
            status: m.status ?? 'configured',
            updatedAt: m.updatedAt ? new Date(m.updatedAt) : new Date(0),
            lastError: null,
          })),
          ...providerRows.map((p) => ({
            provider: p.provider,
            status: p.status,
            updatedAt: p.updatedAt,
            lastError: null,
          })),
        ],
        marketingProviders: [...MARKETING_PROVIDERS],
      });
      res.json({ integrations: registry });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.get('/automations', async (_req, res) => {
    try {
      res.json({ automations: await loadAutomations() });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.post('/automations/:id/explain', async (req, res) => {
    try {
      const automations = await loadAutomations();
      const automation = automations.find((a) => a.id === req.params.id);
      if (!automation) return res.status(404).json({ error: 'automation not found' });
      const record = (req.body?.record ?? {}) as Record<string, unknown>;
      return res.json({ automation, explanation: explainAutomation(automation, record) });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.post('/automations/:id/dry-run', async (req, res) => {
    try {
      const automations = await loadAutomations();
      const automation = automations.find((a) => a.id === req.params.id);
      if (!automation) return res.status(404).json({ error: 'automation not found' });
      const records = Array.isArray(req.body?.records) ? req.body.records : [];
      const result = dryRunAutomation(automation, records);
      await db.insert(automationRuns).values({
        id: crypto.randomUUID(),
        automationId: automation.id,
        automationName: automation.name,
        trigger: automation.trigger,
        mode: 'dry_run',
        matched: result.matched,
        total: result.total,
        outcome: `${result.matched}/${result.total} matched (dry-run, nothing sent)`,
        detail: { explanations: result.explanations.slice(0, 50) },
      });
      return res.json({ automation, ...result, note: 'dry-run only; nothing sent or staged' });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.get('/webhook-deliveries', async (_req, res) => {
    try {
      const rows = await db.select().from(webhookDeliveries)
        .orderBy(desc(webhookDeliveries.createdAt)).limit(100);
      res.json({ deliveries: rows });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // Outbound generic webhook: queue / test / drain. Fail-closed without
  // APEX_OUTBOUND_WEBHOOK_ENABLED + URL + secret. Test mode is dry-run:
  // it records what would be sent and sends nothing. Drain sends only
  // when the caller explicitly passes { dryRun: false } AND config is
  // ready; the background loop (runtime bootstrap) is the normal sender.
  router.get('/webhooks/outbound/status', async (_req, res) => {
    const config = outboundWebhookConfig();
    res.json({
      enabled: config.enabled,
      configured: Boolean(config.targetUrl && config.secret),
      targetConfigured: Boolean(config.targetUrl),
      secretConfigured: Boolean(config.secret),
      disabledReason: config.disabledReason,
    });
  });

  router.post('/webhooks/outbound/enqueue', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const eventType = typeof body.eventType === 'string' ? body.eventType.trim() : '';
      if (!eventType) return res.status(400).json({ error: 'eventType required' });
      const payload = (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload))
        ? body.payload as Record<string, unknown> : {};
      const dryRun = body.dryRun !== false; // default dry-run; explicit false queues for real
      const queued = await enqueueOutboundWebhook(
        {
          eventType,
          payload,
          deliveryKey: typeof body.deliveryKey === 'string' ? body.deliveryKey : undefined,
        },
        { dryRun },
      );
      return res.status(queued.deduped ? 200 : 201).json({
        ...queued,
        confirmed: dryRun
          ? 'Dry-run recorded in the delivery audit ledger; nothing sent.'
          : queued.deduped
            ? 'Already queued for this delivery key; not queued twice.'
            : 'Queued for signed delivery; sender loop will deliver with capped retries.',
      });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.post('/webhooks/outbound/drain', async (req, res) => {
    try {
      const dryRun = req.body?.dryRun !== false; // explicit false required to send
      const result = await drainOutboundWebhooks({ dryRun });
      return res.json({
        ...result,
        note: dryRun
          ? 'dry-run: signed previews built, nothing sent'
          : result.disabledReason
            ? `not sent: ${result.disabledReason}`
            : 'drain pass complete; outcomes in the delivery audit ledger',
      });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  // Generic signed inbound webhook → engagement write-back. Fails closed
  // without APEX_GENERIC_WEBHOOK_SECRET; signature is HMAC-SHA256 hex over
  // the raw body in x-apex-signature (sha256=<hex>).
  router.post('/webhooks/generic', async (req, res) => {
    const secret = process.env.APEX_GENERIC_WEBHOOK_SECRET;
    if (!secret) {
      return res.status(503).json({ error: 'generic webhook not configured' });
    }
    const raw = (req as { rawBody?: Buffer }).rawBody;
    const rawBody = raw ? raw.toString('utf8') : JSON.stringify(req.body ?? {});
    const signature = req.header('x-apex-signature');
    const valid = verifyWebhookSignature(secret, rawBody, signature);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const provider = typeof body.provider === 'string' ? body.provider : 'generic';
    await db.insert(webhookDeliveries).values({
      id: crypto.randomUUID(),
      direction: 'inbound',
      provider,
      eventType: typeof body.type === 'string' ? body.type : 'unknown',
      status: valid ? 'received' : 'rejected_signature',
      signatureValid: valid,
      payload: body,
    }).catch(() => undefined);
    if (!valid) return res.status(403).json({ error: 'invalid signature' });
    try {
      const event = normalizeEngagementEvent(provider, body);
      if (!event) return res.status(400).json({ error: 'unrecognized event shape' });
      const result = await applyEngagementEvent(event, body);
      return res.json({ ok: true, kind: event.kind, ...result });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  return router;
}
