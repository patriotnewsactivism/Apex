/**
 * Operator CRM. Mounted behind requireAdminAuth. Do-not-contact can be
 * cleared only as Matthew, and merges require an explicit confirmation.
 */
import { Router, type Request, type Response } from 'express';
import { operatorDashboardSessionValid } from '../operator-session.js';
import {
  CONTACT_LIFECYCLE_STAGES,
  CrmWriteError,
  ContactExistsError,
  OPERATOR_ACTOR,
  TASK_PRIORITIES,
  applyResearchedLeadImport,
  backfillCompanyLinks,
  graduateLeadToDeal,
  planAtlasImport,
  unifiedPipelineSummary,
  attachUnmatched,
  cancelTask,
  closeDeal,
  completeTask,
  contactsToCsv,
  createContact,
  createDeal,
  createTask,
  duplicateSuggestions,
  getCompanyPage,
  getContact,
  getContactActivity,
  getTimeline,
  gmailAuthUrl,
  gmailSyncEnabled,
  isContactLifecycleStage,
  liftSuppression,
  listActiveSuppressions,
  listCompanies,
  listContactSuppressions,
  listDeals,
  listDueTasks,
  listLeadImports,
  listTasks,
  listUnmatched,
  logManualCall,
  mergeContacts,
  moveDeal,
  pipelineBoard,
  planResearchedLeadImport,
  rescheduleTask,
  searchContacts,
  searchResearchedLeads,
  setContactTags,
  setDoNotContact,
  setLifecycleStage,
  syncGmailReadonly,
  undoResearchedLeadImport,
  updateContact,
  updateDeal,
} from '@workspace/core';
import { CRM_DISPLAY_TIMEZONE, formatChicago } from '@workspace/core';
import { db } from '@workspace/db';
import {
  CrmIntegrationError,
  MARKETING_CONNECTORS,
  type MarketingProvider,
  activityReport,
  contactGrowthReport,
  deleteMarketingConnection,
  findContactIdsByDestination,
  isMarketingProvider,
  listMarketingConnections,
  listMarketingSyncs,
  normalizeWebhookEvent,
  pipelineFunnelReport,
  productionReport,
  reportingOverview,
  revenueForecastReport,
  saveMarketingConnection,
  sourceAttributionReport,
  syncAudience,
  testMarketingConnection,
  winLossReport,
} from '@workspace/core';

// Scripts and agents hold the admin bearer token too, so it alone cannot clear
// do-not-contact or merge contacts as Matthew. Those need the session minted at
// the dashboard password login, the same check the send safeguard uses.
async function requireOperatorSession(req: Request, res: Response): Promise<boolean> {
  const header = req.header('x-apex-operator-session');
  if (await operatorDashboardSessionValid(typeof header === 'string' ? header : null)) return true;
  res.status(403).json({ error: 'This needs an operator dashboard session. Sign in to the dashboard again.' });
  return false;
}

function queryFlag(value: unknown): boolean | null {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return null;
}

/** Pull a bare hostname from a website/org string for site-scoped enrichment. */
function extractDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const host = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname;
    return host.replace(/^www\./, '').toLowerCase() || null;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').replace(/^www\./, '').split(/[/\s]/)[0]?.toLowerCase() || null;
  }
}

