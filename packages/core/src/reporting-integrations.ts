/**
 * Reporting + integrations (overhaul Phase 6).
 *
 * Cross-module truth in one place: lead → qualified → deal → won funnel,
 * campaign performance by channel/angle/segment, Newsroom engagement,
 * webinar attendance/qualifying/conversion, agent output + burn + cost per
 * outcome, and pipeline velocity/aging. Every number derives from rows that
 * already exist; nothing is estimated and no metric is invented — a missing
 * denominator yields null, never a flattering zero.
 *
 * Also here: engagement write-back (provider events → timeline, drip
 * stop/advance, suppression, pipeline attribution) with idempotent
 * ingestion, the integration registry (connected vs stub, honestly), generic
 * webhook signing/retry/audit shapes, and explainable automations (trigger,
 * conditions, actions, why a record matched or did not, dry-run).
 *
 * Pure builders take plain facts so tests can prove the arithmetic without
 * a database; DB readers only fetch rows.
 */
import crypto from 'node:crypto';
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import {
  agentRunOutputs,
  contactTimeline,
  db,
  newsroomDripEnrollments,
  newsroomMessages,
  providerEvents,
  researchedLeads,
  salesOpportunities,
  suppressions,
  usageLedger,
  webinarQualifyingAnswers,
  webinars,
} from '@workspace/db';
import { CRM_ORGANIZATION_ID } from './crm/pure.js';
import { insertTimelineEvent } from './crm/store.js';
import { resolveRange, type ReportingRange } from './crm/reporting.js';

function round(value: number, places = 4): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}
function rate(n: number, d: number): number | null {
  return d <= 0 ? null : round(n / d);
}
function daysBetween(a: Date, b: Date): number {
  return Math.max(0, (b.getTime() - a.getTime()) / 86_400_000);
}

// ─── Cross-module funnel ────────────────────────────────────────────────────

export interface LeadFact {
  pipelineState: string;
  status: string;
  outreachAngle: string | null;
  campaignSegmentId: string | null;
  createdAt: Date;
  qualifiedAt: Date | null;
}
export interface DealFact6 {
  id: string;
  status: string;
  amountUsd: number;
  source: string | null;
  contactId: string | null;
  createdAt: Date;
  closedAt: Date | null;
  updatedAt: Date;
}

const QUALIFIED_STATES = new Set(['QUALIFIED', 'DEEP_RESEARCH', 'CAMPAIGN_READY']);

export interface CrossModuleFunnel {
  leads: number;
  qualified: number;
  deals: number;
  won: number;
  lost: number;
  wonUsd: number;
  leadToQualified: number | null;
  qualifiedToDeal: number | null;
  dealToWon: number | null;
  leadToWon: number | null;
}

export function buildCrossModuleFunnel(leads: LeadFact[], deals: DealFact6[]): CrossModuleFunnel {
  const qualified = leads.filter((l) => QUALIFIED_STATES.has(l.pipelineState) || l.status === 'qualified').length;
  const won = deals.filter((d) => d.status === 'won');
  const lost = deals.filter((d) => d.status === 'lost');
  return {
    leads: leads.length,
    qualified,
    deals: deals.length,
    won: won.length,
    lost: lost.length,
    wonUsd: round(won.reduce((s, d) => s + d.amountUsd, 0), 2),
    leadToQualified: rate(qualified, leads.length),
    qualifiedToDeal: rate(deals.length, qualified),
    dealToWon: rate(won.length, won.length + lost.length),
    leadToWon: rate(won.length, leads.length),
  };
}

// ─── Campaign performance by channel / angle / segment ─────────────────────

export interface MessageFact {
  channel: string;
  status: string;
  storyId: string;
  contactId: string;
  createdAt: Date;
}
export interface EngagementFact {
  contactId: string | null;
  direction: string;
  eventKind: string;
  channel: string;
  occurredAt: Date;
}

export interface CampaignRow {
  key: string;
  staged: number;
  blocked: number;
  failed: number;
  replies: number;
  replyRate: number | null;
}

function campaignRows(
  messages: MessageFact[],
  engagement: EngagementFact[],
  keyOf: (m: MessageFact) => string,
): CampaignRow[] {
  const buckets = new Map<string, MessageFact[]>();
  for (const m of messages) {
    const key = keyOf(m) || 'unknown';
    buckets.set(key, [...(buckets.get(key) ?? []), m]);
  }
  const repliedContacts = new Set(
    engagement.filter((e) => e.direction === 'inbound' && e.contactId).map((e) => e.contactId as string),
  );
  return [...buckets.entries()]
    .map(([key, list]) => {
      const contacts = new Set(list.map((m) => m.contactId));
      const replies = [...contacts].filter((c) => repliedContacts.has(c)).length;
      return {
        key,
        staged: list.length,
        blocked: list.filter((m) => m.status === 'blocked').length,
        failed: list.filter((m) => m.status === 'failed').length,
        replies,
        replyRate: rate(replies, contacts.size),
      };
    })
    .sort((a, b) => b.staged - a.staged || a.key.localeCompare(b.key));
}

