// Workforce accountability (overhaul Phase 5).
//
// Pure, deterministic logic: every agent run must produce an artifact or a
// metric, or it is flagged as zero-output with a reason. Cost routes are
// classified free / BYOK / paid so burn maps to output; paid spend fails
// closed at the module budget. Delegation completion requires evidence.
// Practice pitch plans are simulations for the operator's saved phone only.
//
// No LLM calls, no I/O: routes persist rows, this module judges them.

export type CostRoute = 'free' | 'byok' | 'paid' | 'none';

export const ARTIFACT_TYPES = [
  'lead_qualified',
  'lead_researched',
  'deal_created',
  'pull_request',
  'commit',
  'content_piece',
  'post_published',
  'article_drafted',
  'report',
  'document',
  'code_change',
  'campaign_staged',
  'webinar_run',
  'other',
] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

export interface AgentRunOutput {
  id?: string;
  taskId?: string | null;
  agentId: string;
  module?: string | null;
  objective?: string | null;
  artifactType?: string | null;
  artifactRef?: string | null;
  metricName?: string | null;
  metricValue?: number | null;
  costRoute?: string | null;
  provider?: string | null;
  model?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  costMicros?: number | null;
  outcome?: string | null;
  detail?: Record<string, unknown> | null;
  createdAt?: string | Date | null;
}

export interface AgentTaskLike {
  id: string;
  title?: string | null;
  status?: string | null;
  assignedAgentId?: string | null;
  result?: string | null;
  resultArtifacts?: string[] | null;
  completedAt?: string | Date | null;
  createdAt?: string | Date | null;
}

/** Classify a provider/model into the cost route it actually burns. */
export function classifyCostRoute(provider?: string | null, model?: string | null): CostRoute {
  const p = (provider ?? '').toLowerCase();
  const m = (model ?? '').toLowerCase();
  if (!p && !m) return 'none';
  if (m.endsWith(':free') || p.includes('free') || p === 'openrouter-free-router') return 'free';
  if (p.includes('byok')) {
    // BYOK free pools (Groq/Gemini free tier) vs metered BYOK (Qwen PAYG).
    if (p.includes('groq') || p.includes('gemini')) return 'byok';
    return 'paid';
  }
  if (p.includes('openrouter')) return 'free';
  if (p.includes('qwen') || p.includes('dashscope') || p.includes('flashx')) return 'paid';
  return 'paid';
}

export function normalizeCostRoute(raw?: string | null, provider?: string | null, model?: string | null): CostRoute {
  const r = (raw ?? '').toLowerCase();
  if (r === 'free' || r === 'byok' || r === 'paid' || r === 'none') return r;
  return classifyCostRoute(provider, model);
}

export interface RunAssessment {
  hasOutput: boolean;
  zeroOutput: boolean;
  reason: string | null;
  costRoute: CostRoute;
  costMicros: number;
  outputPerDollar: number | null;
}

export function assessRunOutput(output: AgentRunOutput): RunAssessment {
  const hasArtifact = Boolean(output.artifactType && output.artifactRef);
  const hasMetric = Boolean(output.metricName && typeof output.metricValue === 'number' && output.metricValue !== 0);
  const hasOutput = hasArtifact || hasMetric;
  const costMicros = Math.max(0, output.costMicros ?? 0);
  return {
    hasOutput,
    zeroOutput: !hasOutput,
    reason: hasOutput
      ? null
      : output.artifactType && !output.artifactRef
        ? 'artifact claimed without a reference'
        : 'run produced no artifact or metric',
    costRoute: normalizeCostRoute(output.costRoute, output.provider, output.model),
    costMicros,
    outputPerDollar: hasOutput && costMicros > 0 ? 1_000_000 / costMicros : null,
  };
}

/** A finished task with no output row and no result artifacts is zero-output. */
export function zeroOutputTasks(tasks: AgentTaskLike[], outputs: AgentRunOutput[]): Array<{ task: AgentTaskLike; reason: string }> {
  const covered = new Set(outputs.filter((o) => assessRunOutput(o).hasOutput && o.taskId).map((o) => o.taskId as string));
  const out: Array<{ task: AgentTaskLike; reason: string }> = [];
  for (const task of tasks) {
    if (task.status !== 'done' && task.status !== 'failed') continue;
    if (covered.has(task.id)) continue;
    if (task.resultArtifacts && task.resultArtifacts.length > 0) continue;
    out.push({
      task,
      reason: task.status === 'failed' ? 'task failed with no artifact' : 'task completed with no artifact or metric recorded',
    });
  }
  return out;
}

