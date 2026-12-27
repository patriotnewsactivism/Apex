import { describe, expect, it } from 'vitest';
import {
  assessRunOutput,
  buildActivityFeed,
  buildPracticePitchPlan,
  canCompleteDelegation,
  classifyCostRoute,
  evaluateModuleBudget,
  practicePitchDestinationAllowed,
  scorePracticePitch,
  summarizeAgentOutputs,
  tierForRole,
  validateDelegation,
  zeroOutputBackoff,
  zeroOutputTasks,
} from '@workspace/core';

describe('cost route classification', () => {
  it('free pools first, BYOK free, metered last', () => {
    expect(classifyCostRoute('openrouter-nemotron-super', 'nvidia/nemotron-3-super-120b-a12b:free')).toBe('free');
    expect(classifyCostRoute('groq-gpt-oss-120b-byok', 'openai/gpt-oss-120b')).toBe('byok');
    expect(classifyCostRoute('gemini-3-8-flash-byok', 'gemini-3.8-flash')).toBe('byok');
    expect(classifyCostRoute('qwen-dashscope-byok', 'qwen3.8-flash')).toBe('paid');
    expect(classifyCostRoute(null, null)).toBe('none');
  });
});

describe('run accountability', () => {
  it('artifact or metric counts; claims without refs are flagged', () => {
    expect(assessRunOutput({ agentId: 'a', artifactType: 'pull_request', artifactRef: 'PR #1' }).hasOutput).toBe(true);
    expect(assessRunOutput({ agentId: 'a', metricName: 'leads_qualified', metricValue: 3 }).hasOutput).toBe(true);
    const claim = assessRunOutput({ agentId: 'a', artifactType: 'report' });
    expect(claim.zeroOutput).toBe(true);
    expect(claim.reason).toContain('without a reference');
    expect(assessRunOutput({ agentId: 'a' }).zeroOutput).toBe(true);
  });

  it('finished tasks with no output are listed with reason', () => {
    const zero = zeroOutputTasks(
      [
        { id: 't1', title: 'Did thing', status: 'done', assignedAgentId: 'a' },
        { id: 't2', title: 'Shipped', status: 'done', assignedAgentId: 'a', resultArtifacts: ['s3://x'] },
        { id: 't3', title: 'Covered', status: 'done', assignedAgentId: 'a' },
        { id: 't4', title: 'Running', status: 'in_progress', assignedAgentId: 'a' },
      ],
      [{ agentId: 'a', taskId: 't3', artifactType: 'commit', artifactRef: 'abc' }],
    );
    expect(zero.map((z) => z.task.id)).toEqual(['t1']);
    expect(zero[0].reason).toContain('no artifact');
  });

  it('summary counts real artifacts, burn, and auto-pause', () => {
    const now = new Date().toISOString();
    const [summary] = summarizeAgentOutputs([
      { agentId: 'research', artifactType: 'lead_qualified', artifactRef: 'lead-1', costRoute: 'free', createdAt: now },
      { agentId: 'research', artifactType: 'lead_qualified', artifactRef: 'lead-2', costRoute: 'paid', costMicros: 500_000, createdAt: now },
    ]);
    expect(summary.outputs).toBe(2);
    expect(summary.counters.lead_qualified).toBe(2);
    expect(summary.paidCostMicros).toBe(500_000);
    expect(summary.outputPerDollar).toBe(4);

    const [idle] = summarizeAgentOutputs([
      { agentId: 'idle', createdAt: '2026-12-05T03:00:00Z' },
      { agentId: 'idle', createdAt: '2026-12-05T02:00:00Z' },
      { agentId: 'idle', createdAt: '2026-12-05T01:00:00Z' },
    ]);
    expect(idle.consecutiveZero).toBe(3);
    expect(idle.paused).toBe(true);
    expect(zeroOutputBackoff(2).paused).toBe(false);
    expect(zeroOutputBackoff(5).pauseMinutes).toBe(60);
  });
});

describe('module budget', () => {
  it('paid fails closed; free and BYOK always allowed', () => {
    expect(evaluateModuleBudget({ route: 'free', spentMicrosToday: 999, dailyCapMicros: 0 }).allowed).toBe(true);
    expect(evaluateModuleBudget({ route: 'byok', spentMicrosToday: 999, dailyCapMicros: null }).allowed).toBe(true);
    expect(evaluateModuleBudget({ route: 'paid', spentMicrosToday: 0, dailyCapMicros: null }).allowed).toBe(false);
    expect(evaluateModuleBudget({ route: 'paid', spentMicrosToday: 900, dailyCapMicros: 1000, estimatedCostMicros: 200 }).allowed).toBe(false);
    expect(evaluateModuleBudget({ route: 'paid', spentMicrosToday: 100, dailyCapMicros: 1000, estimatedCostMicros: 200 }).allowed).toBe(true);
  });
});

