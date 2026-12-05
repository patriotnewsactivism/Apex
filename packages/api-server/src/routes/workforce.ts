import crypto from 'crypto';
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { desc, eq, gte, sql } from 'drizzle-orm';
import {
  agentDelegations,
  agentRunOutputs,
  agents,
  db,
  practicePitchRuns,
  researchedLeads,
  tasks,
} from '@workspace/db';
import {
  TIER_LABELS,
  assessRunOutput,
  buildActivityFeed,
  buildPracticePitchPlan,
  canCompleteDelegation,
  evaluateModuleBudget,
  getSpendLedgerSnapshot,
  loadOutboundPolicy,
  normalizeCostRoute,
  runOutputIdFor,
  scorePracticePitch,
  summarizeAgentOutputs,
  tierForRole,
  validateDelegation,
  validatePracticePitchReadiness,
  validatePracticePitchScores,
  zeroOutputTasks,
  decideTrigger,
  runApexAcceptanceDryRun,
  triggerDecisionConsumesEvent,
  deploymentActivationBlockers,
  normalizeManagedDeployment,
  schedulerSurface,
  summarizeProgression,
  type AgentRunOutput,
  type DeploymentChannel,
  type ManagedDeployment,
  type ProgressionFact,
} from '@workspace/core';

// ─── Workforce accountability routes (overhaul Phase 5) ─────────────────────
//
// Org chart with live output per agent, zero-output runs listed with reason,
// delegation ledger (completion requires evidence), human-readable activity
// feed, and practice-pitch simulation plans. Practice pitch dialing itself
// stays on the existing rehearsal path (POST /sales-ops/rehearsal/lead/:id,
// operator phone only, explicit click); this router only plans and scores.

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function startOfDay(offsetDays = 0): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d;
}