export interface ModuleBudgetDecision {
  allowed: boolean;
  route: CostRoute;
  reason: string;
  remainingMicros: number | null;
}

/**
 * Per-module daily budget. Free/BYOK routes always allowed (they burn no
 * paid budget); paid fails closed at the cap. A cap of 0 means no paid
 * spend for that module at all.
 */
export function evaluateModuleBudget(input: {
  route: CostRoute;
  spentMicrosToday: number;
  dailyCapMicros: number | null;
  estimatedCostMicros?: number;
}): ModuleBudgetDecision {
  const { route, spentMicrosToday, dailyCapMicros } = input;
  const estimate = Math.max(0, input.estimatedCostMicros ?? 0);
  if (route !== 'paid') {
    return { allowed: true, route, reason: `${route} route burns no paid budget`, remainingMicros: dailyCapMicros == null ? null : Math.max(0, dailyCapMicros - spentMicrosToday) };
  }
  if (dailyCapMicros == null) {
    return { allowed: false, route, reason: 'no paid budget configured for module (fail closed)', remainingMicros: 0 };
  }
  const remaining = dailyCapMicros - spentMicrosToday;
  if (remaining <= 0 || estimate > remaining) {
    return { allowed: false, route, reason: 'module daily paid budget exhausted (fail closed)', remainingMicros: Math.max(0, remaining) };
  }
  return { allowed: true, route, reason: 'within module daily paid budget', remainingMicros: remaining - estimate };
}

/** Consecutive zero-output runs pause the agent with exponential backoff. */
export function zeroOutputBackoff(consecutiveZeroRuns: number): { paused: boolean; pauseMinutes: number; reason: string } {
  if (consecutiveZeroRuns < 3) {
    return { paused: false, pauseMinutes: 0, reason: consecutiveZeroRuns === 0 ? 'producing output' : `${consecutiveZeroRuns} zero-output run(s), watching` };
  }
  const pauseMinutes = Math.min(24 * 60, 15 * 2 ** (consecutiveZeroRuns - 3));
  return { paused: true, pauseMinutes, reason: `${consecutiveZeroRuns} consecutive zero-output runs; auto-paused instead of burning` };
}

export function consecutiveZeroRuns(outputsNewestFirst: AgentRunOutput[]): number {
  let count = 0;
  for (const output of outputsNewestFirst) {
    if (assessRunOutput(output).zeroOutput) count += 1;
    else break;
  }
  return count;
}

// ─── Delegation ──────────────────────────────────────────────────────────────

export interface DelegationLike {
  id?: string;
  parentTaskId?: string | null;
  childTaskId?: string | null;
  fromAgentId: string;
  toAgentId: string;
  acceptanceCheck?: string | null;
  status?: string | null;
  evidenceRef?: string | null;
}

export function validateDelegation(d: DelegationLike): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!d.fromAgentId) errors.push('fromAgentId required');
  if (!d.toAgentId) errors.push('toAgentId required');
  if (d.fromAgentId && d.fromAgentId === d.toAgentId) errors.push('an agent cannot delegate to itself');
  if (!d.acceptanceCheck || d.acceptanceCheck.trim().length < 8) errors.push('acceptance check required (what evidence proves done)');
  if (d.parentTaskId && d.childTaskId && d.parentTaskId === d.childTaskId) errors.push('child task cannot be its own parent');
  return { ok: errors.length === 0, errors };
}

/** Delegation is not completion: closing requires artifact evidence. */
export function canCompleteDelegation(d: DelegationLike, evidenceRef?: string | null): { ok: boolean; reason: string } {
  if (d.status === 'completed') return { ok: false, reason: 'already completed' };
  if (d.status === 'cancelled') return { ok: false, reason: 'cancelled delegations cannot complete' };
  const evidence = (evidenceRef ?? d.evidenceRef ?? '').trim();
  if (!evidence) return { ok: false, reason: 'completion requires artifact evidence, not a claim' };
  return { ok: true, reason: 'evidence recorded' };
}