describe('delegation', () => {
  it('requires acceptance check and evidence to complete', () => {
    expect(validateDelegation({ fromAgentId: 'ceo', toAgentId: 'cto', acceptanceCheck: 'PR merged and health green' }).ok).toBe(true);
    expect(validateDelegation({ fromAgentId: 'ceo', toAgentId: 'ceo', acceptanceCheck: 'PR merged' }).ok).toBe(false);
    expect(validateDelegation({ fromAgentId: 'ceo', toAgentId: 'cto', acceptanceCheck: '' }).ok).toBe(false);
    const d = { fromAgentId: 'ceo', toAgentId: 'cto', acceptanceCheck: 'PR merged and health green', status: 'open' };
    expect(canCompleteDelegation(d, null).ok).toBe(false);
    expect(canCompleteDelegation(d, 'PR #419').ok).toBe(true);
    expect(canCompleteDelegation({ ...d, status: 'completed' }, 'PR #419').ok).toBe(false);
  });
});

describe('tiers and activity', () => {
  it('maps roles to tiers and writes human headlines', () => {
    expect(tierForRole('CEO')).toBe(0);
    expect(tierForRole('CTO')).toBe(1);
    expect(tierForRole('LEAD_DEV')).toBe(2);
    expect(tierForRole('RESEARCH')).toBe(3);
    expect(tierForRole('RESEARCH', 1)).toBe(1);
    const feed = buildActivityFeed([
      { agentId: 'sales', artifactType: 'deal_created', artifactRef: 'deal-9', objective: 'Graduate lead', costRoute: 'free', createdAt: '2026-12-05T10:00:00Z' },
      { agentId: 'sales', objective: 'Research segment', createdAt: '2026-12-05T09:00:00Z' },
    ]);
    expect(feed[0].headline).toContain('produced deal created');
    expect(feed[1].kind).toBe('zero_output');
  });

  it('says a failed run failed, and why, instead of calling it zero-output', () => {
    const [item] = buildActivityFeed([
      {
        agentId: 'apex-ceo-001', objective: 'Process Goal', outcome: 'failed', createdAt: '2026-12-24T23:50:00Z',
        detail: { error: 'All LLM providers failed or were unavailable. groq: HTTP 429' },
      },
    ]);
    expect(item.headline).toBe('apex-ceo-001 run failed');
    expect(item.detail).toBe('Process Goal · no AI provider could answer');
  });
});

describe('practice pitch guardrails', () => {
  const lead = {
    id: 'lead-1',
    companyName: 'Acme Plumbing',
    decisionMakerName: 'Jane',
    industry: 'plumbing',
    city: 'Houston',
    outreachAngle: 'answer every after-hours call',
    contactPhone: '+17135550199',
  };

  it('plan simulates the exact campaign to the operator phone only', () => {
    const result = buildPracticePitchPlan(lead, true);
    expect(result.ok).toBe(true);
    expect(result.plan?.destination).toBe('operator_rehearsal_phone');
    expect(result.plan?.autoDial).toBe(false);
    expect(result.plan?.requiresExplicitClick).toBe(true);
    expect(result.plan?.simulation.openingLine).toContain('Acme Plumbing');
    expect(result.plan?.simulation.openingLine).toContain('Jane');
    expect(JSON.stringify(result.plan)).not.toContain('7135550199');
  });

  it('refuses without a saved operator phone and rejects prospect destinations', () => {
    expect(buildPracticePitchPlan(lead, false).ok).toBe(false);
    expect(practicePitchDestinationAllowed('+17135550199', '+18325550100')).toBe(false);
    expect(practicePitchDestinationAllowed('832-555-0100', '+18325550100')).toBe(true);
    expect(practicePitchDestinationAllowed('+18325550100', null)).toBe(false);
  });

  it('scorecard totals and verdicts', () => {
    expect(scorePracticePitch({ opening: 2, angle: 2, qualifying: 2, objections: 1, close: 1 })).toEqual({
      total: 8, max: 10, verdict: 'campaign-ready',
    });
    expect(scorePracticePitch({ opening: 5 }).total).toBe(2);
  });
});
