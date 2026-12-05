import crypto from 'crypto';
import { Router } from 'express';
import { desc, eq, gte } from 'drizzle-orm';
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
  scorePracticePitch,
  summarizeAgentOutputs,
  tierForRole,
  validateDelegation,
  zeroOutputTasks,
  type AgentRunOutput,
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
      const id = crypto.randomUUID();
      await db.insert(agentRunOutputs).values({
        id,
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
      });
      const assessment = assessRunOutput({ ...output, costRoute: route });
      return res.status(201).json({ id, assessment, confirmed: assessment.hasOutput ? 'Output recorded.' : `Recorded and flagged zero-output: ${assessment.reason}.` });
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
      if (!result.ok) return res.status(400).json({ error: result.error });
      const id = crypto.randomUUID();
      await db.insert(practicePitchRuns).values({
        id,
        leadId: lead.id,
        companyName: lead.companyName,
        status: 'planned',
        plan: result.plan as unknown as Record<string, unknown>,
      });
      return res.json({ runId: id, plan: result.plan, dialEndpoint: `/sales-ops/rehearsal/lead/${lead.id}` });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  router.post('/practice-pitch/:runId/scorecard', async (req, res) => {
    try {
      const [row] = await db.select().from(practicePitchRuns).where(eq(practicePitchRuns.id, req.params.runId)).limit(1);
      if (!row) return res.status(404).json({ error: 'Practice pitch run not found' });
      const scores = (req.body?.scores ?? {}) as Record<string, number>;
      const scored = scorePracticePitch(scores);
      await db.update(practicePitchRuns)
        .set({ status: 'scored', scorecard: { scores, ...scored }, callRef: typeof req.body?.callRef === 'string' ? req.body.callRef : row.callRef, updatedAt: new Date() })
        .where(eq(practicePitchRuns.id, req.params.runId));
      return res.json({ runId: row.id, ...scored, confirmed: `Scorecard saved: ${scored.total}/${scored.max}, ${scored.verdict}.` });
    } catch (err) {
      return res.status(500).json({ error: errorMessage(err) });
    }
  });

  return router;
}