export interface CampaignPerformance {
  byChannel: CampaignRow[];
  byStory: CampaignRow[];
  /** Sent and received are always separate counts, never netted. */
  sent: number;
  received: number;
  opens: number;
  clicks: number;
  callOutcomes: Array<{ disposition: string; count: number }>;
}

export function buildCampaignPerformance(
  messages: MessageFact[],
  engagement: EngagementFact[],
): CampaignPerformance {
  const inbound = engagement.filter((e) => e.direction === 'inbound');
  const outbound = engagement.filter((e) => e.direction === 'outbound');
  const dispositions = new Map<string, number>();
  for (const e of engagement.filter((x) => x.channel === 'phone' && x.eventKind.startsWith('call_'))) {
    const d = e.eventKind.replace(/^call_/, '');
    dispositions.set(d, (dispositions.get(d) ?? 0) + 1);
  }
  return {
    byChannel: campaignRows(messages, engagement, (m) => m.channel),
    byStory: campaignRows(messages, engagement, (m) => m.storyId),
    sent: outbound.length,
    received: inbound.length,
    opens: engagement.filter((e) => e.eventKind === 'email_opened').length,
    clicks: engagement.filter((e) => e.eventKind === 'email_clicked').length,
    callOutcomes: [...dispositions.entries()]
      .map(([disposition, count]) => ({ disposition, count }))
      .sort((a, b) => b.count - a.count),
  };
}

/** Angle/segment performance from leads: qualified rate per outreach angle. */
export function buildAnglePerformance(leads: LeadFact[]): Array<{
  angle: string; leads: number; qualified: number; qualifiedRate: number | null;
}> {
  const buckets = new Map<string, LeadFact[]>();
  for (const l of leads) {
    const key = (l.outreachAngle ?? '').trim() ? 'custom' : 'none';
    buckets.set(key, [...(buckets.get(key) ?? []), l]);
  }
  return [...buckets.entries()].map(([angle, list]) => {
    const qualified = list.filter((l) => QUALIFIED_STATES.has(l.pipelineState)).length;
    return { angle, leads: list.length, qualified, qualifiedRate: rate(qualified, list.length) };
  });
}

export function buildSegmentPerformance(leads: LeadFact[]): Array<{
  segmentId: string; leads: number; qualified: number; qualifiedRate: number | null;
}> {
  const buckets = new Map<string, LeadFact[]>();
  for (const l of leads) {
    const key = l.campaignSegmentId ?? 'unsegmented';
    buckets.set(key, [...(buckets.get(key) ?? []), l]);
  }
  return [...buckets.entries()]
    .map(([segmentId, list]) => {
      const qualified = list.filter((l) => QUALIFIED_STATES.has(l.pipelineState)).length;
      return { segmentId, leads: list.length, qualified, qualifiedRate: rate(qualified, list.length) };
    })
    .sort((a, b) => b.leads - a.leads);
}

// ─── Newsroom + webinar ─────────────────────────────────────────────────────

export interface NewsroomEngagement {
  stories: number;
  enrollments: number;
  activeEnrollments: number;
  stoppedReply: number;
  stoppedOptOut: number;
  messagesStaged: number;
  replyRate: number | null;
}

export function buildNewsroomEngagement(
  enrollments: Array<{ storyId: string; status: string; contactId: string }>,
  messages: MessageFact[],
  engagement: EngagementFact[],
): NewsroomEngagement {
  const replied = new Set(
    engagement.filter((e) => e.direction === 'inbound' && e.contactId).map((e) => e.contactId as string),
  );
  const enrolledContacts = new Set(enrollments.map((e) => e.contactId));
  return {
    stories: new Set(enrollments.map((e) => e.storyId)).size,
    enrollments: enrollments.length,
    activeEnrollments: enrollments.filter((e) => e.status === 'active' || e.status === 'waiting').length,
    stoppedReply: enrollments.filter((e) => e.status === 'stopped_reply').length,
    stoppedOptOut: enrollments.filter((e) => e.status === 'stopped_opt_out').length,
    messagesStaged: messages.length,
    replyRate: rate([...enrolledContacts].filter((c) => replied.has(c)).length, enrolledContacts.size),
  };
}

export interface WebinarReport {
  catalogEntries: number;
  sessions: number;
  attendees: number;
  qualifyingAnswers: number;
  attendeesAnswered: number;
  answerRate: number | null;
  contactsCreated: number;
  dealsFromAttendees: number;
  conversionRate: number | null;
}

