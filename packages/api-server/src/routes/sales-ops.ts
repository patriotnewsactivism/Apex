// ─── Sales Operations & Monitoring ──────────────────────────────────────────
//
// A dedicated operator surface for running and watching sales work:
//
//   GET  /overview  — the live cost + outreach + pipeline picture in one call:
//                     LLM dollar spend (spend-ledger), outbound-call and email
//                     tallies (from the same durable records the webhooks write),
//                     lead-pipeline funnel, and the current autonomy level.
//   POST /call      — place ONE outbound AI call immediately. This is an
//                     operator-initiated action from an authenticated console,
//                     so it approves the hard-gated make_outbound_call tool on
//                     the operator's behalf (requestApproval => true) rather than
//                     parking it in the agent approval queue. Approval does
//                     NOT bypass the unified consent/DNC evaluator.
//   POST /automate  — designate a target (one lead, a list/campaign, or the whole
//                     qualified pipeline) for full automation: set the workforce
//                     autonomy level and hand the Sales org a goal to work it
//                     end-to-end. The autonomous loops carry it from there.
//   GET  /sms/threads       — one row per SMS conversation (most recent first).
//   GET  /sms/threads/:number — the full two-way thread with one contact.
//   POST /sms/send          — send ONE outbound SMS immediately, operator-
//                     initiated from this console, same trust model as POST
//                     /call. Inbound replies land via telnyx-assistant.ts's
//                     /sms-inbound webhook into the same sms_messages table.
//
// Everything read here is a live query against durable state or the in-process
// spend ledger — never fabricated. Mounted behind requireAdminAuth like every
// other /api route.

import { Router } from 'express';
import crypto from 'crypto';
import {
  db,
  researchedLeads,
  leadCampaigns,
  emailCampaigns,
  emailSends,
  logs,
  integrationSettings,
  smsMessages,
  callOutcomes,
} from '@workspace/db';
import { and, asc, desc, eq, gte, sql } from 'drizzle-orm';
import { CARTESIA_SALES_AGENT_NAME, CRM_DISPLAY_TIMEZONE, SendBlockedError, assertOutboundAllowed, assertContactSendable, commitCallOutcome, commitSmsMessage, getSpendLedgerSnapshot, startCartesiaSalesCall, zonedTimeToUtc } from '@workspace/core';
import type { ApexCEO } from '@workspace/agents';

const SALES_AGENT_ID = 'apex-sales-001';

// Same presets the Settings → System control uses, kept identical so the
// autonomy level shown here and there always means the same throughput.
const AUTONOMY_PRESETS: Record<string, { cron: string; label: string }> = {
  conservative: { cron: '*/30 * * * *', label: 'Conservative — goal review every 30 min' },
  balanced: { cron: '*/15 * * * *', label: 'Balanced — goal review every 15 min (default)' },
  aggressive: { cron: '*/10 * * * *', label: 'Aggressive — goal review every 10 min, max throughput' },
};

/** Drizzle's postgres-js dialect wraps every driver error in a generic
 *  "Failed query: <sql>\nparams: <params>" message and puts the actual
 *  database error on `.cause` — a bare `err.message` in an API response
 *  shows the query dump but hides the one line that says what went wrong
 *  (exactly what happened when the substring/cast bug above first surfaced:
 *  the operator saw the query text, never the "invalid input syntax for type
 *  double precision" that actually explained it). Prefer the cause. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return cause.message;
    return err.message;
  }
  return String(err);
}

/** Validate and normalize an operator-entered destination number to E.164
 *  shape (a leading '+', digits only). Returns null for anything that isn't a
 *  plausible phone number. Shared by /call and /sms/send so both operator-
 *  initiated-immediately actions agree on what a valid destination looks
 *  like. Exported for direct guard testing. */
export function normalizeE164(raw: unknown): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const normalized = trimmed.replace(/[\s()-]/g, '');
  if (!/^\+?[0-9]{7,15}$/.test(normalized)) return null;
  return normalized.startsWith('+') ? normalized : `+${normalized}`;
}

/** Start/end of the Chicago calendar day containing `at`, as UTC instants.
 *  "Today" on this console is the operator's Chicago day, matching CRM
 *  production reporting; DST days are 23h/25h via zonedTimeToUtc. */
function chicagoDayBounds(at = new Date()): { start: Date; end: Date } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CRM_DISPLAY_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const [year, month, day] = [read('year'), read('month'), read('day')];
  return {
    start: zonedTimeToUtc(year, month, day, 0, 0, CRM_DISPLAY_TIMEZONE),
    end: zonedTimeToUtc(year, month, day + 1, 0, 0, CRM_DISPLAY_TIMEZONE),
  };
}

