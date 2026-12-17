/**
 * CRM reporting. This is the analytics half of the CRM that did not exist: the
 * contact book, the pipeline and the email automation were all readable one
 * record at a time, but there was no way to ask "how is the quarter going?".
 *
 * Everything here is derived from tables that already exist — contacts,
 * sales_opportunities, pipeline_stages, crm_tasks, contact_timeline,
 * email_sends and call_outcomes. Nothing is written, so the whole module is
 * safe to expose on a read-only route and safe for an agent to call.
 *
 * The aggregation is split from the querying on purpose: `build*` functions
 * take plain rows and return the report, so a guard can prove the arithmetic
 * without a database, and the `*Report` functions only fetch the rows.
 */
import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import {
  callOutcomes,
  contactTimeline,
  contacts,
  crmTasks,
  db,
  emailSends,
  pipelineStages,
  salesOpportunities,
} from '@workspace/db';
import { zonedTimeToUtc } from '../calendar/time.js';
import { CRM_DISPLAY_TIMEZONE, CRM_ORGANIZATION_ID } from './pure.js';

// ─── Range ──────────────────────────────────────────────────────────────────
// A report is always over a window. `from`/`to` are ISO strings (or null for an
// open end); the window is half-open [from, to) in America/Chicago. A bare
// `YYYY-MM-DD` means Chicago midnight at the start of that day, and as a `to`
// bound it is advanced one Chicago day so picking "to Dec 17" includes all of
// Dec 17 (the old UTC-midnight inclusive bound silently dropped most of the
// last day). A full ISO datetime is taken as the exact instant, end-exclusive.
// A missing window is "all time", which is what the dashboard shows before
// anyone picks a date.

export interface ReportingRange {
  from?: string | null;
  to?: string | null;
}

export interface ResolvedRange {
  from: Date | null;
  to: Date | null;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function resolveRange(range: ReportingRange = {}): ResolvedRange {
  const parse = (value: string | null | undefined, endExclusive: boolean): Date | null => {
    if (!value) return null;
    const bare = DATE_ONLY.exec(value.trim());
    if (bare) {
      const [, year, month, day] = bare;
      // zonedTimeToUtc normalizes day overflow, so day+1 crosses month/year
      // and DST boundaries as wall-clock Chicago midnights (23h/25h days).
      return zonedTimeToUtc(
        Number(year),
        Number(month),
        Number(day) + (endExclusive ? 1 : 0),
        0,
        0,
        CRM_DISPLAY_TIMEZONE,
      );
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  return { from: parse(range.from, false), to: parse(range.to, true) };
}

/** `YYYY-MM` for a date, in UTC. The unit every trend line is bucketed by. */
export function monthKey(date: Date): string {
  const year = date.getUTCFullYear();
  const month = `${date.getUTCMonth() + 1}`.padStart(2, '0');
  return `${year}-${month}`;
}

function daysBetween(start: Date, end: Date): number {
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / 86_400_000));
}

function round(value: number, places = 4): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function rate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return round(numerator / denominator);
}

// ─── Facts ──────────────────────────────────────────────────────────────────
// The plain shapes the builders consume. The DB readers map drizzle rows into
// these, so the builders never depend on a driver type.

export interface DealFact {
  id: string;
  status: string;
  amountUsd: number;
  probability: number | null;
  source: string | null;
  stageId: string | null;
  stageName: string | null;
  stagePosition: number | null;
  expectedCloseAt: Date | null;
  closedAt: Date | null;
  createdAt: Date;
  wonReason: string | null;
  lostReason: string | null;
}

export interface StageFact {
  id: string;
  name: string;
  position: number;
}

export function isOpenDeal(status: string): boolean {
  return status !== 'won' && status !== 'lost';
}

/** The value a deal contributes to a weighted forecast. An unset probability is
 *  treated as certain, matching the pipeline board's header figure. */
export function weightedValue(deal: DealFact): number {
  return deal.amountUsd * (deal.probability === null ? 1 : deal.probability);
}

// ─── Pipeline funnel ────────────────────────────────────────────────────────

export interface FunnelStage {
  stageId: string | null;
  name: string;
  position: number;
  dealCount: number;
  totalUsd: number;
  weightedUsd: number;
  /** Deals that reached at least this stage, i.e. this stage or any later one. */
  reachedCount: number;
  /** Reached-here ÷ reached-previous, as a fraction. Null for the first stage. */
  conversionFromPrevious: number | null;
}

export interface PipelineFunnelReport {
  stages: FunnelStage[];
  unassigned: { dealCount: number; totalUsd: number };
  totals: { openCount: number; openUsd: number; weightedUsd: number };
  asOf: string;
}

/**
 * The funnel counts every deal that ever reached a stage — a won deal passed
 * through "Qualified" even though it no longer sits there. Stage-to-stage
 * conversion is therefore monotonic and never exceeds 100%.
 */