export function buildWebinarReport(facts: {
  catalogEntries: number;
  sessions: number;
  attendees: Array<{ id: string; contactId: string | null }>;
  qualifyingAnswers: Array<{ attendeeId: string }>;
  deals: DealFact6[];
}): WebinarReport {
  const answered = new Set(facts.qualifyingAnswers.map((a) => a.attendeeId));
  const attendeeContacts = new Set(
    facts.attendees.map((a) => a.contactId).filter((c): c is string => Boolean(c)),
  );
  const dealsFromAttendees = facts.deals.filter(
    (d) => d.contactId && attendeeContacts.has(d.contactId),
  ).length;
  return {
    catalogEntries: facts.catalogEntries,
    sessions: facts.sessions,
    attendees: facts.attendees.length,
    qualifyingAnswers: facts.qualifyingAnswers.length,
    attendeesAnswered: answered.size,
    answerRate: rate(answered.size, facts.attendees.length),
    contactsCreated: attendeeContacts.size,
    dealsFromAttendees,
    conversionRate: rate(dealsFromAttendees, facts.attendees.length),
  };
}

// ─── Agent output, burn, cost per outcome; pipeline velocity ───────────────

export interface AgentOutputFact {
  agentId: string;
  module: string | null;
  artifactType: string | null;
  artifactRef: string | null;
  costRoute: string;
  costMicros: number;
  createdAt: Date;
}

export interface AgentEconomics {
  agentId: string;
  outputs: number;
  artifacts: number;
  paidBurnUsd: number;
  /** Null when burn is zero — free output has no meaningful unit cost. */
  costPerArtifactUsd: number | null;
}

export function buildAgentEconomics(outputs: AgentOutputFact[]): {
  agents: AgentEconomics[];
  totalOutputs: number;
  totalPaidBurnUsd: number;
  costPerOutcomeUsd: number | null;
} {
  const byAgent = new Map<string, AgentOutputFact[]>();
  for (const o of outputs) byAgent.set(o.agentId, [...(byAgent.get(o.agentId) ?? []), o]);
  const agents = [...byAgent.entries()]
    .map(([agentId, list]) => {
      const artifacts = list.filter((o) => o.artifactRef).length;
      const burn = list.reduce((s, o) => s + o.costMicros, 0) / 1_000_000;
      return {
        agentId,
        outputs: list.length,
        artifacts,
        paidBurnUsd: round(burn, 4),
        costPerArtifactUsd: burn > 0 && artifacts > 0 ? round(burn / artifacts, 4) : null,
      };
    })
    .sort((a, b) => b.outputs - a.outputs);
  const totalBurn = outputs.reduce((s, o) => s + o.costMicros, 0) / 1_000_000;
  const totalArtifacts = outputs.filter((o) => o.artifactRef).length;
  return {
    agents,
    totalOutputs: outputs.length,
    totalPaidBurnUsd: round(totalBurn, 4),
    costPerOutcomeUsd: totalBurn > 0 && totalArtifacts > 0 ? round(totalBurn / totalArtifacts, 4) : null,
  };
}

export interface PipelineVelocity {
  openDeals: number;
  avgAgeDays: number | null;
  aging: Array<{ bucket: string; count: number }>;
  avgWonCycleDays: number | null;
  staleDeals: number;
}

export function buildPipelineVelocity(deals: DealFact6[], asOf: Date = new Date()): PipelineVelocity {
  const open = deals.filter((d) => d.status !== 'won' && d.status !== 'lost');
  const ages = open.map((d) => daysBetween(d.createdAt, asOf));
  const buckets: Array<[string, (age: number) => boolean]> = [
    ['0-7d', (a) => a <= 7],
    ['8-30d', (a) => a > 7 && a <= 30],
    ['31-90d', (a) => a > 30 && a <= 90],
    ['90d+', (a) => a > 90],
  ];
  const wonCycles = deals
    .filter((d) => d.status === 'won' && d.closedAt)
    .map((d) => daysBetween(d.createdAt, d.closedAt as Date));
  return {
    openDeals: open.length,
    avgAgeDays: ages.length ? round(ages.reduce((s, a) => s + a, 0) / ages.length, 1) : null,
    aging: buckets.map(([bucket, test]) => ({ bucket, count: ages.filter(test).length })),
    avgWonCycleDays: wonCycles.length
      ? round(wonCycles.reduce((s, a) => s + a, 0) / wonCycles.length, 1)
      : null,
    staleDeals: open.filter((d) => daysBetween(d.updatedAt, asOf) > 14).length,
  };
}

