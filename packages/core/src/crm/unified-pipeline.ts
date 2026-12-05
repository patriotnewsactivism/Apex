/**
 * Unified pipeline model (APEX overhaul Phase 2).
 *
 * Before this, APEX had three pipelines that never met: researched leads
 * carried a `pipelineState` lifecycle, deals sat on a separate board
 * (pipeline_stages + sales_opportunities), and `PipelinePanel.tsx` was CI/CD.
 * A lead could be CAMPAIGN_READY forever and never become a deal; the board
 * only showed deals somebody opened by hand.
 *
 * This module is the single vocabulary both halves speak. One ordered stage
 * list spans the whole journey — discovery through won/lost — and every
 * existing record maps onto it deterministically:
 *
 *   lead pipelineState  ->  discovered … campaign_ready
 *   deal stage/status   ->  qualified_deal … verbal_yes / won / lost
 *
 * Pure and dependency-free, like lead-pipeline.ts: the state machine, the
 * auto-advance rules, and the company/lead matching keys are unit-testable
 * with no database, network, or LLM tokens.
 */

export const UNIFIED_STAGES = [
  'discovered',
  'enriched',
  'contact_found',
  'qualified_lead',
  'deep_research',
  'campaign_ready',
  'qualified_deal',
  'proposal',
  'negotiation',
  'verbal_yes',
  'won',
  'lost',
] as const;

export type UnifiedStage = (typeof UNIFIED_STAGES)[number];

export const UNIFIED_STAGE_LABELS: Record<UnifiedStage, string> = {
  discovered: 'Discovered',
  enriched: 'Enriched',
  contact_found: 'Contact found',
  qualified_lead: 'Qualified lead',
  deep_research: 'Deep research',
  campaign_ready: 'Campaign ready',
  qualified_deal: 'Qualified deal',
  proposal: 'Proposal sent',
  negotiation: 'Negotiation',
  verbal_yes: 'Verbal yes',
  won: 'Won',
  lost: 'Lost',
};

/** Which record kind owns a stage: pre-CRM lead, or a deal on the board. */
export function unifiedStageOwner(stage: UnifiedStage): 'lead' | 'deal' {
  return UNIFIED_STAGES.indexOf(stage) <= UNIFIED_STAGES.indexOf('campaign_ready')
    ? 'lead'
    : 'deal';
}

export function isTerminalUnifiedStage(stage: UnifiedStage): boolean {
  return stage === 'won' || stage === 'lost';
}

/**
 * Order for "never regress" comparisons. Lost is terminal but not "further"
 * than won; it ranks with verbal_yes so a lost deal never reads as progress
 * past a win, and a won deal never auto-advances anywhere.
 */
const STAGE_RANK: Record<UnifiedStage, number> = {
  discovered: 0,
  enriched: 1,
  contact_found: 2,
  qualified_lead: 3,
  deep_research: 4,
  campaign_ready: 5,
  qualified_deal: 6,
  proposal: 7,
  negotiation: 8,
  verbal_yes: 9,
  lost: 9,
  won: 10,
};

export function unifiedStageRank(stage: UnifiedStage): number {
  return STAGE_RANK[stage];
}

const LEAD_STATE_TO_UNIFIED: Record<string, UnifiedStage> = {
  DISCOVERED: 'discovered',
  BASIC_ENRICHMENT: 'enriched',
  CONTACT_FOUND: 'contact_found',
  QUALIFIED: 'qualified_lead',
  DEEP_RESEARCH: 'deep_research',
  CAMPAIGN_READY: 'campaign_ready',
};

/** Map a researched lead onto the unified pipeline. Unknown states are discovered. */
export function unifiedStageForLead(lead: {
  pipelineState?: string | null;
  status?: string | null;
}): UnifiedStage {
  if (lead.status === 'rejected') return 'lost';
  return LEAD_STATE_TO_UNIFIED[(lead.pipelineState ?? '').toUpperCase()] ?? 'discovered';
}

/**
 * Map a deal onto the unified pipeline. Won/lost status wins outright;
 * otherwise the board column (stage position 1..4 on the seeded board)
 * decides, with deal status as the fallback when a deal has no stage.
 */
export function unifiedStageForDeal(deal: {
  status?: string | null;
  stagePosition?: number | null;
  stageName?: string | null;
}): UnifiedStage {
  const status = (deal.status ?? 'open').toLowerCase();
  if (status === 'won') return 'won';
  if (status === 'lost') return 'lost';
  const byName = stageFromName(deal.stageName);
  if (byName) return byName;
  switch (deal.stagePosition) {
    case 1: return 'qualified_deal';
    case 2: return 'proposal';
    case 3: return 'negotiation';
    case 4: return 'verbal_yes';
    default: break;
  }
  switch (status) {
    case 'proposed': return 'proposal';
    case 'negotiated': return 'negotiation';
    case 'qualified': return 'qualified_deal';
    default: return 'qualified_deal';
  }
}