export function buildPipelineFunnel(stages: StageFact[], deals: DealFact[], asOf: Date = new Date()): PipelineFunnelReport {
  const ordered = [...stages].sort((a, b) => a.position - b.position);
  const open = deals.filter((deal) => isOpenDeal(deal.status));

  const reachedByStage = new Map<string, number>();
  for (const deal of deals) {
    if (!deal.stageId) continue;
    const position = deal.stagePosition ?? ordered.find((stage) => stage.id === deal.stageId)?.position ?? 0;
    for (const stage of ordered) {
      if (stage.position <= position) reachedByStage.set(stage.id, (reachedByStage.get(stage.id) ?? 0) + 1);
    }
  }

  let previousReached: number | null = null;
  const funnelStages: FunnelStage[] = ordered.map((stage) => {
    const openHere = open.filter((deal) => deal.stageId === stage.id);
    const reached = reachedByStage.get(stage.id) ?? 0;
    const conversion = previousReached === null ? null : rate(reached, previousReached);
    previousReached = reached;
    return {
      stageId: stage.id,
      name: stage.name,
      position: stage.position,
      dealCount: openHere.length,
      totalUsd: openHere.reduce((sum, deal) => sum + deal.amountUsd, 0),
      weightedUsd: openHere.reduce((sum, deal) => sum + weightedValue(deal), 0),
      reachedCount: reached,
      conversionFromPrevious: conversion,
    };
  });

  const unassigned = open.filter((deal) => !deal.stageId);
  return {
    stages: funnelStages,
    unassigned: {
      dealCount: unassigned.length,
      totalUsd: unassigned.reduce((sum, deal) => sum + deal.amountUsd, 0),
    },
    totals: {
      openCount: open.length,
      openUsd: open.reduce((sum, deal) => sum + deal.amountUsd, 0),
      weightedUsd: open.reduce((sum, deal) => sum + weightedValue(deal), 0),
    },
    asOf: asOf.toISOString(),
  };
}

// ─── Win / loss ─────────────────────────────────────────────────────────────

export interface WinLossReport {
  won: number;
  lost: number;
  open: number;
  wonUsd: number;
  lostUsd: number;
  winRate: number | null;
  avgWonUsd: number;
  avgLostUsd: number;
  avgSalesCycleDays: number | null;
  wonReasons: Array<{ reason: string; count: number }>;
  lostReasons: Array<{ reason: string; count: number }>;
}