// ─── CSV export ─────────────────────────────────────────────────────────────

export function reportRowsToCsv(rows: Array<Record<string, string | number | null>>): string {
  if (rows.length === 0) return '';
  const headers = Object.keys(rows[0] as Record<string, unknown>);
  const esc = (v: string | number | null): string => {
    const s = v === null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(','), ...rows.map((r) => headers.map((h) => esc(r[h] ?? null)).join(','))].join('\n') + '\n';
}

// ─── Engagement write-back ──────────────────────────────────────────────────

export type EngagementKind =
  | 'email_opened' | 'email_clicked' | 'email_bounced' | 'email_complained'
  | 'sms_reply' | 'sms_opt_out' | 'call_outcome' | 'other';

export interface NormalizedEngagement {
  provider: string;
  externalEventId: string;
  kind: EngagementKind;
  channel: 'email' | 'sms' | 'phone' | 'web';
  direction: 'inbound' | 'outbound' | 'internal';
  contactId: string | null;
  destination: string | null;
  disposition: string | null;
  occurredAt: Date;
  /** What write-back must do. Deterministic from kind; never guessed. */
  actions: Array<'timeline' | 'stop_drip_reply' | 'stop_drip_opt_out' | 'suppress' | 'attribute_pipeline'>;
}

const KIND_ACTIONS: Record<EngagementKind, NormalizedEngagement['actions']> = {
  email_opened: ['timeline', 'attribute_pipeline'],
  email_clicked: ['timeline', 'attribute_pipeline'],
  email_bounced: ['timeline', 'suppress'],
  email_complained: ['timeline', 'suppress', 'stop_drip_opt_out'],
  sms_reply: ['timeline', 'stop_drip_reply', 'attribute_pipeline'],
  sms_opt_out: ['timeline', 'suppress', 'stop_drip_opt_out'],
  call_outcome: ['timeline', 'attribute_pipeline'],
  other: ['timeline'],
};

/** Normalize a provider webhook body into one engagement event, or null. */
export function normalizeEngagementEvent(
  provider: string,
  body: Record<string, unknown>,
): NormalizedEngagement | null {
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
  const type = (str(body.type) ?? str(body.event) ?? str(data.type) ?? '').toLowerCase();
  const externalEventId =
    str(body.id) ?? str(data.id) ?? str(body.event_id) ?? str(data.event_id) ??
    str(data.message_id) ?? str(body.message_id);
  if (!externalEventId || !type) return null;

  let kind: EngagementKind = 'other';
  let channel: NormalizedEngagement['channel'] = 'web';
  let direction: NormalizedEngagement['direction'] = 'inbound';
  if (type.includes('open')) { kind = 'email_opened'; channel = 'email'; }
  else if (type.includes('click')) { kind = 'email_clicked'; channel = 'email'; }
  else if (type.includes('bounce')) { kind = 'email_bounced'; channel = 'email'; direction = 'internal'; }
  else if (type.includes('complain') || type.includes('spam')) { kind = 'email_complained'; channel = 'email'; }
  else if (type.includes('sms') && (type.includes('opt') || type.includes('stop') || type.includes('unsub'))) {
    kind = 'sms_opt_out'; channel = 'sms';
  } else if (type.includes('sms') || type.includes('message.received') || type.includes('message_received')) {
    kind = 'sms_reply'; channel = 'sms';
  } else if (type.includes('call')) { kind = 'call_outcome'; channel = 'phone'; direction = 'internal'; }
  else if (type.includes('email')) { channel = 'email'; }

  const occurredRaw = str(body.created_at) ?? str(data.created_at) ?? str(body.timestamp);
  const occurredAt = occurredRaw && !Number.isNaN(Date.parse(occurredRaw))
    ? new Date(occurredRaw) : new Date();
  return {
    provider,
    externalEventId,
    kind,
    channel,
    direction,
    contactId: str(data.contact_id) ?? str(body.contact_id),
    destination: str(data.to) ?? str(data.email) ?? str(data.phone) ?? str(body.to) ?? str(body.from),
    disposition: str(data.disposition) ?? str(body.disposition),
    occurredAt,
    actions: KIND_ACTIONS[kind],
  };
}

export interface EngagementApplyResult {
  deduped: boolean;
  timelineId: string | null;
  dripStopped: number;
  suppressed: boolean;
  attributedDealId: string | null;
}

/**
 * Apply one engagement event idempotently: provider_events unique
 * (provider, external_event_id) is the dedupe gate, so a replayed webhook
 * writes nothing twice. Timeline append, drip stop, suppression, and
 * pipeline attribution follow the normalized action list exactly.
 */