// ─── Workforce summary ───────────────────────────────────────────────────────

export interface AgentSummary {
  agentId: string;
  runs: number;
  outputs: number;
  zeroOutputRuns: number;
  consecutiveZero: number;
  paused: boolean;
  pauseMinutes: number;
  costMicros: number;
  paidCostMicros: number;
  tokens: number;
  counters: Record<string, number>;
  lastOutputAt: string | null;
  lastArtifact: string | null;
  outputPerDollar: number | null;
}

export function summarizeAgentOutputs(outputs: AgentRunOutput[]): AgentSummary[] {
  const byAgent = new Map<string, AgentRunOutput[]>();
  for (const output of outputs) {
    const list = byAgent.get(output.agentId) ?? [];
    list.push(output);
    byAgent.set(output.agentId, list);
  }
  const summaries: AgentSummary[] = [];
  for (const [agentId, list] of byAgent) {
    const sorted = [...list].sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
    let outputsCount = 0;
    let zero = 0;
    let cost = 0;
    let paid = 0;
    let tokens = 0;
    const counters: Record<string, number> = {};
    let lastOutputAt: string | null = null;
    let lastArtifact: string | null = null;
    for (const output of sorted) {
      const assessment = assessRunOutput(output);
      cost += assessment.costMicros;
      if (assessment.costRoute === 'paid') paid += assessment.costMicros;
      tokens += (output.tokensIn ?? 0) + (output.tokensOut ?? 0);
      if (assessment.hasOutput) {
        outputsCount += 1;
        if (output.artifactType) counters[output.artifactType] = (counters[output.artifactType] ?? 0) + 1;
        if (!lastOutputAt && output.createdAt) lastOutputAt = new Date(output.createdAt).toISOString();
        if (!lastArtifact && output.artifactRef) lastArtifact = output.artifactRef;
      } else {
        zero += 1;
      }
    }
    const consecutive = consecutiveZeroRuns(sorted);
    const backoff = zeroOutputBackoff(consecutive);
    summaries.push({
      agentId,
      runs: list.length,
      outputs: outputsCount,
      zeroOutputRuns: zero,
      consecutiveZero: consecutive,
      paused: backoff.paused,
      pauseMinutes: backoff.pauseMinutes,
      costMicros: cost,
      paidCostMicros: paid,
      tokens,
      counters,
      lastOutputAt,
      lastArtifact,
      outputPerDollar: paid > 0 && outputsCount > 0 ? outputsCount / (paid / 1_000_000) : null,
    });
  }
  return summaries.sort((a, b) => b.outputs - a.outputs || a.agentId.localeCompare(b.agentId));
}

function timeOf(value?: string | Date | null): number {
  if (!value) return 0;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** Org tier from role: 0 CEO, 1 CTO/COO, 2 leads, 3 specialists. */
export function tierForRole(role?: string | null, storedTier?: number | null): number {
  if (typeof storedTier === 'number' && storedTier >= 0 && storedTier <= 3) return storedTier;
  const r = (role ?? '').toUpperCase();
  if (r === 'CEO') return 0;
  if (r === 'CTO' || r === 'COO') return 1;
  if (r.includes('LEAD') || r.includes('DIRECTOR') || r.includes('MANAGER')) return 2;
  return 3;
}

export const TIER_LABELS = ['CEO', 'CTO / COO', 'Leads', 'Specialists'] as const;

// ─── Activity feed ───────────────────────────────────────────────────────────

export interface ActivityItem {
  at: string;
  agentId: string;
  headline: string;
  detail: string;
  kind: 'output' | 'zero_output' | 'delegation';
}

function failureSummary(output: AgentRunOutput): string {
  const error = typeof output.detail?.error === 'string' ? output.detail.error : '';
  const why = /All LLM providers failed/i.test(error)
    ? 'no AI provider could answer'
    : error.split('\n')[0]!.slice(0, 120) || 'no reason recorded';
  return output.outcome === 'failed_retry_scheduled' ? `${why}, will retry` : why;
}

export function buildActivityFeed(outputs: AgentRunOutput[], limit = 50): ActivityItem[] {
  const items: ActivityItem[] = outputs.map((output) => {
    const assessment = assessRunOutput(output);
    const at = output.createdAt ? new Date(output.createdAt).toISOString() : new Date(0).toISOString();
    if (assessment.hasOutput) {
      const what = output.artifactType ? output.artifactType.replace(/_/g, ' ') : `${output.metricName}: ${output.metricValue}`;
      return {
        at,
        agentId: output.agentId,
        kind: 'output' as const,
        headline: `${output.agentId} produced ${what}`,
        detail: [output.objective, output.artifactRef, assessment.costRoute !== 'none' ? `${assessment.costRoute} route` : null]
          .filter(Boolean)
          .join(' · '),
      };
    }
    const failed = output.outcome === 'failed' || output.outcome === 'failed_retry_scheduled';
    return {
      at,
      agentId: output.agentId,
      kind: 'zero_output' as const,
      // A run that failed is not the same news as one that finished with
      // nothing to show, and only one of them is the agent's doing.
      headline: failed ? `${output.agentId} run failed` : `${output.agentId} run flagged zero-output`,
      detail: [output.objective, failed ? failureSummary(output) : assessment.reason].filter(Boolean).join(' · '),
    };
  });
  return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, Math.max(1, limit));
}

