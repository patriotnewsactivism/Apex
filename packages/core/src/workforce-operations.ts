// Managed workforce day-to-day (Manual Phase 4) — pure logic.
//
// Existing pieces this builds on: workforce accountability (per-run outputs,
// module budgets), reporting funnel, scheduler (scheduled_jobs with
// last/next run), newsroom drip + CRM sequences, send safeguard. This module
// adds the deployment surface the manual requires — objective, owner,
// target, approved channels, handoff criteria, cost limits — plus event
// trigger decisions (replay / duplicate / opt-out / recovery), scheduler
// last/next-run surfacing, and the researched -> qualified -> meeting ->
// opportunity -> revenue progression with source + drill-down, keeping
// projected and verified results distinct. Deterministic; routes persist.

export type DeploymentChannel = 'email' | 'sms' | 'phone' | 'webinar' | 'chat';

export interface ManagedDeployment {
  id: string;
  name: string;
  objective: string;
  owner: string;
  target: string;
  approvedChannels: DeploymentChannel[];
  handoffCriteria: string;
  /** Hard cost ceiling; paid work fails closed at the limit. */
  dailyCostLimitMicros: number;
  monthlyCostLimitMicros: number;
  status: 'draft' | 'active' | 'paused' | 'archived';
  /** High-impact changes/approvals stay with the business owner. */
  ownerApprovalRequiredFor: string[];
}

export function normalizeManagedDeployment(input: Partial<ManagedDeployment> & { name: string }): ManagedDeployment {
  const name = String(input.name ?? '').trim().slice(0, 180);
  if (name.length < 3) throw new Error('Deployment name is required');
  const channels = [...new Set((input.approvedChannels ?? []).filter((c): c is DeploymentChannel =>
    ['email', 'sms', 'phone', 'webinar', 'chat'].includes(c)))];
  return {
    id: String(input.id ?? '').trim().slice(0, 120),
    name,
    objective: String(input.objective ?? '').trim().slice(0, 1000),
    owner: String(input.owner ?? '').trim().slice(0, 180),
    target: String(input.target ?? '').trim().slice(0, 1000),
    approvedChannels: channels,
    handoffCriteria: String(input.handoffCriteria ?? '').trim().slice(0, 1000),
    dailyCostLimitMicros: Math.max(0, Math.floor(Number(input.dailyCostLimitMicros) || 0)),
    monthlyCostLimitMicros: Math.max(0, Math.floor(Number(input.monthlyCostLimitMicros) || 0)),
    status: (['draft', 'active', 'paused', 'archived'] as const).includes(input.status as never) ? input.status! : 'draft',
    ownerApprovalRequiredFor: (input.ownerApprovalRequiredFor ?? ['outbound_send', 'cost_limit_change', 'channel_change'])
      .map((s) => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 20),
  };
}

/** A deployment may go active only when the manual's surface is complete. */
export function deploymentActivationBlockers(d: ManagedDeployment): string[] {
  const blockers: string[] = [];
  if (!d.objective) blockers.push('Objective is not set');
  if (!d.owner) blockers.push('Owner is not set');
  if (!d.target) blockers.push('Target is not set');
  if (d.approvedChannels.length === 0) blockers.push('No approved channels');
  if (!d.handoffCriteria) blockers.push('Handoff criteria are not set');
  if (d.dailyCostLimitMicros <= 0 && d.monthlyCostLimitMicros <= 0) blockers.push('No cost limit set');
  return blockers;
}

export function evaluateDeploymentCost(input: {
  deployment: ManagedDeployment;
  spentTodayMicros: number;
  spentThisMonthMicros: number;
  nextActionCostMicros: number;
}): { allowed: boolean; reason: string } {
  const { deployment: d } = input;
  if (d.status !== 'active') return { allowed: false, reason: `Deployment is ${d.status}` };
  if (d.dailyCostLimitMicros > 0 && input.spentTodayMicros + input.nextActionCostMicros > d.dailyCostLimitMicros) {
    return { allowed: false, reason: 'Daily cost limit would be exceeded (fail closed)' };
  }
  if (d.monthlyCostLimitMicros > 0 && input.spentThisMonthMicros + input.nextActionCostMicros > d.monthlyCostLimitMicros) {
    return { allowed: false, reason: 'Monthly cost limit would be exceeded (fail closed)' };
  }
  return { allowed: true, reason: 'Within cost limits' };
}

// ── Event triggers: replay / duplicate / opt-out / recovery ──────────────────

export interface TriggerEvent {
  /** Provider/source event id — the dedupe key. */
  eventId: string;
  deploymentId: string;
  channel: DeploymentChannel;
  kind: string;
  contactId: string | null;
  occurredAt: string;
}

export type TriggerDecision =
  | { action: 'process'; reason: string }
  | { action: 'skip_duplicate'; reason: string }
  | { action: 'stop_opt_out'; reason: string }
  | { action: 'skip_inactive_deployment'; reason: string }
  | { action: 'skip_unapproved_channel'; reason: string }
  | { action: 'defer_recovery'; reason: string; retryAfter: string };