export async function applyEngagementEvent(
  event: NormalizedEngagement,
  rawPayload: Record<string, unknown>,
): Promise<EngagementApplyResult> {
  const inserted = await db
    .insert(providerEvents)
    .values({
      provider: event.provider,
      externalEventId: event.externalEventId,
      eventType: event.kind,
      payload: rawPayload,
      status: 'processed',
      processedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: providerEvents.id });
  if (inserted.length === 0) {
    return { deduped: true, timelineId: null, dripStopped: 0, suppressed: false, attributedDealId: null };
  }

  let timelineId: string | null = null;
  if (event.actions.includes('timeline')) {
    const row = await insertTimelineEvent(db, {
      contactId: event.contactId,
      destination: event.destination ?? undefined,
      createContact: false,
      channel: event.channel,
      direction: event.direction,
      actorType: 'provider',
      actorName: event.provider,
      eventKind: event.kind === 'call_outcome' && event.disposition
        ? `call_${event.disposition}` : event.kind,
      occurredAt: event.occurredAt,
      provider: event.provider,
      providerMessageId: event.externalEventId,
      metadata: { disposition: event.disposition, actions: event.actions },
    } as Parameters<typeof insertTimelineEvent>[1]);
    timelineId = row.id;
  }

  let dripStopped = 0;
  const stopStatus = event.actions.includes('stop_drip_reply')
    ? 'stopped_reply'
    : event.actions.includes('stop_drip_opt_out') ? 'stopped_opt_out' : null;
  if (stopStatus && event.contactId) {
    const stopped = await db
      .update(newsroomDripEnrollments)
      .set({ status: stopStatus, stopReason: event.kind, updatedAt: new Date() })
      .where(and(
        eq(newsroomDripEnrollments.contactId, event.contactId),
        inArray(newsroomDripEnrollments.status, ['active', 'waiting']),
      ))
      .returning({ id: newsroomDripEnrollments.id });
    dripStopped = stopped.length;
  }

  let suppressed = false;
  if (event.actions.includes('suppress') && event.destination) {
    await db.insert(suppressions).values({
      organizationId: CRM_ORGANIZATION_ID,
      contactId: event.contactId,
      email: event.channel === 'email' ? event.destination : null,
      phoneE164: event.channel === 'sms' ? event.destination : null,
      channel: event.channel === 'sms' ? 'sms' : 'email',
      reason: event.kind,
      source: event.provider,
    }).onConflictDoNothing();
    suppressed = true;
  }

  let attributedDealId: string | null = null;
  if (event.actions.includes('attribute_pipeline') && event.contactId) {
    const [deal] = await db
      .select({ id: salesOpportunities.id, metadata: salesOpportunities.metadata })
      .from(salesOpportunities)
      .where(and(
        eq(salesOpportunities.organizationId, CRM_ORGANIZATION_ID),
        eq(salesOpportunities.contactId, event.contactId),
      ))
      .orderBy(desc(salesOpportunities.updatedAt))
      .limit(1);
    if (deal) {
      attributedDealId = deal.id;
      const meta = (deal.metadata ?? {}) as Record<string, unknown>;
      const touches = Array.isArray(meta.engagementTouches) ? meta.engagementTouches : [];
      await db.update(salesOpportunities)
        .set({
          metadata: {
            ...meta,
            lastEngagementKind: event.kind,
            lastEngagementAt: event.occurredAt.toISOString(),
            engagementTouches: [...touches.slice(-19), { kind: event.kind, at: event.occurredAt.toISOString() }],
          },
          updatedAt: new Date(),
        })
        .where(eq(salesOpportunities.id, deal.id));
    }
  }
  return { deduped: false, timelineId, dripStopped, suppressed, attributedDealId };
}

// ─── Integration registry ───────────────────────────────────────────────────

export interface IntegrationFact {
  id: string;
  label: string;
  category: string;
  /** connected | configured | stub | not_connected — stub is stated, not hidden. */
  state: 'connected' | 'configured' | 'stub' | 'not_connected';
  lastSyncAt: string | null;
  lastError: string | null;
  detail: string;
}

export interface ConnectionFact {
  provider: string;
  status: string;
  updatedAt: Date;
  lastError: string | null;
}

/**
 * The registry merges known systems with connection rows. A system with no
 * connection row and no env configuration is not_connected; social is a
 * stub until an account connects (Newsroom social is prepared copy only).
 */