// ─── Practice pitch ──────────────────────────────────────────────────────────

export interface PracticePitchLead {
  id: string;
  companyName: string;
  decisionMakerName?: string | null;
  industry?: string | null;
  city?: string | null;
  outreachAngle?: string | null;
  pipelineState?: string | null;
  contactPhone?: string | null;
}

export interface PracticePitchPlan {
  leadId: string;
  companyName: string;
  /** Always the operator's saved rehearsal phone, never the lead's number. */
  destination: 'operator_rehearsal_phone';
  simulation: {
    buyerName: string;
    companyName: string;
    industry: string;
    city: string;
    outreachAngle: string;
    openingLine: string;
    qualifyingQuestions: string[];
    objectionDrills: string[];
  };
  guardrails: string[];
  scorecard: Array<{ key: string; label: string }>;
  requiresExplicitClick: true;
  autoDial: false;
}

export function buildPracticePitchPlan(lead: PracticePitchLead, operatorPhoneSaved: boolean): { ok: boolean; error?: string; plan?: PracticePitchPlan } {
  if (!operatorPhoneSaved) {
    return { ok: false, error: 'Save your rehearsal phone in the Sales floor profile first.' };
  }
  const buyerName = lead.decisionMakerName?.trim() || 'there';
  const industry = lead.industry?.trim() || 'local service';
  const city = lead.city?.trim() || 'your area';
  const angle = lead.outreachAngle?.trim() || `help ${lead.companyName} stop losing ${industry} customers to slow follow-up`;
  return {
    ok: true,
    plan: {
      leadId: lead.id,
      companyName: lead.companyName,
      destination: 'operator_rehearsal_phone',
      simulation: {
        buyerName,
        companyName: lead.companyName,
        industry,
        city,
        outreachAngle: angle,
        openingLine: `Hi ${buyerName}, this is Marcus Cole with We The People News' business desk — calling about ${lead.companyName}. We help ${industry} businesses in ${city} ${angle}. Do you have two minutes?`,
        qualifyingQuestions: [
          'How are new inquiries handled today when nobody picks up?',
          'How fast does follow-up happen after a missed call or form fill?',
          'What would one extra booked job a week be worth?',
        ],
        objectionDrills: ['We already have someone answering phones.', 'Send me information first.', 'Now is not a good time.'],
      },
      guardrails: [
        'Dials only the operator saved rehearsal phone; the lead is never contacted.',
        'Explicit click is authorization for that one call; never auto-dials on page load.',
        'Immediate on-screen confirmation with live call status.',
        'Recording, transcript, and scorecard stored after the call.',
      ],
      scorecard: [
        { key: 'opening', label: 'Opening landed in first 15 seconds' },
        { key: 'angle', label: 'Outreach angle specific to this business' },
        { key: 'qualifying', label: 'Qualifying questions asked' },
        { key: 'objections', label: 'Objections handled without pressure' },
        { key: 'close', label: 'Clear next step offered' },
      ],
      requiresExplicitClick: true,
      autoDial: false,
    },
  };
}