function reasonTally(deals: DealFact[], pick: (deal: DealFact) => string | null): Array<{ reason: string; count: number }> {
  const tally = new Map<string, number>();
  for (const deal of deals) {
    const reason = (pick(deal) ?? '').trim();
    if (!reason) continue;
    tally.set(reason, (tally.get(reason) ?? 0) + 1);
  }
  return [...tally.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

export function buildWinLoss(deals: DealFact[]): WinLossReport {
  const won = deals.filter((deal) => deal.status === 'won');
  const lost = deals.filter((deal) => deal.status === 'lost');
  const open = deals.filter((deal) => isOpenDeal(deal.status));
  const cycles = won
    .filter((deal) => deal.closedAt)
    .map((deal) => daysBetween(deal.createdAt, deal.closedAt as Date));
  return {
    won: won.length,
    lost: lost.length,
    open: open.length,
    wonUsd: won.reduce((sum, deal) => sum + deal.amountUsd, 0),
    lostUsd: lost.reduce((sum, deal) => sum + deal.amountUsd, 0),
    winRate: rate(won.length, won.length + lost.length),
    avgWonUsd: won.length > 0 ? round(won.reduce((sum, deal) => sum + deal.amountUsd, 0) / won.length, 2) : 0,
    avgLostUsd: lost.length > 0 ? round(lost.reduce((sum, deal) => sum + deal.amountUsd, 0) / lost.length, 2) : 0,
    avgSalesCycleDays: cycles.length > 0 ? round(cycles.reduce((sum, value) => sum + value, 0) / cycles.length, 1) : null,
    wonReasons: reasonTally(won, (deal) => deal.wonReason),
    lostReasons: reasonTally(lost, (deal) => deal.lostReason),
  };
}

// ─── Revenue forecast ───────────────────────────────────────────────────────

export interface ForecastMonth {
  month: string;
  dealCount: number;
  totalUsd: number;
  weightedUsd: number;
}

export interface RevenueForecastReport {
  openUsd: number;
  weightedUsd: number;
  /** Open value on deals the operator has marked as at least 70% likely. */
  committedUsd: number;
  /** Open value on deals at least 40% likely, a softer bar than committed. */
  likelyUsd: number;
  wonToDateUsd: number;
  byMonth: ForecastMonth[];
  asOf: string;
}

/**
 * A three-tier forecast, which is what a sales lead actually reports: the
 * number they will defend (committed), the number they believe (likely), and
 * the whole open pipeline (best case). Deals with no expected close date are
 * grouped under "unscheduled" so they are never silently dropped.
 */
export function buildRevenueForecast(deals: DealFact[], asOf: Date = new Date()): RevenueForecastReport {
  const open = deals.filter((deal) => isOpenDeal(deal.status));
  const buckets = new Map<string, ForecastMonth>();
  for (const deal of open) {
    const key = deal.expectedCloseAt ? monthKey(deal.expectedCloseAt) : 'unscheduled';
    const bucket = buckets.get(key) ?? { month: key, dealCount: 0, totalUsd: 0, weightedUsd: 0 };
    bucket.dealCount += 1;
    bucket.totalUsd += deal.amountUsd;
    bucket.weightedUsd += weightedValue(deal);
    buckets.set(key, bucket);
  }
  const byMonth = [...buckets.values()].sort((a, b) => {
    if (a.month === 'unscheduled') return 1;
    if (b.month === 'unscheduled') return -1;
    return a.month.localeCompare(b.month);
  });
  const probabilityAtLeast = (floor: number) =>
    open
      .filter((deal) => deal.probability !== null && deal.probability >= floor)
      .reduce((sum, deal) => sum + deal.amountUsd, 0);
  return {
    openUsd: open.reduce((sum, deal) => sum + deal.amountUsd, 0),
    weightedUsd: open.reduce((sum, deal) => sum + weightedValue(deal), 0),
    committedUsd: probabilityAtLeast(0.7),
    likelyUsd: probabilityAtLeast(0.4),
    wonToDateUsd: deals.filter((deal) => deal.status === 'won').reduce((sum, deal) => sum + deal.amountUsd, 0),
    byMonth,
    asOf: asOf.toISOString(),
  };
}

// ─── Source attribution ─────────────────────────────────────────────────────

export interface SourceRow {
  source: string;
  dealCount: number;
  totalUsd: number;
  wonCount: number;
  wonUsd: number;
  winRate: number | null;
}

export function buildSourceAttribution(deals: DealFact[]): SourceRow[] {
  const buckets = new Map<string, DealFact[]>();
  for (const deal of deals) {
    const key = (deal.source ?? 'unknown').trim() || 'unknown';
    const list = buckets.get(key) ?? [];
    list.push(deal);
    buckets.set(key, list);
  }
  return [...buckets.entries()]
    .map(([source, list]) => {
      const won = list.filter((deal) => deal.status === 'won');
      const lost = list.filter((deal) => deal.status === 'lost');
      return {
        source,
        dealCount: list.length,
        totalUsd: list.reduce((sum, deal) => sum + deal.amountUsd, 0),
        wonCount: won.length,
        wonUsd: won.reduce((sum, deal) => sum + deal.amountUsd, 0),
        winRate: rate(won.length, won.length + lost.length),
      };
    })
    .sort((a, b) => b.totalUsd - a.totalUsd || a.source.localeCompare(b.source));
}

// ─── Activity ───────────────────────────────────────────────────────────────

export interface EmailActivity {
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  openRate: number | null;
  clickRate: number | null;
  bounceRate: number | null;
}

export interface CallActivity {
  total: number;
  connected: number;
  appointmentsBooked: number;
  byDisposition: Array<{ disposition: string; count: number }>;
}

export interface TaskActivity {
  open: number;
  completed: number;
  cancelled: number;
  overdue: number;
  completionRate: number | null;
}

export interface TimelineActivity {
  total: number;
  outbound: number;
  inbound: number;
  internal: number;
}

export interface ActivityReport {
  emails: EmailActivity;
  calls: CallActivity;
  tasks: TaskActivity;
  timeline: TimelineActivity;
}

export interface ActivityFacts {
  emailStatuses: Array<{ status: string; count: number }>;
  callDispositions: Array<{ disposition: string; count: number }>;
  taskStatuses: Array<{ status: string; count: number }>;
  overdueTasks: number;
  timelineDirections: Array<{ direction: string; count: number }>;
}

/**
 * A call "connected" when a person actually spoke with the agent, whatever
 * they decided: booked, callback, qualified, not interested, no decision, a
 * donation pledge/made, or a do-not-call demand. Voicemail, no_answer and
 * failed_to_dial never reached a person and are not connected. Shared by the
 * activity report and production reporting so the two never disagree.
 */
export const CONNECTED_DISPOSITIONS = [
  'appointment_booked',
  'callback_requested',
  'qualified',
  'not_interested',
  'no_decision',
  'donation_pledged',
  'donation_made',
  'dnc',
] as const;
const CONNECTED_DISPOSITION_SET = new Set<string>(CONNECTED_DISPOSITIONS);

/**
 * Engagement rates. `sent` is every accepted send; open/click/bounce are read
 * from the furthest status a row reached, so an opened-then-clicked email
 * counts once in each column rather than double-counting.
 */
export function buildActivity(facts: ActivityFacts): ActivityReport {
  const status = (name: string) => facts.emailStatuses.find((row) => row.status === name)?.count ?? 0;
  const delivered = status('delivered') + status('opened') + status('clicked');
  const opened = status('opened') + status('clicked');
  const clicked = status('clicked');
  const bounced = status('bounced');
  const complained = status('complained');
  const sent = delivered + bounced + complained + status('sent');

  const dispositions = [...facts.callDispositions].sort((a, b) => b.count - a.count || a.disposition.localeCompare(b.disposition));
  const callsTotal = dispositions.reduce((sum, row) => sum + row.count, 0);
  const connected = dispositions.filter((row) => CONNECTED_DISPOSITION_SET.has(row.disposition)).reduce((sum, row) => sum + row.count, 0);

  const taskStatus = (name: string) => facts.taskStatuses.find((row) => row.status === name)?.count ?? 0;
  const completed = taskStatus('done');
  const cancelled = taskStatus('cancelled');
  const openTasks = taskStatus('open');

  const direction = (name: string) => facts.timelineDirections.find((row) => row.direction === name)?.count ?? 0;
  const outbound = direction('outbound');
  const inbound = direction('inbound');
  const internal = direction('internal');

  return {
    emails: {
      sent,
      delivered,
      opened,
      clicked,
      bounced,
      complained,
      openRate: rate(opened, delivered),
      clickRate: rate(clicked, delivered),
      bounceRate: rate(bounced, sent),
    },
    calls: {
      total: callsTotal,
      connected,
      appointmentsBooked: status0(facts.callDispositions, 'appointment_booked'),
      byDisposition: dispositions,
    },
    tasks: {
      open: openTasks,
      completed,
      cancelled,
      overdue: facts.overdueTasks,
      completionRate: rate(completed, completed + openTasks),
    },
    timeline: {
      total: outbound + inbound + internal,
      outbound,
      inbound,
      internal,
    },
  };
}

function status0(rows: Array<{ disposition: string; count: number }>, name: string): number {
  return rows.find((row) => row.disposition === name)?.count ?? 0;
}

// ─── Contact growth ─────────────────────────────────────────────────────────

export interface ContactGrowthReport {
  total: number;
  newInRange: number;
  doNotContact: number;
  byLifecycle: Array<{ stage: string; count: number }>;
  byStatus: Array<{ status: string; count: number }>;
  byMonth: Array<{ month: string; count: number }>;
}

export interface ContactGrowthFacts {
  total: number;
  newInRange: number;
  doNotContact: number;
  byLifecycle: Array<{ stage: string; count: number }>;
  byStatus: Array<{ status: string; count: number }>;
  byMonth: Array<{ month: string; count: number }>;
}

/** Sorts the lifecycle buckets into the canonical prospect→churned order. */
const LIFECYCLE_ORDER = ['prospect', 'lead', 'qualified', 'client', 'churned'];

export function buildContactGrowth(facts: ContactGrowthFacts): ContactGrowthReport {
  const byLifecycle = [...facts.byLifecycle].sort((a, b) => {
    const ai = LIFECYCLE_ORDER.indexOf(a.stage);
    const bi = LIFECYCLE_ORDER.indexOf(b.stage);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a.stage.localeCompare(b.stage);
  });
  const byStatus = [...facts.byStatus].sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));
  const byMonth = [...facts.byMonth].sort((a, b) => a.month.localeCompare(b.month));
  return { ...facts, byLifecycle, byStatus, byMonth };
}