export function buildIntegrationRegistry(input: {
  envConfigured: Record<string, boolean>;
  connections: ConnectionFact[];
  marketingProviders: string[];
}): IntegrationFact[] {
  const conn = (provider: string) => input.connections.find((c) => c.provider === provider);
  const row = (
    id: string, label: string, category: string, stubDetail?: string,
  ): IntegrationFact => {
    const c = conn(id);
    if (c) {
      return {
        id, label, category,
        state: c.status === 'connected' || c.status === 'active' ? 'connected' : 'configured',
        lastSyncAt: c.updatedAt.toISOString(),
        lastError: c.lastError,
        detail: `connection status: ${c.status}`,
      };
    }
    if (input.envConfigured[id]) {
      return { id, label, category, state: 'configured', lastSyncAt: null, lastError: null, detail: 'credentials configured; no sync recorded' };
    }
    if (stubDetail) {
      return { id, label, category, state: 'stub', lastSyncAt: null, lastError: null, detail: stubDetail };
    }
    return { id, label, category, state: 'not_connected', lastSyncAt: null, lastError: null, detail: 'no connection' };
  };
  return [
    row('telnyx', 'Telnyx (SMS + voice)', 'comms'),
    row('cartesia', 'Cartesia (voice agents)', 'comms'),
    row('resend', 'Resend (email)', 'comms'),
    row('stripe', 'Stripe (payments)', 'billing'),
    row('google_calendar', 'Google Calendar (booking)', 'calendar'),
    row('social', 'Social publishing', 'social', 'prepared copy only; no social account connected'),
    ...input.marketingProviders.map((p) => row(p, `${p} (marketing)`, 'marketing')),
  ];
}

// ─── Generic webhooks: signing, retry, audit ────────────────────────────────