/**
 * Decisions that consume the event's dedupe key. `defer_recovery` is NOT
 * terminal: the event must be re-decided after recovery, so a deferred
 * ledger row must never make the replay read as a duplicate.
 */
export function triggerDecisionConsumesEvent(decision: TriggerDecision): boolean {
  return decision.action !== 'defer_recovery';
}

/**
 * Time-sensitive work triggers from the event that created it. A replayed
 * event id is a duplicate and writes nothing twice; opt-out stops the
 * channel for that contact; events arriving during downtime are deferred
 * for recovery rather than dropped or double-processed.
 */
export function decideTrigger(input: {
  deployment: ManagedDeployment;
  event: TriggerEvent;
  alreadyProcessedEventIds: ReadonlySet<string>;
  optedOutContactChannels: ReadonlySet<string>; // `${contactId}:${channel}`
  systemRecovering?: boolean;
  now?: Date;
}): TriggerDecision {
  const { deployment: d, event } = input;
  if (input.alreadyProcessedEventIds.has(event.eventId)) {
    return { action: 'skip_duplicate', reason: `Event ${event.eventId} already processed (replay)` };
  }
  // Opt-out outranks every other gate (except an already-recorded replay):
  // a stopped contact stays stopped even on an unapproved channel or a
  // paused deployment. An `:all` suppression stops every channel.
  if (event.contactId && (
    input.optedOutContactChannels.has(`${event.contactId}:${event.channel}`) ||
    input.optedOutContactChannels.has(`${event.contactId}:all`)
  )) {
    return { action: 'stop_opt_out', reason: 'Contact opted out on this channel' };
  }
  if (d.status !== 'active') {
    return { action: 'skip_inactive_deployment', reason: `Deployment is ${d.status}, not active` };
  }
  if (!d.approvedChannels.includes(event.channel)) {
    return { action: 'skip_unapproved_channel', reason: `Channel ${event.channel} is not approved for this deployment` };
  }
  if (input.systemRecovering) {
    const retryAfter = new Date((input.now ?? new Date()).getTime() + 5 * 60_000).toISOString();
    return { action: 'defer_recovery', reason: 'System recovering after downtime; event deferred, not dropped', retryAfter };
  }
  return { action: 'process', reason: 'New event on an approved channel' };
}

// ── Scheduler surface: last successful run + next due ────────────────────────

export interface SchedulerJobFact {
  id: string;
  name: string;
  kind: 'research_batch' | 'follow_up_eligibility' | 'reconciliation' | 'retry' | 'summary' | 'other';
  lastSuccessfulRunAt: string | null;
  lastRunOutcome: string | null;
  nextDueAt: string | null;
  status: string;
}

export function schedulerSurface(jobs: SchedulerJobFact[], now = new Date()): Array<SchedulerJobFact & { overdue: boolean }> {
  return jobs.map((job) => ({
    ...job,
    overdue: Boolean(job.nextDueAt && job.status === 'active' && new Date(job.nextDueAt).getTime() < now.getTime()),
  }));
}

// ── Progression: researched -> qualified -> meeting -> opportunity -> revenue ─

export const PROGRESSION_STAGES = ['researched', 'qualified', 'meeting', 'opportunity', 'revenue'] as const;
export type ProgressionStage = (typeof PROGRESSION_STAGES)[number];

export interface ProgressionFact {
  accountId: string;
  stage: ProgressionStage;
  /** Where the count comes from — every count carries a source. */
  source: string;
  /** Drill-down reference (record id / route) for the operator. */
  drillDownRef: string;
  /** Verified outcome vs projection — never blended. */
  verified: boolean;
  revenueUsd?: number;
}

export interface ProgressionStageSummary {
  stage: ProgressionStage;
  verifiedCount: number;
  projectedCount: number;
  verifiedRevenueUsd: number;
  projectedRevenueUsd: number;
  sources: string[];
  drillDownRefs: string[];
}

export function summarizeProgression(facts: ProgressionFact[]): ProgressionStageSummary[] {
  return PROGRESSION_STAGES.map((stage) => {
    const inStage = facts.filter((f) => f.stage === stage);
    const verified = inStage.filter((f) => f.verified);
    const projected = inStage.filter((f) => !f.verified);
    const revenue = (list: ProgressionFact[]) =>
      Math.round(list.reduce((sum, f) => sum + Math.max(0, Number(f.revenueUsd) || 0), 0) * 100) / 100;
    return {
      stage,
      verifiedCount: verified.length,
      projectedCount: projected.length,
      verifiedRevenueUsd: revenue(verified),
      projectedRevenueUsd: revenue(projected),
      sources: [...new Set(inStage.map((f) => f.source).filter(Boolean))],
      drillDownRefs: inStage.map((f) => f.drillDownRef).filter(Boolean).slice(0, 100),
    };
  });
}