function stageFromName(name: string | null | undefined): UnifiedStage | null {
  if (!name) return null;
  const normalized = name.trim().toLowerCase();
  if (normalized.includes('proposal')) return 'proposal';
  if (normalized.includes('negotiat')) return 'negotiation';
  if (normalized.includes('verbal')) return 'verbal_yes';
  if (normalized.includes('qualif')) return 'qualified_deal';
  return null;
}

/** Real events that move a record along the unified pipeline. */
export type PipelineEvent =
  | 'lead_enriched'
  | 'contact_found'
  | 'lead_qualified'
  | 'deep_research_complete'
  | 'campaign_ready'
  | 'lead_graduated'
  | 'deal_created'
  | 'proposal_sent'
  | 'negotiation_started'
  | 'verbal_yes'
  | 'deal_won'
  | 'deal_lost'
  | 'lead_rejected'
  | 'contact_replied';

const EVENT_TARGET: Record<PipelineEvent, UnifiedStage | null> = {
  lead_enriched: 'enriched',
  contact_found: 'contact_found',
  lead_qualified: 'qualified_lead',
  deep_research_complete: 'deep_research',
  campaign_ready: 'campaign_ready',
  lead_graduated: 'qualified_deal',
  deal_created: 'qualified_deal',
  proposal_sent: 'proposal',
  negotiation_started: 'negotiation',
  verbal_yes: 'verbal_yes',
  deal_won: 'won',
  deal_lost: 'lost',
  lead_rejected: 'lost',
  // A reply is engagement, not a stage: it never moves the record by itself.
  contact_replied: null,
};

/**
 * Auto-advance: apply an event to a current stage. Forward only — an event
 * that would move a record backwards is a no-op, and terminal stages
 * (won/lost) never move again. Returns the stage after the event.
 */
export function advanceUnifiedStage(
  current: UnifiedStage,
  event: PipelineEvent,
): UnifiedStage {
  if (isTerminalUnifiedStage(current)) return current;
  const target = EVENT_TARGET[event];
  if (!target) return current;
  if (target === 'lost') return 'lost';
  return STAGE_RANK[target] > STAGE_RANK[current] ? target : current;
}

/** Whether a manual move between unified stages is allowed. */
export function unifiedTransitionAllowed(from: UnifiedStage, to: UnifiedStage): boolean {
  if (from === to) return true;
  if (isTerminalUnifiedStage(from)) return false;
  if (to === 'lost' || to === 'won') return unifiedStageOwner(from) === 'deal';
  // Manual moves may go forward or back within the deal half (dragging a
  // card back a column is legitimate); lead stages are derived, not dragged.
  return unifiedStageOwner(from) === 'deal' && unifiedStageOwner(to) === 'deal';
}

/** A lead is ready to graduate when its own data justifies a deal. */
export function leadReadyToGraduate(lead: {
  pipelineState?: string | null;
  status?: string | null;
}): boolean {
  if (lead.status === 'rejected') return false;
  return unifiedStageRank(unifiedStageForLead(lead)) >= STAGE_RANK.qualified_lead;
}

// ─── Matching keys (company/contact identity) ────────────────────────────────

/** Bare hostname from a website or email domain, or null. */
export function domainKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const host = trimmed
    .replace(/^[a-z]+:\/\//, '')
    .replace(/^www\./, '')
    .split(/[/?#:\s]/)[0];
  return host && host.includes('.') ? host : null;
}

const COMPANY_SUFFIXES = new Set([
  'inc', 'llc', 'ltd', 'corp', 'corporation', 'company', 'co', 'group',
  'holdings', 'partners', 'the',
]);

/**
 * Normalized company identity key: "Acme Roofing, Inc." and "ACME ROOFING"
 * are the same company. Suffix/punctuation differences never split a record.
 */
export function companyKey(name: string | null | undefined): string | null {
  if (!name) return null;
  const tokens = name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token && !COMPANY_SUFFIXES.has(token));
  const key = tokens.join('');
  return key.length >= 2 ? key : null;
}

/** Whether two company references are the same business. */
export function sameCompany(
  a: { name?: string | null; domain?: string | null; website?: string | null },
  b: { name?: string | null; domain?: string | null; website?: string | null },
): boolean {
  const domainA = domainKey(a.domain ?? a.website);
  const domainB = domainKey(b.domain ?? b.website);
  if (domainA && domainB) return domainA === domainB;
  const keyA = companyKey(a.name);
  const keyB = companyKey(b.name);
  return Boolean(keyA && keyB && keyA === keyB);
}