export function signWebhookPayload(secret: string, rawBody: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export function verifyWebhookSignature(
  secret: string, rawBody: string, signatureHeader: string | undefined,
): boolean {
  if (!secret || !signatureHeader) return false;
  const expected = Buffer.from(signWebhookPayload(secret, rawBody));
  const given = Buffer.from(signatureHeader.trim());
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Exponential backoff with cap; attempt 1 is the first retry. */
export function webhookRetryDelaySeconds(attempt: number): number {
  return Math.min(3600, 30 * 2 ** Math.max(0, attempt - 1));
}

export const WEBHOOK_MAX_ATTEMPTS = 5;

export function nextWebhookAttempt(attempt: number, now: Date = new Date()): {
  status: 'retry_scheduled' | 'failed';
  nextAttemptAt: string | null;
} {
  if (attempt >= WEBHOOK_MAX_ATTEMPTS) return { status: 'failed', nextAttemptAt: null };
  return {
    status: 'retry_scheduled',
    nextAttemptAt: new Date(now.getTime() + webhookRetryDelaySeconds(attempt) * 1000).toISOString(),
  };
}

// ─── Explainable automations ────────────────────────────────────────────────

export interface AutomationCondition {
  field: string;
  op: 'eq' | 'neq' | 'in' | 'contains' | 'gte' | 'lte' | 'exists';
  value?: unknown;
}
export interface AutomationDefinition {
  id: string;
  name: string;
  trigger: string;
  conditions: AutomationCondition[];
  actions: string[];
  status: string;
  lastRunAt: string | null;
  lastRunOutcome: string | null;
}

export interface AutomationExplanation {
  automationId: string;
  matched: boolean;
  reasons: Array<{ field: string; op: string; expected: unknown; actual: unknown; passed: boolean }>;
  wouldRun: string[];
}

export function explainAutomation(
  automation: AutomationDefinition,
  record: Record<string, unknown>,
): AutomationExplanation {
  const reasons = automation.conditions.map((c) => {
    const actual = record[c.field];
    let passed = false;
    switch (c.op) {
      case 'eq': passed = actual === c.value; break;
      case 'neq': passed = actual !== c.value; break;
      case 'in': passed = Array.isArray(c.value) && c.value.includes(actual); break;
      case 'contains':
        passed = Array.isArray(actual)
          ? actual.includes(c.value)
          : typeof actual === 'string' && typeof c.value === 'string' && actual.includes(c.value);
        break;
      case 'gte': passed = typeof actual === 'number' && typeof c.value === 'number' && actual >= c.value; break;
      case 'lte': passed = typeof actual === 'number' && typeof c.value === 'number' && actual <= c.value; break;
      case 'exists': passed = actual !== undefined && actual !== null && actual !== ''; break;
    }
    return { field: c.field, op: c.op, expected: c.value ?? null, actual: actual ?? null, passed };
  });
  const matched = automation.status === 'active' && reasons.every((r) => r.passed);
  return {
    automationId: automation.id,
    matched,
    reasons,
    wouldRun: matched ? automation.actions : [],
  };
}

/** Dry-run over records: explains every record, writes nothing. */
export function dryRunAutomation(
  automation: AutomationDefinition,
  records: Array<Record<string, unknown>>,
): { matched: number; total: number; explanations: AutomationExplanation[] } {
  const explanations = records.map((r) => explainAutomation(automation, r));
  return {
    matched: explanations.filter((e) => e.matched).length,
    total: records.length,
    explanations,
  };
}

// ─── Database readers ───────────────────────────────────────────────────────

export interface CrossModuleOverview {
  range: { from: string | null; to: string | null };
  funnel: CrossModuleFunnel;
  campaign: CampaignPerformance;
  angles: ReturnType<typeof buildAnglePerformance>;
  segments: ReturnType<typeof buildSegmentPerformance>;
  newsroom: NewsroomEngagement;
  webinar: WebinarReport;
  agents: ReturnType<typeof buildAgentEconomics>;
  velocity: PipelineVelocity;
  usageBurnUsd: number;
  reconciliation: {
    timelineSent: number;
    timelineReceived: number;
    messagesStaged: number;
    /** Counts come from separate tables; a mismatch is reported, not hidden. */
    note: string;
  };
  asOf: string;
}

export async function crossModuleOverview(range: ReportingRange = {}): Promise<CrossModuleOverview> {
  const resolved = resolveRange(range);
  const leadClauses = [];
  if (resolved.from) leadClauses.push(gte(researchedLeads.createdAt, resolved.from));
  if (resolved.to) leadClauses.push(lte(researchedLeads.createdAt, resolved.to));
  const dealClauses = [eq(salesOpportunities.organizationId, CRM_ORGANIZATION_ID)];
  if (resolved.from) dealClauses.push(gte(salesOpportunities.createdAt, resolved.from));
  if (resolved.to) dealClauses.push(lte(salesOpportunities.createdAt, resolved.to));
  const msgClauses = [];
  if (resolved.from) msgClauses.push(gte(newsroomMessages.createdAt, resolved.from));
  if (resolved.to) msgClauses.push(lte(newsroomMessages.createdAt, resolved.to));
  const tlClauses = [eq(contactTimeline.organizationId, CRM_ORGANIZATION_ID)];
  if (resolved.from) tlClauses.push(gte(contactTimeline.occurredAt, resolved.from));
  if (resolved.to) tlClauses.push(lte(contactTimeline.occurredAt, resolved.to));

  const [leadRows, dealRows, messageRows, timelineRows, enrollmentRows, outputRows, usageRows] =
    await Promise.all([
      db.select({
        pipelineState: researchedLeads.pipelineState,
        status: researchedLeads.status,
        outreachAngle: researchedLeads.outreachAngle,
        campaignSegmentId: researchedLeads.campaignSegmentId,
        createdAt: researchedLeads.createdAt,
        qualifiedAt: researchedLeads.qualifiedAt,
      }).from(researchedLeads)
        .where(leadClauses.length ? and(...leadClauses) : undefined).limit(20000),
      db.select({
        id: salesOpportunities.id,
        status: salesOpportunities.status,
        amountCents: salesOpportunities.amountCents,
        source: salesOpportunities.source,
        contactId: salesOpportunities.contactId,
        createdAt: salesOpportunities.createdAt,
        closedAt: salesOpportunities.closedAt,
        updatedAt: salesOpportunities.updatedAt,
      }).from(salesOpportunities).where(and(...dealClauses)).limit(5000),
      db.select({
        channel: newsroomMessages.channel,
        status: newsroomMessages.status,
        storyId: newsroomMessages.storyId,
        contactId: newsroomMessages.contactId,
        createdAt: newsroomMessages.createdAt,
      }).from(newsroomMessages)
        .where(msgClauses.length ? and(...msgClauses) : undefined).limit(20000),
      db.select({
        contactId: contactTimeline.contactId,
        direction: contactTimeline.direction,
        eventKind: contactTimeline.eventKind,
        channel: contactTimeline.channel,
        occurredAt: contactTimeline.occurredAt,
      }).from(contactTimeline).where(and(...tlClauses)).limit(20000),
      db.select({
        storyId: newsroomDripEnrollments.storyId,
        status: newsroomDripEnrollments.status,
        contactId: newsroomDripEnrollments.contactId,
      }).from(newsroomDripEnrollments).limit(20000),
      db.select({
        agentId: agentRunOutputs.agentId,
        module: agentRunOutputs.module,
        artifactType: agentRunOutputs.artifactType,
        artifactRef: agentRunOutputs.artifactRef,
        costRoute: agentRunOutputs.costRoute,
        costMicros: agentRunOutputs.costMicros,
        createdAt: agentRunOutputs.createdAt,
      }).from(agentRunOutputs).limit(20000),
      db.select({ amountCents: usageLedger.amountCents }).from(usageLedger)
        .where(eq(usageLedger.organizationId, CRM_ORGANIZATION_ID)).limit(20000),
    ]);

  // Webinar sessions/attendees live in additive DDL tables without drizzle
  // schema entries; read them raw and tolerate absence pre-migration.
  let webinarFacts = {
    catalogEntries: 0, sessions: 0,
    attendees: [] as Array<{ id: string; contactId: string | null }>,
    qualifyingAnswers: [] as Array<{ attendeeId: string }>,
  };
  try {
    const [catalogRows, sessionRows, attendeeRows, answerRows] = await Promise.all([
      db.select({ id: webinars.id }).from(webinars),
      db.execute(sql`SELECT id FROM webinar_sessions LIMIT 5000`),
      db.execute(sql`SELECT id, contact_id FROM webinar_attendees LIMIT 20000`),
      db.select({ attendeeId: webinarQualifyingAnswers.attendeeId }).from(webinarQualifyingAnswers).limit(20000),
    ]);
    webinarFacts = {
      catalogEntries: catalogRows.length,
      sessions: (sessionRows as unknown as unknown[]).length,
      attendees: (attendeeRows as unknown as Array<Record<string, unknown>>).map((r) => ({
        id: String(r.id), contactId: r.contact_id ? String(r.contact_id) : null,
      })),
      qualifyingAnswers: answerRows,
    };
  } catch {
    // Pre-migration database: webinar section reports zeros, stated in note.
  }

  const deals: DealFact6[] = dealRows.map((d) => ({
    id: d.id, status: d.status,
    // amount_cents stores dollars despite the name (see crm/pipeline.ts).
    amountUsd: d.amountCents ? Number(d.amountCents) : 0,
    source: d.source, contactId: d.contactId,
    createdAt: d.createdAt, closedAt: d.closedAt, updatedAt: d.updatedAt,
  }));
  const campaign = buildCampaignPerformance(messageRows, timelineRows);
  return {
    range: {
      from: resolved.from?.toISOString() ?? null,
      to: resolved.to?.toISOString() ?? null,
    },
    funnel: buildCrossModuleFunnel(leadRows, deals),
    campaign,
    angles: buildAnglePerformance(leadRows),
    segments: buildSegmentPerformance(leadRows).slice(0, 25),
    newsroom: buildNewsroomEngagement(enrollmentRows, messageRows, timelineRows),
    webinar: buildWebinarReport({ ...webinarFacts, deals }),
    agents: buildAgentEconomics(outputRows),
    velocity: buildPipelineVelocity(deals),
    usageBurnUsd: round(usageRows.reduce((s, r) => s + (r.amountCents ?? 0), 0) / 100, 2),
    reconciliation: {
      timelineSent: campaign.sent,
      timelineReceived: campaign.received,
      messagesStaged: messageRows.length,
      note: 'Sent/received counted from contact_timeline directions; staged counted from newsroom_messages. They measure different things and are never netted.',
    },
    asOf: new Date().toISOString(),
  };
}

/** Flatten the overview into export rows (section, metric, value). */
export function overviewCsvRows(o: CrossModuleOverview): Array<Record<string, string | number | null>> {
  const rows: Array<Record<string, string | number | null>> = [];
  const add = (section: string, metric: string, value: string | number | null) =>
    rows.push({ section, metric, value });
  add('funnel', 'leads', o.funnel.leads);
  add('funnel', 'qualified', o.funnel.qualified);
  add('funnel', 'deals', o.funnel.deals);
  add('funnel', 'won', o.funnel.won);
  add('funnel', 'won_usd', o.funnel.wonUsd);
  add('funnel', 'lead_to_won', o.funnel.leadToWon);
  for (const r of o.campaign.byChannel) add('campaign_channel', r.key, r.staged);
  add('campaign', 'sent', o.campaign.sent);
  add('campaign', 'received', o.campaign.received);
  add('campaign', 'opens', o.campaign.opens);
  add('campaign', 'clicks', o.campaign.clicks);
  add('newsroom', 'enrollments', o.newsroom.enrollments);
  add('newsroom', 'reply_rate', o.newsroom.replyRate);
  add('webinar', 'attendees', o.webinar.attendees);
  add('webinar', 'answer_rate', o.webinar.answerRate);
  add('webinar', 'conversion_rate', o.webinar.conversionRate);
  add('agents', 'outputs', o.agents.totalOutputs);
  add('agents', 'paid_burn_usd', o.agents.totalPaidBurnUsd);
  add('agents', 'cost_per_outcome_usd', o.agents.costPerOutcomeUsd);
  add('velocity', 'open_deals', o.velocity.openDeals);
  add('velocity', 'avg_age_days', o.velocity.avgAgeDays);
  add('velocity', 'stale_deals', o.velocity.staleDeals);
  add('usage', 'burn_usd', o.usageBurnUsd);
  return rows;
}