export function createWorkforceRouter() {
  const router = Router();

  // GET /api/workforce/overview — tiers, yesterday+today output/cost per
  // agent, zero-output tasks with reason, burn snapshot.
  router.get('/overview', async (_req, res) => {
    try {
      const since = startOfDay(-1);
      const [agentRows, outputRows, taskRows] = await Promise.all([
        db.select().from(agents),
        db.select().from(agentRunOutputs).where(gte(agentRunOutputs.createdAt, since)).orderBy(desc(agentRunOutputs.createdAt)).limit(2000),
        db.select().from(tasks).where(gte(tasks.updatedAt, since)).orderBy(desc(tasks.updatedAt)).limit(500),
      ]);
      const outputs = outputRows as AgentRunOutput[];
      const summaries = new Map(summarizeAgentOutputs(outputs).map((s) => [s.agentId, s]));
      const yesterdayOutputs = outputs.filter((o) => o.createdAt && new Date(o.createdAt) < startOfDay());
      const yesterday = new Map(summarizeAgentOutputs(yesterdayOutputs).map((s) => [s.agentId, s]));

      const workforce = agentRows.map((agent) => {
        const tier = tierForRole(agent.role, agent.tier);
        const summary = summaries.get(agent.id);
        const y = yesterday.get(agent.id);
        return {
          id: agent.id,
          name: agent.name,
          role: agent.role,
          tier,
          tierLabel: TIER_LABELS[tier],
          parentId: agent.parentId,
          status: agent.status,
          lastActiveAt: agent.lastActiveAt,
          runs: summary?.runs ?? 0,
          outputs: summary?.outputs ?? 0,
          zeroOutputRuns: summary?.zeroOutputRuns ?? 0,
          consecutiveZero: summary?.consecutiveZero ?? 0,
          paused: summary?.paused ?? false,
          pauseMinutes: summary?.pauseMinutes ?? 0,
          costMicros: summary?.costMicros ?? 0,
          paidCostMicros: summary?.paidCostMicros ?? 0,
          tokens: summary?.tokens ?? 0,
          counters: summary?.counters ?? {},
          lastOutputAt: summary?.lastOutputAt ?? null,
          lastArtifact: summary?.lastArtifact ?? null,
          outputPerDollar: summary?.outputPerDollar ?? null,
          yesterday: { outputs: y?.outputs ?? 0, costMicros: y?.costMicros ?? 0, paidCostMicros: y?.paidCostMicros ?? 0 },
        };
      }).sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));

      const zero = zeroOutputTasks(taskRows, outputs).map(({ task, reason }) => ({
        taskId: task.id,
        title: task.title,
        status: task.status,
        assignedAgentId: task.assignedAgentId,
        completedAt: task.completedAt,
        reason,
      }));

      res.json({
        workforce,
        tiers: TIER_LABELS.map((label, tier) => ({ tier, label, agents: workforce.filter((a) => a.tier === tier).length })),
        zeroOutputTasks: zero,
        burn: getSpendLedgerSnapshot(),
        totals: {
          outputs: workforce.reduce((n, a) => n + a.outputs, 0),
          zeroOutputRuns: workforce.reduce((n, a) => n + a.zeroOutputRuns, 0),
          paidCostMicros: workforce.reduce((n, a) => n + a.paidCostMicros, 0),
        },
      });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // POST /api/workforce/outputs — record one run's output (or its absence).
  router.post('/outputs', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
      if (!agentId) return res.status(400).json({ error: 'agentId required' });
      const output: AgentRunOutput = {
        taskId: typeof body.taskId === 'string' ? body.taskId : null,
        agentId,
        module: typeof body.module === 'string' ? body.module : null,
        objective: typeof body.objective === 'string' ? body.objective : null,
        artifactType: typeof body.artifactType === 'string' ? body.artifactType : null,
        artifactRef: typeof body.artifactRef === 'string' ? body.artifactRef : null,
        metricName: typeof body.metricName === 'string' ? body.metricName : null,
        metricValue: typeof body.metricValue === 'number' ? body.metricValue : null,
        provider: typeof body.provider === 'string' ? body.provider : null,
        model: typeof body.model === 'string' ? body.model : null,
        tokensIn: typeof body.tokensIn === 'number' ? body.tokensIn : null,
        tokensOut: typeof body.tokensOut === 'number' ? body.tokensOut : null,
        costMicros: typeof body.costMicros === 'number' ? Math.max(0, Math.round(body.costMicros)) : 0,
        outcome: typeof body.outcome === 'string' ? body.outcome : null,
      };
      const route = normalizeCostRoute(typeof body.costRoute === 'string' ? body.costRoute : null, output.provider, output.model);
      // Paid runs check the module budget before recording spend.
      if (route === 'paid' && output.module) {
        const capRaw = process.env[`APEX_MODULE_BUDGET_${output.module.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_MICROS`];
        const cap = capRaw ? Number(capRaw) : null;
        const todayRows = await db.select().from(agentRunOutputs)
          .where(gte(agentRunOutputs.createdAt, startOfDay())).limit(2000);
        const spent = todayRows
          .filter((r) => r.module === output.module && r.costRoute === 'paid')
          .reduce((n, r) => n + (r.costMicros ?? 0), 0);
        const decision = evaluateModuleBudget({ route, spentMicrosToday: spent, dailyCapMicros: cap, estimatedCostMicros: output.costMicros ?? 0 });
        if (!decision.allowed) return res.status(429).json({ error: decision.reason, budget: decision });
      }
      // Idempotent when the caller supplies runKey (the runtime auto-write
      // uses task:<id>:attempt:<n>): a replay returns the existing row
      // instead of double-counting output.
      const runKey = typeof body.runKey === 'string' && body.runKey.trim() ? body.runKey.trim() : null;
      const id = runKey ? runOutputIdFor(runKey) : crypto.randomUUID();
      const inserted = await db.insert(agentRunOutputs).values({
        id,
        runKey,
        taskId: output.taskId,
        agentId,
        module: output.module,
        objective: output.objective,
        artifactType: output.artifactType,
        artifactRef: output.artifactRef,
        metricName: output.metricName,
        metricValue: output.metricValue,
        costRoute: route,
        provider: output.provider,
        model: output.model,
        tokensIn: output.tokensIn,
        tokensOut: output.tokensOut,
        costMicros: output.costMicros ?? 0,
        outcome: output.outcome,
        detail: {},
      }).onConflictDoNothing().returning({ id: agentRunOutputs.id });
      const assessment = assessRunOutput({ ...output, costRoute: route });
      if (inserted.length === 0) {
        return res.json({ id, runKey, deduped: true, assessment, confirmed: 'Already recorded for this run; not double-counted.' });
      }
      return res.status(201).json({ id, runKey, deduped: false, assessment, confirmed: assessment.hasOutput ? 'Output recorded.' : `Recorded and flagged zero-output: ${assessment.reason}.` });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  // GET /api/workforce/activity — outcomes first, human-readable.
  router.get('/activity', async (req, res) => {
    try {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const rows = await db.select().from(agentRunOutputs).orderBy(desc(agentRunOutputs.createdAt)).limit(limit);
      res.json({ activity: buildActivityFeed(rows as AgentRunOutput[], limit) });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  // Delegations: create with acceptance check; complete only with evidence.
  router.post('/delegations', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const delegation = {
        parentTaskId: typeof body.parentTaskId === 'string' ? body.parentTaskId : null,
        childTaskId: typeof body.childTaskId === 'string' ? body.childTaskId : null,
        fromAgentId: typeof body.fromAgentId === 'string' ? body.fromAgentId : '',
        toAgentId: typeof body.toAgentId === 'string' ? body.toAgentId : '',
        acceptanceCheck: typeof body.acceptanceCheck === 'string' ? body.acceptanceCheck : null,
      };
      const validation = validateDelegation(delegation);
      if (!validation.ok) return res.status(400).json({ error: validation.errors.join('; ') });
      const id = crypto.randomUUID();
      await db.insert(agentDelegations).values({
        id,
        parentTaskId: delegation.parentTaskId,
        childTaskId: delegation.childTaskId,
        fromAgentId: delegation.fromAgentId,
        toAgentId: delegation.toAgentId,
        acceptanceCheck: delegation.acceptanceCheck as string,
        objective: typeof body.objective === 'string' ? body.objective : null,
        status: 'open',
      });
      return res.status(201).json({ id, status: 'open', confirmed: 'Delegation recorded with acceptance check.' });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.get('/delegations', async (_req, res) => {
    try {
      const rows = await db.select().from(agentDelegations).orderBy(desc(agentDelegations.createdAt)).limit(200);
      res.json({ delegations: rows });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.post('/delegations/:id/complete', async (req, res) => {
    try {
      const [row] = await db.select().from(agentDelegations).where(eq(agentDelegations.id, req.params.id)).limit(1);
      if (!row) return res.status(404).json({ error: 'Delegation not found' });
      const evidenceRef = typeof req.body?.evidenceRef === 'string' ? req.body.evidenceRef : null;
      const check = canCompleteDelegation(row, evidenceRef);
      if (!check.ok) return res.status(400).json({ error: check.reason });
      await db.update(agentDelegations)
        .set({ status: 'completed', evidenceRef: evidenceRef!.trim(), completedAt: new Date(), updatedAt: new Date() })
        .where(eq(agentDelegations.id, req.params.id));
      return res.json({ id: row.id, status: 'completed', confirmed: 'Delegation completed with evidence.' });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  // Practice pitch plan: exact campaign simulation for a lead, dry-run.
  // Never dials; the call itself is the existing rehearsal endpoint.
  router.get('/practice-pitch/lead/:leadId/plan', async (req, res) => {
    try {
      const [lead] = await db.select().from(researchedLeads).where(eq(researchedLeads.id, req.params.leadId)).limit(1);
      if (!lead) return res.status(404).json({ error: 'That lead no longer exists.' });
      const policy = await loadOutboundPolicy();
      const result = buildPracticePitchPlan({
        id: lead.id,
        companyName: lead.companyName,
        decisionMakerName: lead.decisionMakerName,
        industry: lead.industry,
        city: lead.city,
        outreachAngle: lead.outreachAngle,
        pipelineState: lead.pipelineState,
        contactPhone: lead.contactPhone,
      }, Boolean(policy?.rehearsalPhone));
      if (!result.ok || !result.plan) return res.status(400).json({ error: result.error });
      // Readiness gate: plan creation never dials, and a plan that fails
      // any guardrail (operator phone only, explicit click, no auto-dial,
      // lead number absent) is refused instead of stored.
      const readiness = validatePracticePitchReadiness({
        lead: {
          id: lead.id,
          companyName: lead.companyName,
          decisionMakerName: lead.decisionMakerName,
          industry: lead.industry,
          city: lead.city,
          outreachAngle: lead.outreachAngle,
          pipelineState: lead.pipelineState,
          contactPhone: lead.contactPhone,
        },
        operatorPhone: policy?.rehearsalPhone ?? null,
        plan: result.plan,
      });
      if (!readiness.ready) {
        return res.status(400).json({
          error: 'Practice pitch is not ready; no call was placed.',
          readiness,
        });
      }
      const id = crypto.randomUUID();
      await db.insert(practicePitchRuns).values({
        id,
        leadId: lead.id,
        companyName: lead.companyName,
        status: 'planned',
        plan: result.plan as unknown as Record<string, unknown>,
      });
      return res.json({
        runId: id,
        plan: result.plan,
        readiness,
        dialEndpoint: `/sales-ops/rehearsal/lead/${lead.id}`,
        note: 'Plan only; nothing dialed. The rehearsal endpoint requires your explicit click and calls only your saved rehearsal phone.',
      });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.post('/practice-pitch/:runId/scorecard', async (req, res) => {
    try {
      const [row] = await db.select().from(practicePitchRuns).where(eq(practicePitchRuns.id, req.params.runId)).limit(1);
      if (!row) return res.status(404).json({ error: 'Practice pitch run not found' });
      const validation = validatePracticePitchScores(req.body?.scores);
      if (!validation.ok) {
        return res.status(400).json({ error: validation.errors.join('; ') });
      }
      const scores = validation.scores;
      // Idempotent replay: same scores on a scored run returns the stored
      // verdict; different scores are a conflict, not a silent overwrite.
      if (row.status === 'scored' && row.scorecard) {
        const prior = (row.scorecard as { scores?: Record<string, number> }).scores ?? {};
        const same = Object.keys(scores).every((k) => prior[k] === scores[k]);
        if (!same) {
          return res.status(409).json({ error: 'This run is already scored with different scores.' });
        }
        const scored = scorePracticePitch(scores);
        return res.json({ runId: row.id, ...scored, deduped: true, confirmed: `Scorecard already saved: ${scored.total}/${scored.max}, ${scored.verdict}.` });
      }
      const scored = scorePracticePitch(scores);
      await db.update(practicePitchRuns)
        .set({ status: 'scored', scorecard: { scores, ...scored }, callRef: typeof req.body?.callRef === 'string' ? req.body.callRef : row.callRef, updatedAt: new Date() })
        .where(eq(practicePitchRuns.id, req.params.runId));
      return res.json({ runId: row.id, ...scored, confirmed: `Scorecard saved: ${scored.total}/${scored.max}, ${scored.verdict}.` });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  // Round-2 acceptance checks in dry-run: publish/resume/channel-switch,
  // trigger dedupe/opt-out, packaging instrumentation, calculator pins.
  // Pure logic only — no DB writes, no sends, no calls.
  router.get('/acceptance-dry-run', async (_req, res) => {
    return res.json(runApexAcceptanceDryRun());
  });

  // ── Manual Phase 4: managed deployment day-to-day surface ──────────────
  const deploymentFromRow = (r: Record<string, unknown>): ManagedDeployment => normalizeManagedDeployment({
    id: String(r.id), name: String(r.name), objective: String(r.objective ?? ''),
    owner: String(r.owner ?? ''), target: String(r.target ?? ''),
    approvedChannels: (r.approved_channels as DeploymentChannel[]) ?? [],
    handoffCriteria: String(r.handoff_criteria ?? ''),
    dailyCostLimitMicros: Number(r.daily_cost_limit_micros) || 0,
    monthlyCostLimitMicros: Number(r.monthly_cost_limit_micros) || 0,
    status: (r.status as ManagedDeployment['status']) ?? 'draft',
    ownerApprovalRequiredFor: (r.owner_approval_required_for as string[]) ?? [],
  });
  const rowsOf = <T,>(value: unknown): T[] => Array.from(value as Iterable<T>);

  router.get('/deployments', async (_req, res) => {
    try {
      const result = await db.execute(sql`SELECT * FROM managed_deployments ORDER BY created_at DESC LIMIT 100`);
      const deployments = rowsOf<Record<string, unknown>>(result).map((r) => {
        const deployment = deploymentFromRow(r);
        return { ...deployment, activationBlockers: deploymentActivationBlockers(deployment) };
      });
      return res.json({ deployments });
    } catch (err) { return res.status(500).json({ error: errorMessage(err) }); }
  });

  router.post('/deployments', async (req, res) => {
    try {
      const deployment = normalizeManagedDeployment({ ...(req.body ?? {}), id: randomUUID() });
      if (deployment.status === 'active' && deploymentActivationBlockers(deployment).length > 0) {
        return res.status(409).json({ error: 'Deployment surface incomplete', activationBlockers: deploymentActivationBlockers(deployment) });
      }
      await db.execute(sql`
        INSERT INTO managed_deployments
          (id, name, objective, owner, target, approved_channels, handoff_criteria,
           daily_cost_limit_micros, monthly_cost_limit_micros, status, owner_approval_required_for)
        VALUES (${deployment.id}, ${deployment.name}, ${deployment.objective}, ${deployment.owner},
                ${deployment.target}, ${JSON.stringify(deployment.approvedChannels)}::jsonb,
                ${deployment.handoffCriteria}, ${deployment.dailyCostLimitMicros},
                ${deployment.monthlyCostLimitMicros}, ${deployment.status},
                ${JSON.stringify(deployment.ownerApprovalRequiredFor)}::jsonb)
      `);
      return res.status(201).json({ deployment, activationBlockers: deploymentActivationBlockers(deployment) });
    } catch (err) { return res.status(400).json({ error: errorMessage(err) }); }
  });

  // Event trigger decision with replay/duplicate/opt-out/recovery checks.
  // Records the decision in the dedupe ledger; sends nothing itself.
  router.post('/deployments/:id/trigger', async (req, res) => {
    try {
      const depResult = await db.execute(sql`SELECT * FROM managed_deployments WHERE id = ${String(req.params.id)} LIMIT 1`);
      const row = rowsOf<Record<string, unknown>>(depResult)[0];
      if (!row) return res.status(404).json({ error: 'Deployment not found' });
      const deployment = deploymentFromRow(row);
      const eventId = String(req.body?.eventId ?? '').trim().slice(0, 200);
      if (!eventId) return res.status(400).json({ error: 'eventId is required (dedupe key)' });
      const channelRaw = String(req.body?.channel ?? 'email');
      if (!['email', 'sms', 'phone', 'webinar', 'chat'].includes(channelRaw)) {
        return res.status(400).json({ error: 'channel must be email|sms|phone|webinar|chat' });
      }
      const channel = channelRaw as DeploymentChannel;
      const contactId = req.body?.contactId ? String(req.body.contactId).slice(0, 120) : null;
      // A deferred (recovery) row does not consume the dedupe key: the
      // replay after recovery must be decided fresh, not read as duplicate.
      const seenResult = await db.execute(sql`
        SELECT event_id FROM deployment_trigger_events
        WHERE event_id = ${eventId} AND decision <> 'defer_recovery' LIMIT 1
      `);
      const optedOut = new Set<string>();
      if (contactId) {
        // Fail closed: if the opt-out lookup cannot be proven (bad contact
        // id shape, query error), the trigger stops instead of processing.
        // The previous .catch(() => []) silently ignored opt-outs.
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(contactId)) {
          return res.json({
            decision: { action: 'stop_opt_out', reason: 'Contact id is not a CRM uuid; opt-out cannot be verified (fail closed)' },
            sendsNothing: true,
          });
        }
        let supResult;
        try {
          supResult = await db.execute(sql`
            SELECT channel FROM suppressions
            WHERE contact_id = ${contactId}::uuid AND channel IN (${channel}, 'all') AND lifted_at IS NULL
            LIMIT 1
          `);
        } catch {
          return res.json({
            decision: { action: 'stop_opt_out', reason: 'Opt-out lookup failed; stopping fail-closed' },
            sendsNothing: true,
          });
        }
        for (const row of rowsOf<{ channel: string }>(supResult)) {
          optedOut.add(`${contactId}:${row.channel}`);
        }
      }
      const decision = decideTrigger({
        deployment,
        event: { eventId, deploymentId: deployment.id, channel, kind: String(req.body?.kind ?? 'event').slice(0, 80), contactId, occurredAt: new Date().toISOString() },
        alreadyProcessedEventIds: new Set(rowsOf<{ event_id: string }>(seenResult).map((r) => r.event_id)),
        optedOutContactChannels: optedOut,
        systemRecovering: req.body?.systemRecovering === true,
      });
      if (decision.action !== 'skip_duplicate') {
        // Upsert: a prior defer_recovery row is replaced by the terminal
        // decision; a terminal row is never overwritten by a replay.
        await db.execute(sql`
          INSERT INTO deployment_trigger_events (id, event_id, deployment_id, channel, kind, contact_id, decision, reason, occurred_at)
          VALUES (${randomUUID()}, ${eventId}, ${deployment.id}, ${channel}, ${String(req.body?.kind ?? 'event').slice(0, 80)},
                  ${contactId}, ${decision.action}, ${decision.reason}, now())
          ON CONFLICT (event_id) DO UPDATE SET
            decision = EXCLUDED.decision, reason = EXCLUDED.reason, occurred_at = EXCLUDED.occurred_at
          WHERE deployment_trigger_events.decision = 'defer_recovery'
        `);
      }
      return res.json({ decision, consumesEvent: triggerDecisionConsumesEvent(decision), sendsNothing: true });
    } catch (err) { return res.status(500).json({ error: errorMessage(err) }); }
  });

  // Scheduler last successful run + next due (existing scheduled_jobs).
  router.get('/scheduler', async (_req, res) => {
    try {
      const result = await db.execute(sql`
        SELECT id, name, job_type, status, last_run_at, next_run_at, error
        FROM scheduled_jobs ORDER BY next_run_at ASC NULLS LAST LIMIT 200
      `);
      const jobs = rowsOf<Record<string, unknown>>(result).map((r) => ({
        id: String(r.id), name: String(r.name),
        kind: 'other' as const,
        lastSuccessfulRunAt: r.last_run_at ? new Date(r.last_run_at as string).toISOString() : null,
        lastRunOutcome: r.error ? String(r.error).slice(0, 200) : null,
        nextDueAt: r.next_run_at ? new Date(r.next_run_at as string).toISOString() : null,
        status: String(r.status ?? 'active'),
      }));
      return res.json({ jobs: schedulerSurface(jobs) });
    } catch (err) { return res.status(500).json({ error: errorMessage(err) }); }
  });

  // Progression with source + drill-down; projected vs verified distinct.
  // Caller supplies facts from CRM/reporting; nothing is invented here.
  router.post('/progression', async (req, res) => {
    const facts = (Array.isArray(req.body?.facts) ? req.body.facts : []) as ProgressionFact[];
    return res.json({ stages: summarizeProgression(facts.slice(0, 5000)) });
  });

  return router;
}