/** Hard guardrail: a practice pitch may only ever target the operator phone. */
export function practicePitchDestinationAllowed(destinationPhone: string | null | undefined, operatorPhone: string | null | undefined): boolean {
  if (!destinationPhone || !operatorPhone) return false;
  const digits = (v: string) => v.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return digits(destinationPhone) === digits(operatorPhone) && digits(operatorPhone).length >= 10;
}

export const PRACTICE_PITCH_SCORECARD_KEYS = ['opening', 'angle', 'qualifying', 'objections', 'close'] as const;

/**
 * Simulation readiness check, run before any dial is even offered:
 * operator phone saved, plan targets only that phone, explicit click
 * required, no auto-dial, and the lead's number appears nowhere in the
 * plan. Pure — placing the call stays the existing rehearsal endpoint.
 */
export function validatePracticePitchReadiness(input: {
  lead: PracticePitchLead;
  operatorPhone: string | null | undefined;
  plan: PracticePitchPlan | null | undefined;
}): { ready: boolean; checks: Array<{ key: string; passed: boolean; detail: string }> } {
  const digits = (v: string) => v.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  const operatorSaved = Boolean(input.operatorPhone && digits(input.operatorPhone).length >= 10);
  const plan = input.plan ?? null;
  const leadDigits = input.lead.contactPhone ? digits(input.lead.contactPhone) : '';
  const planJson = plan ? JSON.stringify(plan) : '';
  const checks = [
    {
      key: 'operator_phone_saved',
      passed: operatorSaved,
      detail: operatorSaved ? 'operator rehearsal phone saved' : 'save the operator rehearsal phone first',
    },
    {
      key: 'destination_operator_only',
      passed: plan?.destination === 'operator_rehearsal_phone',
      detail: 'destination is the operator rehearsal phone, never the lead',
    },
    {
      key: 'explicit_click_required',
      passed: plan?.requiresExplicitClick === true,
      detail: 'one explicit click authorizes one call',
    },
    {
      key: 'no_auto_dial',
      passed: plan?.autoDial === false,
      detail: 'never auto-dials on page load or plan creation',
    },
    {
      key: 'lead_number_absent',
      passed: !leadDigits || !planJson.replace(/\D/g, '').includes(leadDigits),
      detail: 'lead phone number appears nowhere in the simulation plan',
    },
    {
      key: 'scorecard_present',
      passed: Boolean(plan && plan.scorecard.length === PRACTICE_PITCH_SCORECARD_KEYS.length),
      detail: 'scorecard covers opening, angle, qualifying, objections, close',
    },
  ];
  return { ready: checks.every((c) => c.passed), checks };
}

/**
 * Scorecard input validation: every key present, numeric, 0–2, no
 * unknown keys. scorePracticePitch clamps for display math; the route
 * rejects malformed input instead of silently recording a clamped lie.
 */
export function validatePracticePitchScores(
  scores: unknown,
): { ok: boolean; errors: string[]; scores: Record<string, number> } {
  const errors: string[] = [];
  const clean: Record<string, number> = {};
  if (!scores || typeof scores !== 'object' || Array.isArray(scores)) {
    return { ok: false, errors: ['scores object required'], scores: clean };
  }
  const record = scores as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(PRACTICE_PITCH_SCORECARD_KEYS as readonly string[]).includes(key)) {
      errors.push(`unknown scorecard key: ${key}`);
    }
  }
  for (const key of PRACTICE_PITCH_SCORECARD_KEYS) {
    const value = record[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`${key} score required (0-2)`);
    } else if (value < 0 || value > 2) {
      errors.push(`${key} score out of range (0-2)`);
    } else {
      clean[key] = value;
    }
  }
  return { ok: errors.length === 0, errors, scores: clean };
}

export function scorePracticePitch(scores: Record<string, number>): { total: number; max: number; verdict: string } {
  const keys = ['opening', 'angle', 'qualifying', 'objections', 'close'];
  let total = 0;
  for (const key of keys) {
    const value = scores[key];
    if (typeof value === 'number' && Number.isFinite(value)) total += Math.max(0, Math.min(2, value));
  }
  const max = keys.length * 2;
  const verdict = total >= 8 ? 'campaign-ready' : total >= 5 ? 'usable, tighten the weak spots' : 'rework before live calls';
  return { total, max, verdict };
}