// ─── Combined overview ──────────────────────────────────────────────────────

export interface ReportingOverview {
  range: { from: string | null; to: string | null };
  funnel: PipelineFunnelReport;
  winLoss: WinLossReport;
  forecast: RevenueForecastReport;
  sources: SourceRow[];
  activity: ActivityReport;
  contacts: ContactGrowthReport;
  asOf: string;
}

// ─── Database readers ───────────────────────────────────────────────────────

function amountToNumber(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function loadDeals(range: ResolvedRange): Promise<DealFact[]> {
  const clauses = [eq(salesOpportunities.organizationId, CRM_ORGANIZATION_ID)];
  if (range.from) clauses.push(gte(salesOpportunities.createdAt, range.from));
  if (range.to) clauses.push(lt(salesOpportunities.createdAt, range.to));
  const rows = await db
    .select({
      id: salesOpportunities.id,
      status: salesOpportunities.status,
      amountCents: salesOpportunities.amountCents,
      probability: salesOpportunities.probability,
      source: salesOpportunities.source,
      stageId: salesOpportunities.stageId,
      stageName: pipelineStages.name,
      stagePosition: pipelineStages.position,
      expectedCloseAt: salesOpportunities.expectedCloseAt,
      closedAt: salesOpportunities.closedAt,
      createdAt: salesOpportunities.createdAt,
      wonReason: salesOpportunities.wonReason,
      lostReason: salesOpportunities.lostReason,
    })
    .from(salesOpportunities)
    .leftJoin(pipelineStages, eq(pipelineStages.id, salesOpportunities.stageId))
    .where(and(...clauses))
    .orderBy(asc(salesOpportunities.createdAt))
    .limit(5000);
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    amountUsd: amountToNumber(row.amountCents),
    probability: row.probability,
    source: row.source,
    stageId: row.stageId,
    stageName: row.stageName,
    stagePosition: row.stagePosition,
    expectedCloseAt: row.expectedCloseAt,
    closedAt: row.closedAt,
    createdAt: row.createdAt,
    wonReason: row.wonReason,
    lostReason: row.lostReason,
  }));
}

async function loadStages(): Promise<StageFact[]> {
  const rows = await db
    .select({ id: pipelineStages.id, name: pipelineStages.name, position: pipelineStages.position })
    .from(pipelineStages)
    .where(eq(pipelineStages.organizationId, CRM_ORGANIZATION_ID))
    .orderBy(asc(pipelineStages.position));
  return rows;
}

export async function pipelineFunnelReport(range: ReportingRange = {}): Promise<PipelineFunnelReport> {
  const resolved = resolveRange(range);
  const [stages, deals] = await Promise.all([loadStages(), loadDeals(resolved)]);
  return buildPipelineFunnel(stages, deals);
}