export function createCrmRouter(): Router {
  const router = Router();

  router.get('/contacts', async (req, res) => {
    try {
      const rows = await searchContacts({
        query: typeof req.query.q === 'string' ? req.query.q : null,
        tag: typeof req.query.tag === 'string' ? req.query.tag : null,
        city: typeof req.query.city === 'string' ? req.query.city : null,
        state: typeof req.query.state === 'string' ? req.query.state : null,
        verifiedOnly: req.query.verified === 'true',
        doNotContact: queryFlag(req.query.doNotContact),
        ownerBot: typeof req.query.ownerBot === 'string' ? req.query.ownerBot : null,
        lastContactedFrom: typeof req.query.lastContactedFrom === 'string' ? req.query.lastContactedFrom : null,
        lastContactedTo: typeof req.query.lastContactedTo === 'string' ? req.query.lastContactedTo : null,
        replied: queryFlag(req.query.replied),
        campaignId: typeof req.query.campaignId === 'string' ? req.query.campaignId : null,
        industry: typeof req.query.industry === 'string' ? req.query.industry : null,
        called: queryFlag(req.query.called),
        emailed: queryFlag(req.query.emailed),
        lifecycleStage: isContactLifecycleStage(req.query.lifecycleStage) ? req.query.lifecycleStage : null,
        followUpDueToday: queryFlag(req.query.followUpDueToday),
      });
      res.json({
        timezone: CRM_DISPLAY_TIMEZONE,
        contacts: rows.map((row) => ({
          ...row,
          lastContactedChicago: row.lastContactedAt ? formatChicago(row.lastContactedAt) : null,
          lastReplyChicago: row.lastReplyAt ? formatChicago(row.lastReplyAt) : null,
          nextFollowUpChicago: row.nextFollowUpAt ? formatChicago(row.nextFollowUpAt) : null,
        })),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // ─── GET /api/crm/leads — the researched-lead record type ──────────────────
  // Same facet shape as /contacts so ONE filter bar drives both lists: clients
  // only, researched leads only, or both. Everything found lands in the CRM.
  router.get('/leads', async (req, res) => {
    try {
      const rows = await searchResearchedLeads({
        query: typeof req.query.q === 'string' ? req.query.q : null,
        industry: typeof req.query.industry === 'string' ? req.query.industry : null,
        city: typeof req.query.city === 'string' ? req.query.city : null,
        pipelineState: typeof req.query.pipelineState === 'string' ? req.query.pipelineState : null,
        status: typeof req.query.status === 'string' ? req.query.status : null,
        called: queryFlag(req.query.called),
        emailed: queryFlag(req.query.emailed),
        campaignId: typeof req.query.campaignId === 'string' ? req.query.campaignId : null,
        limit: Math.min(Math.max(Number(req.query.limit) || 50, 1), 500),
      });
      res.json({ recordType: 'lead', leads: rows });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/contacts/export', async (req, res) => {
    try {
      const rows = await searchContacts({
        query: typeof req.query.q === 'string' ? req.query.q : null,
        tag: typeof req.query.tag === 'string' ? req.query.tag : null,
        city: typeof req.query.city === 'string' ? req.query.city : null,
        state: typeof req.query.state === 'string' ? req.query.state : null,
        verifiedOnly: req.query.verified === 'true',
        doNotContact: queryFlag(req.query.doNotContact),
        ownerBot: typeof req.query.ownerBot === 'string' ? req.query.ownerBot : null,
        lastContactedFrom: typeof req.query.lastContactedFrom === 'string' ? req.query.lastContactedFrom : null,
        lastContactedTo: typeof req.query.lastContactedTo === 'string' ? req.query.lastContactedTo : null,
        replied: queryFlag(req.query.replied),
        campaignId: typeof req.query.campaignId === 'string' ? req.query.campaignId : null,
        industry: typeof req.query.industry === 'string' ? req.query.industry : null,
        called: queryFlag(req.query.called),
        emailed: queryFlag(req.query.emailed),
        lifecycleStage: isContactLifecycleStage(req.query.lifecycleStage) ? req.query.lifecycleStage : null,
        followUpDueToday: queryFlag(req.query.followUpDueToday),
        limit: Math.min(Math.max(Number(req.query.limit) || 500, 1), 5000),
      });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="apex-contacts.csv"');
      res.setHeader('X-Export-Rows', String(rows.length));
      res.send('\uFEFF' + contactsToCsv(rows));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // ─── GET /api/crm/contacts/:id/export — full contact + activity CSV ───────
  // One row per timeline/activity event (agent sends, replies, calls, opt-outs,
  // merges, do-not-contact, code checks). Replays every interaction recorded
  // for this contact and its merged family, newest first, so you can pull the
  // complete agent history into a spreadsheet.
  router.get('/contacts/:id/export', async (req, res) => {
    try {
      const found = await getContact(req.params.id);
      if (!found) {
        res.status(404).json({ error: 'Contact not found' });
        return;
      }
      const { contact } = found;
      const timeline = await getTimeline(req.params.id);
      const escape = (v: string | null | undefined) => {
        if (v == null) return '';
        const s = String(v).replace(/\r?\n/g, ' \\n ');
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const headers = [
        'contact_id', 'organization', 'name', 'email', 'phone', 'city', 'state', 'tags',
        'activity_at(chicago)', 'direction', 'channel', 'actor_type', 'actor_name', 'event_kind',
        'subject', 'body', 'provider_message_id', 'send_record',
      ];
      const rows = timeline.map((t) => [
        escape(contact.id),
        escape(contact.organizationName),
        escape([contact.firstName, contact.lastName].filter(Boolean).join(' ')),
        escape(contact.email),
        escape(contact.phoneE164),
        escape(contact.city),
        escape(contact.state),
        escape((contact.tags ?? []).join('|')),
        escape(formatChicago(t.occurredAt)),
        escape(t.direction),
        escape(t.channel),
        escape(t.actorType),
        escape(t.actorName),
        escape(t.eventKind),
        escape(t.subject),
        escape(t.bodyText),
        escape(t.providerMessageId),
        escape(t.sendRecordId ?? ''),
      ].join(','));
      const csv = [
        headers.map(escape).join(','),
        `#contact,${escape(contact.id)},${escape(contact.organizationName ?? '')},${escape(contact.email ?? '')},${escape(contact.phoneE164 ?? '')}`,
        ...rows,
      ].join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="contact-${contact.id}.csv"`);
      res.send(csv);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/contacts/:id', async (req, res) => {
    const found = await getContact(req.params.id);
    if (!found) {
      res.status(404).json({ error: 'Contact not found' });
      return;
    }
    const timeline = await getTimeline(req.params.id);
    // The client card needs EVERY logged interaction, not just contact_timeline
    // rows: emails, SMS and calls are merged in from their own tables so the
    // card shows one chronological history across all channels.
    const activity = await getContactActivity(req.params.id);
    res.json({
      ...found,
      timezone: CRM_DISPLAY_TIMEZONE,
      enrich: typeof req.query.enrich === 'string' ? req.query.enrich : null,
      timeline: timeline.map((row) => ({
        ...row,
        occurredChicago: formatChicago(row.occurredAt),
      })),
      activity: activity.map((row) => ({
        ...row,
        occurredChicago: formatChicago(row.occurredAt),
      })),
    });
  });

  // ─── GET /api/crm/contacts/:id/enrich — Brave LLM Context enrichment ─────
  // Returns the extracted content for the contact's organization/website plus
  // best-effort email/phone lines. Purely read-only: it queries Brave and
  // returns a payload; it does not modify the contact. The operator (or an
  // agent) decides what to persist. Falls back to the contact's organization
  // name when no website is stored.
  router.get('/contacts/:id/enrich', async (req, res) => {
    try {
      const found = await getContact(req.params.id);
      if (!found) {
        res.status(404).json({ error: 'Contact not found' });
        return;
      }
      const c = found.contact;
      const domain = extractDomain(c.website || c.organizationName || '');
      const query = domain
        ? `site:${domain} "${c.organizationName || ''}" contact phone email`
        : (c.organizationName ? `"${c.organizationName}" contact phone email` : null);
      if (!query) {
        res.status(400).json({ error: 'This contact has no website or organization name to enrich from.' });
        return;
      }
      const { braveLlmContext, parseContactFields } = await import('@workspace/core');
      const result = await braveLlmContext({ query, count: 20 });
      res.json({
        ok: result.ok,
        query,
        sources: result.sources,
        contacts: result.ok ? parseContactFields(result.sources) : null,
        diagnostics: result.diagnostics ?? [],
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/contacts/:id/do-not-contact', async (req, res) => {
    const value = Boolean((req.body as { value?: boolean })?.value);
    const reason = typeof (req.body as { reason?: string })?.reason === 'string'
      ? (req.body as { reason: string }).reason
      : null;
    // Setting do-not-contact only ever blocks sends, so it stays open; clearing it does not.
    if (!value && !(await requireOperatorSession(req, res))) return;
    try {
      await setDoNotContact({ contactId: req.params.id, value, actor: OPERATOR_ACTOR, reason });
      res.json({ ok: true, actor: OPERATOR_ACTOR, value });
    } catch (error) {
      res.status(403).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/unmatched', async (_req, res) => {
    res.json(await listUnmatched());
  });

  router.post('/unmatched/:id/attach', async (req, res) => {
    const contactId = (req.body as { contactId?: string })?.contactId;
    if (!contactId) {
      res.status(400).json({ error: 'contactId is required' });
      return;
    }
    try {
      const timelineId = await attachUnmatched({ unmatchedId: req.params.id, contactId, actor: OPERATOR_ACTOR });
      res.json({ ok: true, timelineId });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/duplicates', async (_req, res) => {
    res.json(await duplicateSuggestions());
  });

  router.post('/merge', async (req, res) => {
    const body = (req.body ?? {}) as { winnerId?: string; loserId?: string; explicit?: boolean };
    if (!body.winnerId || !body.loserId) {
      res.status(400).json({ error: 'winnerId and loserId are required' });
      return;
    }
    if (!(await requireOperatorSession(req, res))) return;
    try {
      await mergeContacts({
        winnerId: body.winnerId,
        loserId: body.loserId,
        explicit: body.explicit === true,
        actor: OPERATOR_ACTOR,
      });
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // ─── Phase 1: the parts you work in every day ───────────────────────────────
  //
  // Creating and editing a contact, moving its client status, logging a call you
  // made yourself, follow-up tasks, copying researched leads into the contact
  // book, and lifting a single recorded opt-out. The privileged actions (client
  // status, opt-out lift, the lead copy) additionally require the operator
  // dashboard session, because scripts and agents hold the admin bearer token.

  function writeFailure(res: Response, error: unknown, fallbackStatus = 400): void {
    if (error instanceof ContactExistsError) {
      res.status(409).json({ error: error.message, existingContactId: error.contactId });
      return;
    }
    if (error instanceof CrmWriteError) {
      res.status(fallbackStatus).json({ error: error.message });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const unique = /duplicate key|unique/i.test(message);
    res.status(unique ? 409 : 500).json({ error: message });
  }

  router.get('/contacts/statuses', (_req, res) => {
    res.json({ stages: CONTACT_LIFECYCLE_STAGES, priorities: TASK_PRIORITIES });
  });

  router.post('/contacts', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await createContact({ ...body, actor: OPERATOR_ACTOR });
      res.status(201).json({ ok: true, contactId: result.contactId });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.patch('/contacts/:id', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await updateContact({ contactId: req.params.id, actor: OPERATOR_ACTOR, patch: body });
      res.json({ ok: true, changed: result.changed });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.post('/contacts/:id/tags', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await setContactTags({
        contactId: req.params.id,
        actor: OPERATOR_ACTOR,
        add: body.add,
        remove: body.remove,
        replace: body.replace,
      });
      res.json({ ok: true, tags: result.tags });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.post('/contacts/:id/lifecycle', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const stage = body.stage;
    if (!isContactLifecycleStage(stage)) {
      res.status(400).json({ error: `stage must be one of ${CONTACT_LIFECYCLE_STAGES.join(', ')}` });
      return;
    }
    if (!(await requireOperatorSession(req, res))) return;
    try {
      const result = await setLifecycleStage({
        contactId: req.params.id,
        stage,
        actor: OPERATOR_ACTOR,
        reason: typeof body.reason === 'string' ? body.reason : null,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.post('/contacts/:id/calls', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await logManualCall({ ...body, contactId: req.params.id, actor: OPERATOR_ACTOR });
      res.status(201).json({ ok: true, timelineId: result.timelineId });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  // ─── Follow-up tasks ────────────────────────────────────────────────────────

  router.get('/tasks/due', async (_req, res) => {
    try {
      const result = await listDueTasks({});
      res.json({
        date: result.date,
        timezone: CRM_DISPLAY_TIMEZONE,
        tasks: result.tasks.map((task) => ({
          ...task,
          dueChicago: task.dueAt ? formatChicago(task.dueAt) : null,
        })),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/tasks', async (req, res) => {
    try {
      const tasks = await listTasks({
        status: typeof req.query.status === 'string' ? req.query.status : 'open',
        contactId: typeof req.query.contactId === 'string' ? req.query.contactId : null,
        limit: Math.min(Math.max(Number(req.query.limit) || 100, 1), 500),
      });
      res.json({
        timezone: CRM_DISPLAY_TIMEZONE,
        tasks: tasks.map((task) => ({ ...task, dueChicago: task.dueAt ? formatChicago(task.dueAt) : null })),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/tasks', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await createTask({ ...body, actor: OPERATOR_ACTOR });
      res.status(201).json({ ok: true, taskId: result.taskId });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.post('/tasks/:id/complete', async (req, res) => {
    try {
      await completeTask({
        taskId: req.params.id,
        actor: OPERATOR_ACTOR,
        notes: (req.body as { notes?: unknown })?.notes,
      });
      res.json({ ok: true });
    } catch (error) {
      writeFailure(res, error, 404);
    }
  });

  router.post('/tasks/:id/cancel', async (req, res) => {
    try {
      await cancelTask({ taskId: req.params.id, actor: OPERATOR_ACTOR, reason: (req.body as { reason?: unknown })?.reason });
      res.json({ ok: true });
    } catch (error) {
      writeFailure(res, error, 404);
    }
  });

  router.post('/tasks/:id/reschedule', async (req, res) => {
    try {
      const result = await rescheduleTask({
        taskId: req.params.id,
        actor: OPERATOR_ACTOR,
        dueAt: (req.body as { dueAt?: unknown })?.dueAt,
      });
      res.json({ ok: true, dueAt: result.dueAt });
    } catch (error) {
      writeFailure(res, error, 404);
    }
  });

  // ─── Researched leads → the contact book ────────────────────────────────────

  function leadImportFilter(body: Record<string, unknown>) {
    return {
      limit: Math.min(Math.max(Number(body.limit) || 200, 1), 500),
      status: typeof body.status === 'string' ? body.status : null,
      pipelineState: typeof body.pipelineState === 'string' ? body.pipelineState : null,
      industry: typeof body.industry === 'string' ? body.industry : null,
      city: typeof body.city === 'string' ? body.city : null,
      campaignId: typeof body.campaignId === 'string' ? body.campaignId : null,
      reachableOnly: body.reachableOnly !== false,
    };
  }

  /** The dry run. Nothing is written; this is what the review screen shows. */
  router.post('/leads/import/preview', async (req, res) => {
    try {
      const plan = await planResearchedLeadImport(leadImportFilter((req.body ?? {}) as Record<string, unknown>));
      res.json({
        dryRun: true,
        considered: plan.considered,
        wouldCreate: plan.wouldCreate,
        alreadyInBook: plan.alreadyInBook,
        skipped: plan.skipped,
        rows: plan.rows.slice(0, 100),
        truncated: plan.rows.length > 100,
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/leads/import', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.confirm !== true) {
      res.status(400).json({ error: 'Copying researched leads into the contact book needs confirm: true after a preview.' });
      return;
    }
    if (!(await requireOperatorSession(req, res))) return;
    try {
      const result = await applyResearchedLeadImport({
        actor: OPERATOR_ACTOR,
        filter: leadImportFilter(body),
        confirm: true,
        notes: body.notes,
      });
      res.json({ ok: true, batchId: result.batchId, created: result.created, matched: result.matched, skipped: result.skipped });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.get('/leads/imports', async (_req, res) => {
    try {
      res.json({ imports: await listLeadImports({ limit: 10 }) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/leads/import/:batchId/undo', async (req, res) => {
    if (!(await requireOperatorSession(req, res))) return;
    try {
      const result = await undoResearchedLeadImport({ batchId: req.params.batchId, actor: OPERATOR_ACTOR });
      res.json({ ok: true, ...result });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  // ─── Opt-outs you can lift ──────────────────────────────────────────────────

  router.get('/contacts/:id/suppressions', async (req, res) => {
    try {
      const rows = await listContactSuppressions({ contactId: req.params.id });
      res.json({ suppressions: rows });
    } catch (error) {
      writeFailure(res, error, 404);
    }
  });

  router.get('/suppressions', async (_req, res) => {
    try {
      const rows = await listActiveSuppressions({ limit: 200 });
      res.json({ suppressions: rows, timezone: CRM_DISPLAY_TIMEZONE });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/suppressions/:id/lift', async (req, res) => {
    if (!(await requireOperatorSession(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = await liftSuppression({
        suppressionId: req.params.id,
        actor: OPERATOR_ACTOR,
        reason: body.reason,
        alsoClearDoNotContact: body.alsoClearDoNotContact === true,
      });
      res.json(result);
    } catch (error) {
      writeFailure(res, error);
    }
  });

  // ─── Phase 2: the pipeline, and the company behind it ─────────────────────
  //
  // A deal carries a value, an expected close date, a next step and a won/lost
  // outcome. Opening and editing one stays on the admin token; marking a deal
  // won turns its contact into a client, so that needs the operator session,
  // the same as any other client-status change.

  router.get('/pipeline', async (_req, res) => {
    try {
      const board = await pipelineBoard();
      res.json({
        timezone: CRM_DISPLAY_TIMEZONE,
        stages: board.stages.map((stage) => ({
          ...stage,
          deals: stage.deals.map((deal) => ({ ...deal, expectedCloseChicago: deal.expectedCloseAt ? formatChicago(deal.expectedCloseAt) : null })),
        })),
        unassigned: {
          ...board.unassigned,
          deals: board.unassigned.deals.map((deal) => ({ ...deal, expectedCloseChicago: deal.expectedCloseAt ? formatChicago(deal.expectedCloseAt) : null })),
        },
        open: board.open,
        closed: board.closed,
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/deals', async (req, res) => {
    try {
      const deals = await listDeals({
        contactId: typeof req.query.contactId === 'string' ? req.query.contactId : null,
        companyId: typeof req.query.companyId === 'string' ? req.query.companyId : null,
        limit: Math.min(Math.max(Number(req.query.limit) || 200, 1), 500),
      });
      res.json({
        timezone: CRM_DISPLAY_TIMEZONE,
        deals: deals.map((deal) => ({ ...deal, expectedCloseChicago: deal.expectedCloseAt ? formatChicago(deal.expectedCloseAt) : null })),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/deals', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await createDeal({ ...body, actor: OPERATOR_ACTOR });
      res.status(201).json({ ok: true, dealId: result.dealId });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.patch('/deals/:id', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await updateDeal({ dealId: req.params.id, actor: OPERATOR_ACTOR, patch: body });
      res.json({ ok: true, changed: result.changed });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.post('/deals/:id/move', async (req, res) => {
    try {
      const result = await moveDeal({
        dealId: req.params.id,
        actor: OPERATOR_ACTOR,
        stageId: (req.body as { stageId?: unknown })?.stageId,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.post('/deals/:id/close', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.outcome === 'won' && !(await requireOperatorSession(req, res))) return;
    try {
      const result = await closeDeal({
        dealId: req.params.id,
        actor: OPERATOR_ACTOR,
        outcome: body.outcome,
        amount: body.amount,
        reason: body.reason,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.get('/companies', async (req, res) => {
    try {
      const result = await listCompanies({
        query: typeof req.query.q === 'string' ? req.query.q : null,
        industry: typeof req.query.industry === 'string' ? req.query.industry : null,
        limit: Math.min(Math.max(Number(req.query.limit) || 200, 1), 500),
        offset: Math.max(Number(req.query.offset) || 0, 0),
        sort: typeof req.query.sort === 'string' ? req.query.sort : null,
      });
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, ...result });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // ─── Overhaul Phase 2: one pipeline, lead graduation, Atlas seam ──────────
  //
  // The unified funnel spans lead stages and deal stages in one vocabulary.
  // Graduation is the one click that turns a qualified lead into contact +
  // company + deal. Atlas import is dry-run only until Matthew decides
  // merge/embed/retire for crm.apexwork.org; it writes nothing.

  router.get('/pipeline/unified', async (_req, res) => {
    try {
      const summary = await unifiedPipelineSummary();
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, ...summary });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/leads/:id/graduate', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await graduateLeadToDeal({
        leadId: req.params.id,
        actor: OPERATOR_ACTOR,
        force: body.force === true,
      });
      res.status(result.created.deal ? 201 : 200).json({ ok: true, ...result });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.post('/companies/backfill-links', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await backfillCompanyLinks({
        dryRun: body.dryRun !== false,
        actor: OPERATOR_ACTOR,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.post('/atlas/import/preview', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rows = Array.isArray(body.rows)
        ? (body.rows as Array<Record<string, unknown>>).slice(0, 5000)
        : [];
      res.json({ ok: true, ...planAtlasImport(rows) });
    } catch (error) {
      writeFailure(res, error);
    }
  });

  router.get('/companies/:id', async (req, res) => {
    try {
      const page = await getCompanyPage({ companyId: req.params.id });
      res.json({
        timezone: CRM_DISPLAY_TIMEZONE,
        company: page.company,
        contacts: page.contacts,
        deals: page.deals.map((deal) => ({ ...deal, expectedCloseChicago: deal.expectedCloseAt ? formatChicago(deal.expectedCloseAt) : null })),
        totals: page.totals,
        openTasks: page.openTasks,
        lastActivityAt: page.lastActivityAt,
        lastActivityChicago: page.lastActivityAt ? formatChicago(page.lastActivityAt) : null,
        timeline: page.timeline.map((event) => ({
          ...event,
          occurredChicago: formatChicago(event.occurredAt),
        })),
      });
    } catch (error) {
      writeFailure(res, error, 404);
    }
  });

  router.get('/gmail/status', (_req, res) => {
    res.json({
      enabled: gmailSyncEnabled(),
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
      sends: false,
    });
  });

  router.post('/gmail/sync', async (_req, res) => {
    const result = await syncGmailReadonly();
    res.json(result);
  });

  router.get('/gmail/oauth-url', (req, res) => {
    const url = gmailAuthUrl(typeof req.query.state === 'string' ? req.query.state : 'crm');
    if (!url) {
      res.status(409).json({ error: 'Gmail sync is disabled. Set APEX_CRM_GMAIL_SYNC=true plus Google OAuth variables.' });
      return;
    }
    res.json({ url });
  });

  // ─── Phase 3: reporting ───────────────────────────────────────────────────
  //
  // The analytics half of the CRM. Everything here is derived from tables that
  // already exist and nothing is written, so the whole block is read-only and
  // safe for an agent to call. Every endpoint accepts an optional `from`/`to`
  // window (ISO strings, or bare YYYY-MM-DD Chicago days, end-exclusive);
  // with neither, the report covers all time.

  function reportingRange(req: Request): { from: string | null; to: string | null } {
    return {
      from: typeof req.query.from === 'string' ? req.query.from : null,
      to: typeof req.query.to === 'string' ? req.query.to : null,
    };
  }

  /** One round trip for the whole reporting page. Each section is independent. */
  router.get('/reporting/overview', async (req, res) => {
    try {
      const overview = await reportingOverview(reportingRange(req));
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, ...overview });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/reporting/funnel', async (req, res) => {
    try {
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, ...(await pipelineFunnelReport(reportingRange(req))) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/reporting/win-loss', async (req, res) => {
    try {
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, ...(await winLossReport(reportingRange(req))) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/reporting/forecast', async (req, res) => {
    try {
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, ...(await revenueForecastReport(reportingRange(req))) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/reporting/sources', async (req, res) => {
    try {
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, sources: await sourceAttributionReport(reportingRange(req)) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/reporting/activity', async (req, res) => {
    try {
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, ...(await activityReport(reportingRange(req))) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  /**
   * Production by Chicago day/week (Monday)/month over call_outcomes.
   * Query: granularity=day|week|month, groupBy=none|agent|contact|industry|
   * category, callKind=sales|fundraising|all, excludeInternal=true|false,
   * plus the shared from/to window (Chicago, end-exclusive).
   */
  router.get('/reporting/production', async (req, res) => {
    try {
      const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
      res.json(
        await productionReport({
          ...reportingRange(req),
          granularity: text(req.query.granularity),
          groupBy: text(req.query.groupBy),
          callKind: text(req.query.callKind),
          excludeInternal: text(req.query.excludeInternal),
        }),
      );
    } catch (error) {
      const status = error instanceof RangeError ? 400 : 500;
      res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // CSV export of the exact production view above (same filters), so the
  // Reporting page can hand Matthew a spreadsheet instead of a screenshot.
  router.get('/reporting/production/export', async (req, res) => {
    try {
      const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
      const report = await productionReport({
        ...reportingRange(req),
        granularity: text(req.query.granularity),
        groupBy: text(req.query.groupBy),
        callKind: text(req.query.callKind),
        excludeInternal: text(req.query.excludeInternal),
      });
      const esc = (v: string | number | null | undefined) => {
        if (v == null) return '';
        const str = String(v);
        return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };
      const disp = (d: Record<string, number>) =>
        Object.entries(d).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join('; ');
      const lines = [
        ['period', 'group', 'phone', 'calls', 'contacts_reached', 'connected', 'demos_booked', 'callbacks', 'dispositions'].join(','),
        ...report.rows.map((r) =>
          [esc(r.period), esc(r.groupLabel), esc(r.phone), r.calls, r.contactsReached, r.connected, r.demos, r.callbacks, esc(disp(r.dispositions))].join(','),
        ),
        ['TOTAL', 'All calls', '', report.totals.calls, report.totals.contactsReached, report.totals.connected, report.totals.demos, report.totals.callbacks, esc(disp(report.totals.dispositions))].join(','),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="apex-production-${report.granularity}-by-${report.groupBy}.csv"`);
      // BOM so Excel opens UTF-8 names correctly instead of mojibake.
      res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
    } catch (error) {
      const status = error instanceof RangeError ? 400 : 500;
      res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/reporting/contacts', async (req, res) => {
    try {
      res.json({ timezone: CRM_DISPLAY_TIMEZONE, ...(await contactGrowthReport(reportingRange(req))) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // ─── Phase 3: marketing integrations ──────────────────────────────────────
  //
  // A connector carries a CRM audience out to the marketing tool a client
  // actually uses. Reading the registry and a connection's *masked* fields is
  // open; storing a credential, deleting one, pushing an audience and applying
  // a provider webhook all need the operator dashboard session, because scripts
  // and agents hold the admin bearer token.

  function integrationFailure(res: Response, error: unknown): void {
    if (error instanceof CrmIntegrationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    writeFailure(res, error);
  }

  function requireMarketingProvider(req: Request, res: Response): MarketingProvider | null {
    const provider = req.params.provider;
    if (!isMarketingProvider(provider)) {
      res.status(400).json({ error: `Unknown marketing provider "${provider}".` });
      return null;
    }
    return provider;
  }

  router.get('/integrations', async (_req, res) => {
    try {
      const [connections, syncs] = await Promise.all([
        listMarketingConnections(),
        listMarketingSyncs(undefined, 20),
      ]);
      res.json({ connectors: MARKETING_CONNECTORS, connections, syncs });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get('/integrations/syncs', async (req, res) => {
    try {
      const provider = typeof req.query.provider === 'string' && isMarketingProvider(req.query.provider)
        ? req.query.provider
        : undefined;
      const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
      res.json({ syncs: await listMarketingSyncs(provider, limit) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/integrations/:provider', async (req, res) => {
    const provider = requireMarketingProvider(req, res);
    if (!provider) return;
    if (!(await requireOperatorSession(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = await saveMarketingConnection({
        provider,
        name: typeof body.name === 'string' ? body.name : undefined,
        credentials: (body.credentials ?? {}) as Record<string, unknown>,
        audience: typeof body.audience === 'string' ? body.audience : null,
        externalAccountId: typeof body.externalAccountId === 'string' ? body.externalAccountId : null,
      });
      res.status(201).json({ ok: true, ...result });
    } catch (error) {
      integrationFailure(res, error);
    }
  });

  router.delete('/integrations/:provider', async (req, res) => {
    const provider = requireMarketingProvider(req, res);
    if (!provider) return;
    if (!(await requireOperatorSession(req, res))) return;
    try {
      res.json({ ok: true, ...(await deleteMarketingConnection(provider)) });
    } catch (error) {
      integrationFailure(res, error);
    }
  });

  router.post('/integrations/:provider/test', async (req, res) => {
    const provider = requireMarketingProvider(req, res);
    if (!provider) return;
    try {
      res.json(await testMarketingConnection(provider));
    } catch (error) {
      integrationFailure(res, error);
    }
  });

  router.post('/integrations/:provider/sync', async (req, res) => {
    const provider = requireMarketingProvider(req, res);
    if (!provider) return;
    if (!(await requireOperatorSession(req, res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const limit = Math.min(Math.max(Number(body.limit) || 500, 1), 2000);
      // Never push an opted-out contact to a marketing tool: `doNotContact: false`
      // keeps the send safeguard's promise intact on the outbound side too.
      const rows = await searchContacts({
        tag: typeof body.tag === 'string' ? body.tag : null,
        lifecycleStage: isContactLifecycleStage(body.lifecycleStage) ? body.lifecycleStage : null,
        doNotContact: false,
        limit,
      });
      const result = await syncAudience({
        provider,
        actor: OPERATOR_ACTOR,
        limit,
        contacts: rows.map((row) => ({
          email: row.email,
          firstName: row.firstName,
          lastName: row.lastName,
          organizationName: row.organizationName,
          phoneE164: row.phoneE164,
          tags: row.tags,
        })),
      });
      res.json({ ok: true, considered: rows.length, ...result });
    } catch (error) {
      integrationFailure(res, error);
    }
  });

  // A provider unsubscribe/bounce lands as a CRM opt-out. Normalisation is pure;
  // the write only happens for the two actionable kinds and only with an email.
  router.post('/integrations/:provider/webhook', async (req, res) => {
    const provider = requireMarketingProvider(req, res);
    if (!provider) return;
    if (!(await requireOperatorSession(req, res))) return;
    const event = normalizeWebhookEvent(provider, req.body);
    if (!event) {
      res.status(400).json({ error: 'Unrecognised webhook payload.' });
      return;
    }
    try {
      let appliedContactIds: string[] = [];
      if ((event.kind === 'unsubscribe' || event.kind === 'bounce') && event.email) {
        appliedContactIds = await findContactIdsByDestination(db, event.email);
        for (const contactId of appliedContactIds) {
          await setDoNotContact({
            contactId,
            value: true,
            actor: OPERATOR_ACTOR,
            reason: `${provider} ${event.kind}`,
          });
        }
      }
      res.json({ ok: true, event, appliedContactIds });
    } catch (error) {
      integrationFailure(res, error);
    }
  });

  return router;
}
