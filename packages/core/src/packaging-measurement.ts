// Webinar packaging measurement instrumentation (Manual Phase 5).
//
// Instrumentation ONLY: completion, qualified bookings, avatar/model cost,
// setup time, and support effort per track/deployment, so the packaging
// decision can be made from BuildMyBot usage and delivery costs. The
// decision itself is Matthew's; the proposed packaging below stays
// unpublished and this module never publishes or prices anything. Rates are
// null on zero denominators — no flattering zeros, no invented metrics.

export interface PackagingMeasurementFact {
  trackSlug: string;
  deploymentId: string | null;
  sessionsStarted: number;
  sessionsCompleted: number;
  qualifiedBookings: number;
  avatarCostMicros: number;
  modelCostMicros: number;
  setupMinutes: number;
  supportMinutes: number;
}

export interface PackagingMeasurementSummary {
  key: string;
  trackSlug: string;
  deploymentId: string | null;
  sessionsStarted: number;
  sessionsCompleted: number;
  completionRate: number | null;
  qualifiedBookings: number;
  qualifiedBookingRate: number | null;
  avatarCostMicros: number;
  modelCostMicros: number;
  deliveryCostMicros: number;
  setupMinutes: number;
  supportMinutes: number;
  costPerCompletedMicros: number | null;
  costPerQualifiedBookingMicros: number | null;
  supportMinutesPerCompleted: number | null;
}

const nonNeg = (n: number) => Math.max(0, Number(n) || 0);

/**
 * Validate one measurement fact before it is recorded. Inconsistent facts
 * (more completions than starts, more qualified bookings than completions,
 * negatives) would manufacture >100% rates, so they are rejected outright
 * rather than clamped into plausible-looking metrics.
 */
export function validatePackagingMeasurementFact(
  input: Partial<PackagingMeasurementFact>,
): PackagingMeasurementFact {
  const trackSlug = String(input.trackSlug ?? '').trim().slice(0, 120);
  if (!trackSlug) throw new Error('trackSlug is required');
  const int = (name: string, value: unknown): number => {
    const n = Number(value ?? 0);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
    return Math.floor(n);
  };
  const fact: PackagingMeasurementFact = {
    trackSlug,
    deploymentId: input.deploymentId ? String(input.deploymentId).trim().slice(0, 120) : null,
    sessionsStarted: int('sessionsStarted', input.sessionsStarted),
    sessionsCompleted: int('sessionsCompleted', input.sessionsCompleted),
    qualifiedBookings: int('qualifiedBookings', input.qualifiedBookings),
    avatarCostMicros: int('avatarCostMicros', input.avatarCostMicros),
    modelCostMicros: int('modelCostMicros', input.modelCostMicros),
    setupMinutes: int('setupMinutes', input.setupMinutes),
    supportMinutes: int('supportMinutes', input.supportMinutes),
  };
  if (fact.sessionsCompleted > fact.sessionsStarted) {
    throw new Error('sessionsCompleted cannot exceed sessionsStarted');
  }
  if (fact.qualifiedBookings > fact.sessionsCompleted) {
    throw new Error('qualifiedBookings cannot exceed sessionsCompleted');
  }
  return fact;
}

export function summarizePackagingMeasurements(
  facts: PackagingMeasurementFact[],
  groupBy: 'track' | 'deployment' = 'track',
): PackagingMeasurementSummary[] {
  const groups = new Map<string, PackagingMeasurementFact[]>();
  for (const fact of facts) {
    const key = groupBy === 'deployment' ? (fact.deploymentId ?? 'unassigned') : fact.trackSlug;
    const list = groups.get(key) ?? [];
    list.push(fact);
    groups.set(key, list);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, list]) => {
    const sum = (pick: (f: PackagingMeasurementFact) => number) => list.reduce((s, f) => s + nonNeg(pick(f)), 0);
    const started = sum((f) => f.sessionsStarted);
    const completed = sum((f) => f.sessionsCompleted);
    const qualifiedBookings = sum((f) => f.qualifiedBookings);
    const avatarCostMicros = sum((f) => f.avatarCostMicros);
    const modelCostMicros = sum((f) => f.modelCostMicros);
    const deliveryCostMicros = avatarCostMicros + modelCostMicros;
    const supportMinutes = sum((f) => f.supportMinutes);
    return {
      key,
      trackSlug: list[0]!.trackSlug,
      deploymentId: groupBy === 'deployment' ? key : list[0]!.deploymentId,
      sessionsStarted: started,
      sessionsCompleted: completed,
      completionRate: started ? completed / started : null,
      qualifiedBookings,
      qualifiedBookingRate: completed ? qualifiedBookings / completed : null,
      avatarCostMicros,
      modelCostMicros,
      deliveryCostMicros,
      setupMinutes: sum((f) => f.setupMinutes),
      supportMinutes,
      costPerCompletedMicros: completed ? Math.round(deliveryCostMicros / completed) : null,
      costPerQualifiedBookingMicros: qualifiedBookings ? Math.round(deliveryCostMicros / qualifiedBookings) : null,
      supportMinutesPerCompleted: completed ? Math.round((supportMinutes / completed) * 100) / 100 : null,
    };
  });
}

/**
 * The manual's proposed packaging, recorded for the decision — explicitly
 * unpublished. Nothing here may be shown as a live offer until Matthew
 * decides from the measurements above.
 */
export const PROPOSED_WEBINAR_PACKAGING = {
  status: 'proposed_unpublished' as const,
  decisionOwner: 'Matthew',
  decisionInputs: ['qualified bookings', 'completion', 'avatar and model costs', 'setup time', 'support effort'],
  proposal: [
    { plan: 'pilot', inclusion: 'Apex-hosted example webinar during the pilot' },
    { plan: 'growth', inclusion: 'Branded managed webinar add-on' },
    { plan: 'scale', inclusion: 'One managed webinar once the cost supports it' },
    { plan: 'enterprise', inclusion: 'Custom scope' },
  ],
  customerGets: ['branded content', 'qualification flow', 'handoffs', 'reporting'],
  staysPrivate: ['Apex owner newsroom', 'private playbooks', 'audience data'],
};