export async function winLossReport(range: ReportingRange = {}): Promise<WinLossReport> {
  return buildWinLoss(await loadDeals(resolveRange(range)));
}

export async function revenueForecastReport(range: ReportingRange = {}): Promise<RevenueForecastReport> {
  return buildRevenueForecast(await loadDeals(resolveRange(range)));
}

export async function sourceAttributionReport(range: ReportingRange = {}): Promise<SourceRow[]> {
  return buildSourceAttribution(await loadDeals(resolveRange(range)));
}

async function loadActivityFacts(range: ResolvedRange): Promise<ActivityFacts> {
  // email_sends and call_outcomes are single-tenant (no organization_id);
  // crm_tasks and contact_timeline are scoped to the CRM organization.
  const emailClauses = [];
  if (range.from) emailClauses.push(gte(emailSends.createdAt, range.from));
  if (range.to) emailClauses.push(lt(emailSends.createdAt, range.to));
  const callClauses = [];
  if (range.from) callClauses.push(gte(callOutcomes.createdAt, range.from));
  if (range.to) callClauses.push(lt(callOutcomes.createdAt, range.to));
  const timelineClauses = [eq(contactTimeline.organizationId, CRM_ORGANIZATION_ID)];
  if (range.from) timelineClauses.push(gte(contactTimeline.occurredAt, range.from));
  if (range.to) timelineClauses.push(lt(contactTimeline.occurredAt, range.to));

  const [emailRows, callRows, taskRows, overdueRows, timelineRows] = await Promise.all([
    db
      .select({ status: emailSends.status, count: sql<number>`count(*)::int` })
      .from(emailSends)
      .where(emailClauses.length > 0 ? and(...emailClauses) : undefined)
      .groupBy(emailSends.status),
    db
      .select({ disposition: callOutcomes.disposition, count: sql<number>`count(*)::int` })
      .from(callOutcomes)
      .where(callClauses.length > 0 ? and(...callClauses) : undefined)
      .groupBy(callOutcomes.disposition),
    db
      .select({ status: crmTasks.status, count: sql<number>`count(*)::int` })
      .from(crmTasks)
      .where(eq(crmTasks.organizationId, CRM_ORGANIZATION_ID))
      .groupBy(crmTasks.status),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(crmTasks)
      .where(and(eq(crmTasks.organizationId, CRM_ORGANIZATION_ID), eq(crmTasks.status, 'open'), lt(crmTasks.dueAt, new Date()))),
    db
      .select({ direction: contactTimeline.direction, count: sql<number>`count(*)::int` })
      .from(contactTimeline)
      .where(and(...timelineClauses))
      .groupBy(contactTimeline.direction),
  ]);
  return {
    emailStatuses: emailRows.map((row) => ({ status: row.status, count: Number(row.count) })),
    callDispositions: callRows.map((row) => ({ disposition: row.disposition, count: Number(row.count) })),
    taskStatuses: taskRows.map((row) => ({ status: row.status, count: Number(row.count) })),
    overdueTasks: Number(overdueRows[0]?.count ?? 0),
    timelineDirections: timelineRows.map((row) => ({ direction: row.direction, count: Number(row.count) })),
  };
}

export async function activityReport(range: ReportingRange = {}): Promise<ActivityReport> {
  return buildActivity(await loadActivityFacts(resolveRange(range)));
}