/** Persist an autonomy preset and reschedule the CEO goal-review cadence. */
async function applyAutonomyPreset(level: string): Promise<boolean> {
  if (!Object.hasOwn(AUTONOMY_PRESETS, level)) return false;
  await db
    .insert(integrationSettings)
    .values({ key: 'system:autonomy_level', value: level, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: integrationSettings.key,
      set: { value: level, updatedAt: new Date() },
    });
  // Reschedule the CEO goal-review job so the new cadence takes effect, exactly
  // as PUT /api/settings/system does. Best-effort: a missing job must not fail
  // the autonomy change itself.
  try {
    const { scheduledJobs } = await import('@workspace/db');
    const { CronParser } = await import('@workspace/background-jobs');
    const cron = AUTONOMY_PRESETS[level].cron;
    const [reviewJob] = await db
      .select()
      .from(scheduledJobs)
      .where(eq(scheduledJobs.id, 'system-ceo-goal-review'))
      .limit(1);
    if (reviewJob) {
      const nextRunAt = CronParser.nextRun(cron, new Date()) ?? new Date(Date.now() + 60_000);
      await db
        .update(scheduledJobs)
        .set({ cronExpression: cron, nextRunAt, status: 'active', retryCount: 0 })
        .where(eq(scheduledJobs.id, 'system-ceo-goal-review'));
    }
  } catch (err) {
    console.warn(
      '[sales-ops] autonomy reschedule skipped:',
      err instanceof Error ? err.message : String(err),
    );
  }
  return true;
}

/** Build the default outbound-call instructions for a prospective customer. */
function defaultAssistantPrompt(name: string | undefined, angle: string | undefined): string {
  return [
    `You are Alex, an outbound sales rep for BuildMyBot.app — a white-label AI chatbot and voice-agent platform that turns website visitors and missed calls into booked customers, 24/7. You sound like a real person having a real conversation: warm, direct, unhurried, genuinely curious about their business — never like you're reading a script.`,
    `You are calling ${name ?? 'a prospective customer'}.`,
    angle
      ? `Lead in with this specific angle, since it's the real reason this call is relevant to them: ${angle}.`
      : `BuildMyBot's best-fit customers are home services (HVAC, roofing, plumbing, solar), legal (personal injury, DUI, family law), medical/esthetics (medspas, dental, plastic surgery), and real estate — businesses that lose leads to missed calls and slow follow-up. Open by asking what happens today when a call comes in after hours or during a busy job, and let their answer set the direction.`,
    `Discovery before pitching: ask one or two real questions about how they currently handle inbound leads/calls before describing the product — what's actually costing them business matters more than a feature list.`,
    `Objection handling — meet these head-on, don't deflect. "Not interested": ask what would make it worth a second look, then let it go gracefully if still no. "Too expensive": ask what they're currently losing to missed leads before defending price — chatbot plans start at $29/mo, the missed-call voice service is a separate add-on starting at $79/mo, so quote whichever one actually matches what they need. "Already have something": ask what's working and what isn't about it — don't trash competitors. "Send me info": that's usually a soft no — ask one clarifying question to check for real interest before agreeing to follow up by email instead.`,
    `Be honest: only confirm a feature or capability you are actually certain is live — if you're not sure, say you'll have someone confirm rather than guessing or promising. Do not claim they can subscribe today unless you are about to send a real checkout link. Never disparage a named competitor.`,
    `Goal of the call: qualify real interest and pain, and — only if they are clearly ready — offer to send a checkout link by calling send_checkout_link. Keep the whole call under three minutes. If they're genuinely not interested, thank them warmly and end the call — don't push.`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** Build the default opening line for an outbound sales call. */
function defaultFirstMessage(name: string | undefined): string {
  return name
    ? `Hi, is this ${name}? I'm Alex from BuildMyBot.app — do you have a quick minute?`
    : `Hi there, I'm Alex from BuildMyBot.app — do you have a quick minute?`;
}

/** Create the authenticated router for sales monitoring and operator actions. */
export function createSalesOpsRouter(ceo: ApexCEO): Router {
  const router = Router();

  // ── GET /overview ─────────────────────────────────────────────────────────
  router.get('/overview', async (_req, res) => {
    try {
      const { start: dayStart, end: dayEnd } = chicagoDayBounds();
      // Raw sql`` parameters do not carry a column encoder, and postgres-js
      // can therefore receive a Date where it expects a string/Buffer. Use
      // explicit ISO timestamptz parameters for the aggregate FILTERs.
      const dayStartIso = dayStart.toISOString();
      const dayEndIso = dayEnd.toISOString();
      const todayCall = sql`${callOutcomes.createdAt} >= CAST(${dayStartIso} AS timestamptz) AND ${callOutcomes.createdAt} < CAST(${dayEndIso} AS timestamptz)`;

      const emptyCallMetrics = {
        completedTotal: 0,
        completedToday: 0,
        placedTotal: 0,
        placedToday: 0,
        checkoutLinksTotal: 0,
        callSpendTotalUsd: 0,
        callSpendTodayUsd: 0,
      };

      // A broken call-metrics aggregate must never blank the entire Sales Ops
      // console. Isolate it from the rest of the overview so leads, email,
      // campaigns, autonomy, and LLM spend continue rendering.
      //
      // Call metrics read call_outcomes, the canonical one-row-per-call
      // record every call flow writes, over the Chicago calendar day. They
      // used to regex free-text Vapi log lines ("Outbound call ringing/
      // ended", "Cost: $..."), which missed every Cartesia call and broke
      // whenever a summary contained a cost-shaped substring. Mapping:
      // placed = every outcome row (a call was requested), completed = rows
      // that actually dialed (disposition <> 'failed_to_dial'), spend =
      // sum(cost_usd) where the provider reported one. Checkout links are
      // not a call metric and have no structured table, so that one count
      // still reads logs.
      const callMetricsPromise = (async () => {
        try {
          const [callRows, checkoutRows] = await Promise.all([
            db
              .select({
                completedTotal: sql<number>`count(DISTINCT ${callOutcomes.callId}) FILTER (WHERE ${callOutcomes.disposition} <> 'failed_to_dial')::int`,
                completedToday: sql<number>`count(DISTINCT ${callOutcomes.callId}) FILTER (WHERE ${callOutcomes.disposition} <> 'failed_to_dial' AND ${todayCall})::int`,
                placedTotal: sql<number>`count(DISTINCT ${callOutcomes.callId})::int`,
                placedToday: sql<number>`count(DISTINCT ${callOutcomes.callId}) FILTER (WHERE ${todayCall})::int`,
                callSpendTotalUsd: sql<number>`coalesce(sum(${callOutcomes.costUsd}), 0)::float8`,
                callSpendTodayUsd: sql<number>`coalesce(sum(${callOutcomes.costUsd}) FILTER (WHERE ${todayCall}), 0)::float8`,
              })
              .from(callOutcomes),
            db
              .select({
                checkoutLinksTotal: sql<number>`count(*) FILTER (WHERE ${logs.message} LIKE '%Checkout link created%')::int`,
              })
              .from(logs)
              .where(eq(logs.agentId, SALES_AGENT_ID)),
          ]);
          return [{ ...emptyCallMetrics, ...callRows[0], ...checkoutRows[0] }];
        } catch (err) {
          console.error('[sales-ops] call metrics unavailable:', errorMessage(err));
          return [emptyCallMetrics];
        }
      })();

      const [
        leadStatusRows,
        emailStatusRows,
        emailTodayRow,
        callRow,
        leadCampaignRows,
        emailCampaignRows,
        autonomyRow,
      ] = await Promise.all([
        db
          .select({ status: researchedLeads.status, n: sql<number>`count(*)::int` })
          .from(researchedLeads)
          .groupBy(researchedLeads.status),
        db
          .select({ status: emailSends.status, n: sql<number>`count(*)::int` })
          .from(emailSends)
          .groupBy(emailSends.status),
        db
          .select({ n: sql<number>`count(*)::int` })
          .from(emailSends)
          .where(and(gte(emailSends.createdAt, dayStart), sql`${emailSends.createdAt} < CAST(${dayEndIso} AS timestamptz)`)),
        callMetricsPromise,
        db
          .select({ status: leadCampaigns.status, n: sql<number>`count(*)::int` })
          .from(leadCampaigns)
          .groupBy(leadCampaigns.status),
        db
          .select({ status: emailCampaigns.status, n: sql<number>`count(*)::int` })
          .from(emailCampaigns)
          .groupBy(emailCampaigns.status),
        db
          .select()
          .from(integrationSettings)
          .where(eq(integrationSettings.key, 'system:autonomy_level'))
          .limit(1),
      ]);

      const leadsByStatus: Record<string, number> = {};
      let leadsTotal = 0;
      for (const row of leadStatusRows) {
        leadsByStatus[row.status] = row.n;
        leadsTotal += row.n;
      }

      const emailsByStatus: Record<string, number> = {};
      let emailsTotal = 0;
      for (const row of emailStatusRows) {
        emailsByStatus[row.status] = row.n;
        emailsTotal += row.n;
      }

      const call = callRow[0] ?? emptyCallMetrics;

      const spend = getSpendLedgerSnapshot();
      /** Round currency ledger values to four decimal places for API output. */
      const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
      const runningCostTodayUsd = round4(spend.spentUsd + (call.callSpendTodayUsd ?? 0));

      /** Sum rows whose status represents an active campaign. */
      const countRunning = (rows: { status: string; n: number }[]) =>
        rows
          .filter((r) => r.status === 'running' || r.status === 'active')
          .reduce((sum, r) => sum + r.n, 0);

      res.json({
        generatedAt: new Date().toISOString(),
        autonomyLevel: autonomyRow[0]?.value ?? 'balanced',
        autonomyPresets: Object.entries(AUTONOMY_PRESETS).map(([id, p]) => ({
          id,
          label: p.label,
        })),
        // Live LLM dollar spend telemetry. spend.enforced=false means the
        // legacy budget fields are informational and do not gate FlashX.
        spend,
        // Outbound calls, read from call_outcomes over the Chicago day.
        calls: {
          placedToday: call.placedToday ?? 0,
          placedTotal: call.placedTotal ?? 0,
          completedToday: call.completedToday ?? 0,
          completedTotal: call.completedTotal ?? 0,
          checkoutLinksTotal: call.checkoutLinksTotal ?? 0,
          spendTodayUsd: round4(call.callSpendTodayUsd ?? 0),
          spendTotalUsd: round4(call.callSpendTotalUsd ?? 0),
        },
        emails: {
          sentToday: emailTodayRow[0]?.n ?? 0,
          total: emailsTotal,
          byStatus: emailsByStatus,
        },
        leads: {
          total: leadsTotal,
          byStatus: leadsByStatus,
        },
        campaigns: {
          leadRunning: countRunning(leadCampaignRows),
          emailRunning: countRunning(emailCampaignRows),
        },
        // The single number the operator asked for: today's combined running
        // cost. LLM spend is authoritative to the micro-dollar; call spend is
        // summed from call_outcomes.cost_usd. Email is effectively free
        // per message and reported as a count, not a dollar figure.
        runningCost: {
          todayUsd: runningCostTodayUsd,
          llmSpendTodayUsd: spend.spentUsd,
          callSpendTodayUsd: round4(call.callSpendTodayUsd ?? 0),
          projectedLlmUsd: spend.projectedUsd,
          dailyCapUsd: spend.capUsd,
          spendCapEnforced: spend.enforced,
        },
      });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // ── POST /call — place one outbound AI call, immediately ────────────────────
  router.post('/call', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        customerNumber?: string;
        customerName?: string;
        assistantPrompt?: string;
        firstMessage?: string;
        leadId?: string;
      };

      const customerNumber = normalizeE164(body.customerNumber);
      if (!customerNumber) {
        res
          .status(400)
          .json({ error: 'A valid destination phone number in E.164 format (e.g. +18328804970) is required.' });
        return;
      }

      // Hydrate personalization from the lead pipeline when a leadId is given —
      // never from an arbitrary contact list.
      let customerName = typeof body.customerName === 'string' ? body.customerName.trim() : '';
      let outreachAngle = '';
      if (body.leadId) {
        const [lead] = await db
          .select()
          .from(researchedLeads)
          .where(eq(researchedLeads.id, body.leadId))
          .limit(1);
        if (lead) {
          if (!customerName) customerName = lead.decisionMakerName ?? lead.companyName ?? '';
          outreachAngle = lead.outreachAngle ?? '';
        }
      }

      const assistantPrompt =
        typeof body.assistantPrompt === 'string' && body.assistantPrompt.trim()
          ? body.assistantPrompt.trim()
          : defaultAssistantPrompt(customerName || undefined, outreachAngle || undefined);
      const firstMessage =
        typeof body.firstMessage === 'string' && body.firstMessage.trim()
          ? body.firstMessage.trim()
          : defaultFirstMessage(customerName || undefined);

      const { getToolRegistry, getWorkspaceRoot } = await import('@workspace/core');
      const workspaceRoot = getWorkspaceRoot();
      const registry = getToolRegistry();

      const result = await registry.execute(
        'make_outbound_call',
        { customerNumber, customerName: customerName || undefined, assistantPrompt, firstMessage, leadId: body.leadId },
        {
          agentId: SALES_AGENT_ID,
          workspaceRoot,
          // Operator-initiated from the authenticated Sales Ops console: the
          // human IS in the loop, so approve the hard gate on their behalf
          // instead of queueing an approval nobody is waiting on.
          requestApproval: async () => true,
        },
      );

      type OutboundCallResult = {
        success?: boolean;
        error?: string;
        callId?: string;
        status?: string;
        [key: string]: unknown;
      };
      const callResult: OutboundCallResult =
        result.success && result.data && typeof result.data === 'object'
          ? (result.data as OutboundCallResult)
          : { success: false, error: result.error ?? 'Outbound call tool failed before reaching Cartesia.' };
      const awaiting = callResult.awaitingSafeguard === true;
      const success = result.success && callResult.success !== false && !awaiting;

      // Leave an honest operator-action record next to the agent's own call logs.
      await db.insert(logs).values({
        agentId: SALES_AGENT_ID,
        taskId: null,
        level: success ? 'acting' : 'error',
        message: awaiting
          ? `Operator call to ${customerNumber} is waiting in Pending sends. Nothing was sent.`
          : success
          ? `Operator placed an outbound call to ${customerName ? `${customerName} ` : ''}${customerNumber} from Sales Ops. Cartesia call ID: ${callResult.callId ?? 'unknown'}. Initial status: ${callResult.status ?? 'unknown'}.`
          : `Operator outbound call to ${customerNumber} failed: ${callResult.error ?? result.error ?? 'unknown error'}`,
        timestamp: new Date(),
      });

      res.status(awaiting ? 202 : success ? 200 : 502).json(
        awaiting
          ? { success: false, awaitingSafeguard: true, sendJobId: callResult.sendJobId, error: 'Nothing was sent. Clear this send in Pending sends.' }
          : success ? callResult : { ...callResult, success: false },
      );
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // ── POST /audit-call — requested self-pitch through canonical Cartesia agent ─
  //
  // This deliberately does NOT call a lead or use the blind-audit persona.
  // It dials only the configured owner number, but it uses the exact same
  // canonical Cartesia sales agent that make_outbound_call and campaigns use.
  router.post('/audit-call', async (_req, res) => {
    try {
      const ownerNumber = normalizeE164(process.env.TELNYX_OWNER_NUMBER);
      if (!ownerNumber) {
        res.status(503).json({
          error: 'TELNYX_OWNER_NUMBER must be configured to run a self-pitch call.',
        });
        return;
      }

      try {
        await assertContactSendable({ channel: 'phone', destination: ownerNumber });
      } catch (error) {
        if (error instanceof SendBlockedError) {
          res.status(409).json({ error: error.message, doNotContact: true });
          return;
        }
        throw error;
      }

      const started = await startCartesiaSalesCall({
        toNumber: ownerNumber,
        customerName: 'Matthew',
        firstMessage: 'Hi Matthew, this is Alex from BuildMyBot and APEX. You asked me to test pitch you; is now still a good time?',
        assistantPrompt: [
          'This is an owner-requested internal self-pitch test.',
          'The person who answered is Matthew Reardon, the operator/owner testing the outbound sales experience.',
          'Do not call him Sam. Do not pretend he called you first. Do not pretend he is a researched prospect or a random business owner.',
          'Pitch naturally and briefly: explain how BuildMyBot answers missed calls/messages, qualifies leads, follows up, and helps book appointments. Explain that APEX can coordinate the operational follow-through.',
          'Ask for feedback on the pitch quality and whether the offer is clear. Keep it conversational and under three minutes.',
        ].join('\n'),
        createdByAgentId: SALES_AGENT_ID,
      }).then(
        (call) => ({ call }),
        (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }),
      );

      const success = 'call' in started;
      const awaiting = !success && (started.error.includes('Pending sends') || started.error.includes('confirmations') || started.error.includes('safeguard'));
      if (!awaiting) {
        await commitCallOutcome({
          id: crypto.randomUUID(),
          callId: success ? `cartesia:${started.call.callId}` : `failed_${crypto.randomUUID()}`,
          customerNumber: ownerNumber,
          customerName: 'Matthew',
          disposition: success ? 'no_decision' : 'failed_to_dial',
          summary: success ? 'Owner self-pitch call initiated.' : `Self-pitch failed: ${started.error}`,
          nextAction: success ? 'Await call outcome.' : 'Inspect the provider error before retrying.',
          endedReason: success ? null : started.error,
          createdByAgentId: SALES_AGENT_ID,
          conflictUpdate: success,
        });
      }
      await db.insert(logs).values({
        agentId: SALES_AGENT_ID,
        taskId: null,
        level: success ? 'acting' : 'error',
        message: success
          ? `Self-pitch call initiated through canonical Cartesia agent. callId=${started.call.callId} destination=configured owner number.`
          : awaiting
            ? 'Self-pitch call is waiting in Pending sends. Nothing was sent.'
            : `Self-pitch call failed through Cartesia: ${started.error}`,
        timestamp: new Date(),
      });

      res.status(awaiting ? 202 : success ? 200 : 502).json(
        success
          ? {
              success: true,
              callId: started.call.callId,
              status: 'created',
              provider: 'cartesia',
              agentId: started.call.agentId,
              agentName: CARTESIA_SALES_AGENT_NAME,
              callerId: started.call.fromNumber,
            }
          : {
              success: false,
              awaitingSafeguard: awaiting,
              error: awaiting ? 'Nothing was sent. Clear this send in Pending sends.' : started.error,
              provider: 'cartesia',
              agentName: CARTESIA_SALES_AGENT_NAME,
            },
      );
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // ── GET /call-outcomes — structured disposition/appointment records ─────────
  //
  // Everything an outbound call actually produced, as real rows — the same
  // call_outcomes table the overview aggregate above counts. ?upcoming=true narrows to booked appointments not yet in the past,
  // soonest first — the "what do I need to show up for" view.
  router.get('/call-outcomes', async (req, res) => {
    try {
      const upcomingOnly = req.query.upcoming === 'true';
      const limitParam = Number(req.query.limit);
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 50;

      const rows = upcomingOnly
        ? await db
            .select()
            .from(callOutcomes)
            .where(and(
              eq(callOutcomes.disposition, 'appointment_booked'),
              gte(callOutcomes.appointmentAt, new Date()),
            ))
            .orderBy(asc(callOutcomes.appointmentAt))
            .limit(limit)
        : await db
            .select()
            .from(callOutcomes)
            .orderBy(desc(callOutcomes.createdAt))
            .limit(limit);

      res.json({ outcomes: rows });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // ── POST /automate — designate a target for full automation ─────────────────
  router.post('/automate', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        autonomyLevel?: string;
        target?: { type?: 'lead' | 'campaign' | 'pipeline'; id?: string };
      };

      const target = body.target ?? {};
      const type = target.type ?? 'pipeline';

      // Validate the complete request before changing global workforce settings.
      if (!['lead', 'campaign', 'pipeline'].includes(type)) {
        res.status(400).json({ error: 'target.type must be lead, campaign, or pipeline.' });
        return;
      }
      if (type !== 'pipeline' && (typeof target.id !== 'string' || !target.id.trim())) {
        res.status(400).json({ error: 'target.id is required for a lead or campaign target.' });
        return;
      }
      if (body.autonomyLevel !== undefined &&
          (typeof body.autonomyLevel !== 'string' || !Object.hasOwn(AUTONOMY_PRESETS, body.autonomyLevel))) {
        res.status(400).json({
          error: `Unknown autonomy level. Expected one of: ${Object.keys(AUTONOMY_PRESETS).join(', ')}.`,
        });
        return;
      }

      // Build the goal that the Sales org will execute autonomously.
      let title: string;
      let description: string;

      if (type === 'lead') {
        if (!target.id) {
          res.status(400).json({ error: 'target.id (a researched lead id) is required for a lead target.' });
          return;
        }
        const [lead] = await db
          .select()
          .from(researchedLeads)
          .where(eq(researchedLeads.id, target.id))
          .limit(1);
        if (!lead) {
          res.status(404).json({ error: `Lead ${target.id} not found.` });
          return;
        }
        title = `Full-automation outreach: ${lead.companyName}`;
        description = [
          `Run fully autonomous, end-to-end sales outreach for the researched lead "${lead.companyName}" (id ${lead.id}).`,
          lead.contactPhone ? `Phone on file: ${lead.contactPhone}.` : 'No phone on file — research one before calling.',
          lead.contactEmail ? `Email on file: ${lead.contactEmail}.` : 'No email on file — research one before emailing.',
          lead.outreachAngle ? `Suggested angle: ${lead.outreachAngle}.` : '',
          `Work the lead across the channels that are configured (call and/or email), track the outcome, and pursue it toward a booked appointment or closed deal. Respect all outreach hard rules and only contact this lead through the pipeline record.`,
        ]
          .filter(Boolean)
          .join(' ');
      } else if (type === 'campaign') {
        if (!target.id) {
          res.status(400).json({ error: 'target.id (a lead campaign id) is required for a campaign target.' });
          return;
        }
        const [campaign] = await db
          .select()
          .from(leadCampaigns)
          .where(eq(leadCampaigns.id, target.id))
          .limit(1);
        if (!campaign) {
          res.status(404).json({ error: `Campaign ${target.id} not found.` });
          return;
        }
        title = `Full-automation outreach: campaign ${campaign.name}`;
        description = [
          `Run fully autonomous sales outreach across every qualified lead sourced by lead campaign "${campaign.name}" (id ${campaign.id}).`,
          `Prioritize leads with complete contact info, reach out on the configured channels (call and/or email) in sensible batches, track each outcome, and drive the list toward booked appointments and closed deals.`,
          `Respect all outreach hard rules — only contact leads that exist in the pipeline for this campaign.`,
        ].join(' ');
      } else {
        title = `Full-automation outreach: entire qualified pipeline`;
        description = [
          `Run fully autonomous sales outreach across the entire qualified researched-lead pipeline.`,
          `Prioritize the highest-fit leads with complete contact info first, work them on the configured channels (call and/or email) in sensible batches, track each outcome, and continuously drive the pipeline toward booked appointments and closed deals until told to stop.`,
          `Respect all outreach hard rules and only contact leads that exist in the pipeline.`,
        ].join(' ');
      }

      // The target now exists and all input is valid; only now may the request
      // touch anything. Goal submission runs FIRST: it's the thing "automation
      // launched" actually means, so only a request that gets that far may go
      // on to change global autonomy or reschedule the CEO review job. The
      // reverse order let submitGoal throw AFTER the autonomy preset already
      // committed — an operator seeing "failed" on screen while the workforce's
      // autonomy level and goal-review cadence had already changed underneath
      // them.
      //
      // priority 2 — just under a hand-typed emergency goal, above routine work.
      const goalId = await ceo.submitGoal(title, description, 2);

      let autonomyApplied: string | null = null;
      if (body.autonomyLevel) {
        await applyAutonomyPreset(body.autonomyLevel);
        autonomyApplied = body.autonomyLevel;
      }

      res.status(201).json({
        ok: true,
        goalId,
        autonomyLevel: autonomyApplied,
        target: { type, id: target.id ?? null },
        message: `Automation launched. The Sales org will work this target autonomously${autonomyApplied ? ` at ${autonomyApplied} autonomy` : ''}.`,
      });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // ── GET /sms/threads — one row per conversation, most recent first ──────────
  router.get('/sms/threads', async (_req, res) => {
    try {
      const threads = (await db.execute(sql`
        select distinct on (counterparty_number)
          counterparty_number as "counterpartyNumber",
          body,
          direction,
          status,
          created_at as "createdAt"
        from sms_messages
        order by counterparty_number, created_at desc
      `)) as unknown as Array<{ createdAt: string }>;
      threads.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      res.json(threads);
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // ── GET /sms/threads/:number — full two-way thread with one contact ─────────
  router.get('/sms/threads/:number', async (req, res) => {
    try {
      const number = req.params.number;
      const messages = await db
        .select()
        .from(smsMessages)
        .where(eq(smsMessages.counterpartyNumber, number))
        .orderBy(smsMessages.createdAt);
      res.json(messages);
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // ── POST /sms/send — one outbound SMS, immediately ───────────────────────────
  router.post('/sms/send', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { toNumber?: string; body?: string };

      const toNumber = normalizeE164(body.toNumber);
      if (!toNumber) {
        res.status(400).json({ error: 'A valid destination phone number in E.164 format (e.g. +18328804970) is required.' });
        return;
      }

      const text = typeof body.body === 'string' ? body.body.trim() : '';
      if (!text) {
        res.status(400).json({ error: 'Message text is required.' });
        return;
      }

      // Operator initiation does not bypass contact consent. A real outbound
      // SMS is still externally visible, so it uses the same fail-closed gate
      // as autonomous email/calls. With no consent-linked contact this returns
      // a clear 409 instead of silently sending.
      try {
        await assertOutboundAllowed({
          channel: 'sms',
          destination: toNumber,
          purpose: 'operator_sms',
        });
        await assertContactSendable({ channel: 'sms', destination: toNumber });
      } catch (error) {
        res.status(409).json({
          error: error instanceof Error ? error.message : String(error),
          complianceBlocked: true,
        });
        return;
      }

      const apiKey = process.env.TELNYX_API_KEY;
      const fromNumber = process.env.APEX_FRONT_DESK_NUMBER;
      if (!apiKey || !fromNumber) {
        res.status(500).json({ error: 'TELNYX_API_KEY or APEX_FRONT_DESK_NUMBER is not configured.' });
        return;
      }

      const { assertSendAllowed, openOutboundSendJob, SendSafeguardError } = await import('@workspace/core');
      try {
        const opened = await openOutboundSendJob({
          caller: 'operator-dashboard',
          createdBy: 'operator',
          recipients: [{
            channel: 'sms',
            destination: toNumber,
            messageText: text,
            payload: { kind: 'telnyx_sms', from: fromNumber, text },
          }],
        });
        await assertSendAllowed(opened.jobId, toNumber, 'sms');
      } catch (error) {
        if (error instanceof SendSafeguardError) {
          res.status(202).json({
            success: false,
            awaitingSafeguard: true,
            sendJobId: error.jobId,
            error: 'Nothing was sent. Clear this send in Pending sends.',
          });
          return;
        }
        throw error;
      }

      let providerId: string | undefined;
      let status = 'sent';
      let errorMsg: string | null = null;
      try {
        const smsRes = await fetch('https://api.telnyx.com/v2/messages', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: fromNumber, to: toNumber, text }),
        });
        const json = (await smsRes.json().catch(() => null)) as { data?: { id?: string } } | null;
        if (!smsRes.ok) {
          status = 'failed';
          errorMsg = `Telnyx returned ${smsRes.status}`;
        } else {
          providerId = json?.data?.id;
        }
      } catch (err) {
        status = 'failed';
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      const id = crypto.randomUUID();
      await commitSmsMessage({
        id,
        direction: 'outbound',
        counterpartyNumber: toNumber,
        fromNumber,
        toNumber,
        body: text,
        status,
        providerId,
        errorMessage: errorMsg,
        createdByAgentId: 'operator',
      }, { actorType: 'operator', actorName: 'Matthew' });

      res.status(status === 'sent' ? 200 : 502).json({ success: status === 'sent', id, error: errorMsg ?? undefined });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  return router;
}

void import('@workspace/core').then(({ registerSendTransport, assertSendAllowed, recordOutboundSendResult, commitSmsMessage, getSendSafeguard, OPERATOR_ACTOR }) => {
  registerSendTransport('telnyx_sms', async (jobId, recipient) => {
    const from = typeof recipient.payload.from === 'string' ? recipient.payload.from : process.env.APEX_FRONT_DESK_NUMBER;
    const text = recipient.messageText;
    const apiKey = process.env.TELNYX_API_KEY;
    if (!apiKey || !from) {
      await recordOutboundSendResult(jobId, recipient.id, 'failed', null);
      return false;
    }
    await assertSendAllowed(jobId, recipient.destination, 'sms');
    const smsRes = await fetch('https://api.telnyx.com/v2/messages', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: recipient.destination, text }),
    });
    if (!smsRes.ok) {
      await recordOutboundSendResult(jobId, recipient.id, 'failed', null);
      return false;
    }
    const json = await smsRes.json().catch(() => null) as { data?: { id?: string } } | null;
    await recordOutboundSendResult(jobId, recipient.id, 'sent', json?.data?.id ?? null);
    // The path that queued this text was held before sending, so it wrote no
    // CRM row. A failure here must not mark a delivered text as failed.
    try {
      const { job } = await (await getSendSafeguard()).describe(jobId);
      await commitSmsMessage({
        id: crypto.randomUUID(),
        direction: 'outbound',
        counterpartyNumber: recipient.destination,
        fromNumber: from,
        toNumber: recipient.destination,
        body: text,
        status: 'sent',
        providerId: json?.data?.id ?? null,
        createdByAgentId: job.createdBy,
      }, { actorType: 'operator', actorName: OPERATOR_ACTOR });
    } catch (error) {
      console.error(`[send-safeguard] SMS timeline record failed job=${jobId} reason=${error instanceof Error ? error.message : 'error'}`);
    }
    return true;
  });
});