async function loadContactGrowthFacts(range: ResolvedRange): Promise<ContactGrowthFacts> {
  const org = eq(contacts.organizationId, CRM_ORGANIZATION_ID);
  const [totalRow, dncRow, newRow, lifecycleRows, statusRows, monthRows] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` }).from(contacts).where(org),
    db.select({ count: sql<number>`count(*)::int` }).from(contacts).where(and(org, eq(contacts.doNotContact, true))),
    range.from || range.to
      ? db
          .select({ count: sql<number>`count(*)::int` })
          .from(contacts)
          .where(and(org, range.from ? gte(contacts.createdAt, range.from) : undefined, range.to ? lt(contacts.createdAt, range.to) : undefined))
      : Promise.resolve([{ count: 0 }]),
    db
      .select({ stage: contacts.lifecycleStage, count: sql<number>`count(*)::int` })
      .from(contacts)
      .where(org)
      .groupBy(contacts.lifecycleStage),
    db
      .select({ status: contacts.status, count: sql<number>`count(*)::int` })
      .from(contacts)
      .where(org)
      .groupBy(contacts.status),
    db
      .select({
        month: sql<string>`to_char(date_trunc('month', ${contacts.createdAt}), 'YYYY-MM')`,
        count: sql<number>`count(*)::int`,
      })
      .from(contacts)
      .where(and(org, range.from ? gte(contacts.createdAt, range.from) : undefined, range.to ? lt(contacts.createdAt, range.to) : undefined))
      .groupBy(sql`date_trunc('month', ${contacts.createdAt})`),
  ]);
  return {
    total: Number(totalRow[0]?.count ?? 0),
    newInRange: Number(newRow[0]?.count ?? 0),
    doNotContact: Number(dncRow[0]?.count ?? 0),
    byLifecycle: lifecycleRows.map((row) => ({ stage: row.stage, count: Number(row.count) })),
    byStatus: statusRows.map((row) => ({ status: row.status, count: Number(row.count) })),
    byMonth: monthRows.map((row) => ({ month: row.month, count: Number(row.count) })),
  };
}

export async function contactGrowthReport(range: ReportingRange = {}): Promise<ContactGrowthReport> {
  return buildContactGrowth(await loadContactGrowthFacts(resolveRange(range)));
}

/**
 * Everything the dashboard's reporting page needs, in one round trip. Each
 * section is independent, so a failure in one does not blank the page.
 */
export async function reportingOverview(range: ReportingRange = {}): Promise<ReportingOverview> {
  const resolved = resolveRange(range);
  const [stages, deals, activity, contactsReport] = await Promise.all([
    loadStages(),
    loadDeals(resolved),
    loadActivityFacts(resolved).then(buildActivity),
    loadContactGrowthFacts(resolved).then(buildContactGrowth),
  ]);
  const asOf = new Date();
  return {
    range: { from: resolved.from ? resolved.from.toISOString() : null, to: resolved.to ? resolved.to.toISOString() : null },
    funnel: buildPipelineFunnel(stages, deals, asOf),
    winLoss: buildWinLoss(deals),
    forecast: buildRevenueForecast(deals, asOf),
    sources: buildSourceAttribution(deals),
    activity,
    contacts: contactsReport,
    asOf: asOf.toISOString(),
  };
}

// ─── Production (call outcomes by period) ───────────────────────────────────
//
// The daily/weekly/monthly production picture: how many calls each agent
// made, how many distinct contacts they actually reached, and what came of
// it (demos booked, callbacks, connected conversations, full disposition
// breakdown). Canonical source is call_outcomes — the one row every call
// flow writes (see briefing.ts) — bucketed by Chicago wall-clock period:
// date_trunc('week', ...) in Postgres starts on Monday, which is the sales
// week. `from`/`to` follow resolveRange: Chicago, end-exclusive.
//
// Definitions, so the dashboard and any agent reading this agree:
//   calls           distinct call_id in the bucket (every disposition,
//                   including failed_to_dial, so dispositions sum to calls)
//   contactsReached distinct matched contact (else phone number) among
//                   CONNECTED calls — people actually spoken to, not dials
//   demos           disposition = appointment_booked
//   callbacks       disposition = callback_requested
//   connected       disposition in CONNECTED_DISPOSITIONS (incl. qualified)
//
// Grouping dimensions:
//   agent     created_by_agent_id + call_kind (sales vs fundraising never mix)
//   contact   matched CRM contact (by phone, else the researched-lead legacy
//             link), falling back to the dialed number when unmatched
//   industry  coalesce(researched_leads.industry, 'Unknown') via lead_id
//   category  campaign segment subcategory, else the contact's first tag,
//             else 'Uncategorized'
//   none      one row per period (summary cards)
//
// The owner's rehearsal line is a real call_outcomes row like any other, so
// it is counted by default and only dropped when excludeInternal is true.

export const PRODUCTION_GRANULARITIES = ['day', 'week', 'month'] as const;
export type ProductionGranularity = (typeof PRODUCTION_GRANULARITIES)[number];

export const PRODUCTION_GROUP_BYS = ['none', 'agent', 'contact', 'industry', 'category'] as const;
export type ProductionGroupBy = (typeof PRODUCTION_GROUP_BYS)[number];

/** Owner rehearsal destination; excluded only when excludeInternal is true. */
export const PRODUCTION_INTERNAL_NUMBER = '+18328804970';

export interface ProductionReportParams extends ReportingRange {
  granularity?: string | null;
  groupBy?: string | null;
  /** e.g. 'sales' | 'fundraising'; null/'all' means every call kind. */
  callKind?: string | null;
  excludeInternal?: boolean | string | null;
}

export interface NormalizedProductionParams {
  granularity: ProductionGranularity;
  groupBy: ProductionGroupBy;
  callKind: string | null;
  excludeInternal: boolean;
  range: ResolvedRange;
}

/** Validate/normalize production params. Throws RangeError on a bad value so
 *  the route can answer 400 instead of silently reporting the wrong slice. */
export function normalizeProductionParams(params: ProductionReportParams = {}): NormalizedProductionParams {
  const granularity = (params.granularity ?? 'day').toLowerCase();
  if (!(PRODUCTION_GRANULARITIES as readonly string[]).includes(granularity)) {
    throw new RangeError(`granularity must be one of ${PRODUCTION_GRANULARITIES.join(', ')}`);
  }
  const groupBy = (params.groupBy ?? 'agent').toLowerCase();
  if (!(PRODUCTION_GROUP_BYS as readonly string[]).includes(groupBy)) {
    throw new RangeError(`groupBy must be one of ${PRODUCTION_GROUP_BYS.join(', ')}`);
  }
  const rawKind = params.callKind?.trim().toLowerCase() || null;
  const callKind = rawKind === 'all' ? null : rawKind;
  if (callKind !== null && !/^[a-z][a-z0-9_]*$/.test(callKind)) {
    throw new RangeError('callKind must be a call kind such as sales or fundraising');
  }
  const excludeInternal =
    params.excludeInternal === true || params.excludeInternal === 'true' || params.excludeInternal === '1';
  return {
    granularity: granularity as ProductionGranularity,
    groupBy: groupBy as ProductionGroupBy,
    callKind,
    excludeInternal,
    range: resolveRange(params),
  };
}

export interface ProductionMetrics {
  calls: number;
  contactsReached: number;
  demos: number;
  callbacks: number;
  connected: number;
  dispositions: Record<string, number>;
}

export interface ProductionRow extends ProductionMetrics {
  /** Chicago period start date, YYYY-MM-DD (Monday for week, 1st for month). */
  period: string;
  /** The same period start as a UTC instant (Chicago midnight). */
  periodStart: string;
  groupKey: string;
  groupLabel: string;
  agentId: string | null;
  callKind: string | null;
  contactId: string | null;
  phone: string | null;
}

export interface ProductionReport {
  timezone: string;
  granularity: ProductionGranularity;
  groupBy: ProductionGroupBy;
  callKind: string | null;
  excludeInternal: boolean;
  range: { from: string | null; to: string | null };
  rows: ProductionRow[];
  /** Whole-range totals; contactsReached is distinct across the range, so it
   *  is not the sum of the per-period rows. */
  totals: ProductionMetrics;
  asOf: string;
}

interface ProductionDbRow {
  period: string | null;
  group_key: string;
  group_label: string;
  agent_id: string | null;
  call_kind: string | null;
  contact_id: string | null;
  phone: string | null;
  calls: number;
  contacts_reached: number;
  demos: number;
  callbacks: number;
  connected: number;
  dispositions: Record<string, number> | null;
}

function productionGroupExpressions(groupBy: ProductionGroupBy) {
  switch (groupBy) {
    case 'agent':
      return {
        key: sql`coalesce(nullif(btrim(co.created_by_agent_id), ''), '(unknown agent)') || '|' || co.call_kind`,
        label: sql`coalesce(nullif(btrim(co.created_by_agent_id), ''), '(unknown agent)') || ' · ' || co.call_kind`,
        agentId: sql`coalesce(nullif(btrim(co.created_by_agent_id), ''), '(unknown agent)')`,
        callKind: sql`co.call_kind`,
        contactId: sql`null::uuid`,
        phone: sql`null::text`,
      };
    case 'contact':
      return {
        key: sql`coalesce(contact.id::text, co.customer_number)`,
        label: sql`coalesce(contact.name, contact.organization_name, nullif(btrim(co.customer_name), ''), co.customer_number)`,
        agentId: sql`null::text`,
        callKind: sql`null::text`,
        contactId: sql`contact.id`,
        phone: sql`co.customer_number`,
      };
    case 'industry':
      return {
        key: sql`coalesce(nullif(btrim(rl.industry), ''), 'Unknown')`,
        label: sql`coalesce(nullif(btrim(rl.industry), ''), 'Unknown')`,
        agentId: sql`null::text`,
        callKind: sql`null::text`,
        contactId: sql`null::uuid`,
        phone: sql`null::text`,
      };
    case 'category':
      return {
        key: sql`coalesce(nullif(btrim(seg.subcategory), ''), contact.tag, 'Uncategorized')`,
        label: sql`coalesce(nullif(btrim(seg.subcategory), ''), contact.tag, 'Uncategorized')`,
        agentId: sql`null::text`,
        callKind: sql`null::text`,
        contactId: sql`null::uuid`,
        phone: sql`null::text`,
      };
    case 'none':
      return {
        key: sql`'all'`,
        label: sql`'All calls'`,
        agentId: sql`null::text`,
        callKind: sql`null::text`,
        contactId: sql`null::uuid`,
        phone: sql`null::text`,
      };
  }
}

function productionEnrichedCte(params: NormalizedProductionParams) {
  const group = productionGroupExpressions(params.groupBy);
  const filters = [sql`true`];
  if (params.range.from) filters.push(sql`co.created_at >= ${params.range.from.toISOString()}::timestamptz`);
  if (params.range.to) filters.push(sql`co.created_at < ${params.range.to.toISOString()}::timestamptz`);
  if (params.callKind) filters.push(sql`co.call_kind = ${params.callKind}`);
  if (params.excludeInternal) filters.push(sql`co.customer_number <> ${PRODUCTION_INTERNAL_NUMBER}`);
  return sql`
    enriched AS (
      SELECT
        co.call_id,
        co.disposition,
        co.customer_number,
        date_trunc(${params.granularity}, co.created_at AT TIME ZONE ${CRM_DISPLAY_TIMEZONE}) AS period,
        contact.id AS contact_id,
        (${group.key}) AS group_key,
        (${group.label}) AS group_label,
        (${group.agentId}) AS agent_id,
        (${group.callKind}) AS group_call_kind,
        (${group.contactId}) AS group_contact_id,
        (${group.phone}) AS group_phone
      FROM call_outcomes co
      LEFT JOIN researched_leads rl ON rl.id = co.lead_id
      LEFT JOIN campaign_segments seg ON seg.id = rl.campaign_segment_id
      LEFT JOIN LATERAL (
        SELECT
          c.id,
          nullif(btrim(concat_ws(' ', c.first_name, c.last_name)), '') AS name,
          nullif(btrim(c.organization_name), '') AS organization_name,
          (SELECT nullif(btrim(t), '') FROM unnest(c.tags) AS t WHERE btrim(t) <> '' LIMIT 1) AS tag
        FROM contacts c
        WHERE c.organization_id = ${CRM_ORGANIZATION_ID}
          AND (
            c.phone_e164 = co.customer_number
            OR c.id = (
              SELECT ll.contact_id FROM crm_legacy_links ll
              WHERE ll.source_table = 'researched_leads' AND ll.source_id = co.lead_id
            )
          )
        ORDER BY (c.phone_e164 = co.customer_number) DESC
        LIMIT 1
      ) contact ON true
      WHERE ${sql.join(filters, sql` AND `)}
    )`;
}

function productionMetricsSelect() {
  const connectedList = sql.join(
    CONNECTED_DISPOSITIONS.map((disposition) => sql`${disposition}`),
    sql`, `,
  );
  return sql`
    count(DISTINCT call_id)::int AS calls,
    count(DISTINCT CASE WHEN disposition IN (${connectedList})
      THEN coalesce(contact_id::text, customer_number) END)::int AS contacts_reached,
    count(DISTINCT call_id) FILTER (WHERE disposition = 'appointment_booked')::int AS demos,
    count(DISTINCT call_id) FILTER (WHERE disposition = 'callback_requested')::int AS callbacks,
    count(DISTINCT call_id) FILTER (WHERE disposition IN (${connectedList}))::int AS connected`;
}

const ZERO_METRICS: ProductionMetrics = {
  calls: 0,
  contactsReached: 0,
  demos: 0,
  callbacks: 0,
  connected: 0,
  dispositions: {},
};

function toMetrics(row: ProductionDbRow | undefined): ProductionMetrics {
  if (!row) return { ...ZERO_METRICS, dispositions: {} };
  return {
    calls: Number(row.calls) || 0,
    contactsReached: Number(row.contacts_reached) || 0,
    demos: Number(row.demos) || 0,
    callbacks: Number(row.callbacks) || 0,
    connected: Number(row.connected) || 0,
    dispositions: row.dispositions ?? {},
  };
}

export async function productionReport(params: ProductionReportParams = {}): Promise<ProductionReport> {
  const normalized = normalizeProductionParams(params);
  const [rowResult, totalResult] = await Promise.all([
    db.execute(sql`
      WITH ${productionEnrichedCte(normalized)}
      SELECT
        to_char(period, 'YYYY-MM-DD') AS period,
        group_key,
        max(group_label) AS group_label,
        max(agent_id) AS agent_id,
        max(group_call_kind) AS call_kind,
        max(group_contact_id::text)::uuid AS contact_id,
        max(group_phone) AS phone,
        ${productionMetricsSelect()},
        (
          SELECT coalesce(jsonb_object_agg(d.disposition, d.n), '{}'::jsonb)
          FROM (
            SELECT disposition, count(DISTINCT call_id)::int AS n
            FROM enriched e2
            WHERE e2.period = enriched.period AND e2.group_key = enriched.group_key
            GROUP BY disposition
          ) d
        ) AS dispositions
      FROM enriched
      GROUP BY period, group_key
      ORDER BY period ASC, calls DESC, group_label ASC
    `),
    db.execute(sql`
      WITH ${productionEnrichedCte(normalized)}
      SELECT
        null::text AS period,
        'all' AS group_key,
        'All calls' AS group_label,
        null::text AS agent_id,
        null::text AS call_kind,
        null::uuid AS contact_id,
        null::text AS phone,
        ${productionMetricsSelect()},
        (
          SELECT coalesce(jsonb_object_agg(d.disposition, d.n), '{}'::jsonb)
          FROM (
            SELECT disposition, count(DISTINCT call_id)::int AS n
            FROM enriched
            GROUP BY disposition
          ) d
        ) AS dispositions
      FROM enriched
    `),
  ]);
  const dbRows = rowResult as unknown as ProductionDbRow[];
  const totalRows = totalResult as unknown as ProductionDbRow[];
  return {
    timezone: CRM_DISPLAY_TIMEZONE,
    granularity: normalized.granularity,
    groupBy: normalized.groupBy,
    callKind: normalized.callKind,
    excludeInternal: normalized.excludeInternal,
    range: {
      from: normalized.range.from ? normalized.range.from.toISOString() : null,
      to: normalized.range.to ? normalized.range.to.toISOString() : null,
    },
    rows: dbRows.map((row) => {
      const period = row.period ?? '';
      const [year, month, day] = period.split('-').map(Number);
      return {
        period,
        periodStart: zonedTimeToUtc(year, month, day, 0, 0, CRM_DISPLAY_TIMEZONE).toISOString(),
        groupKey: row.group_key,
        groupLabel: row.group_label,
        agentId: row.agent_id,
        callKind: row.call_kind,
        contactId: row.contact_id,
        phone: row.phone,
        ...toMetrics(row),
      };
    }),
    totals: toMetrics(totalRows[0]),
    asOf: new Date().toISOString(),
  };
}
