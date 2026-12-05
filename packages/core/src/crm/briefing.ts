/**
 * APEX Briefing: the "show the work as it happens" strip.
 *
 * Canonical call source (confirmed against 3587932): `call_outcomes`.
 * Every live call flow writes it (Vapi end-of-call, Telnyx assistant,
 * Cartesia sales/fundraising, CRM store), CRM reporting counts it, and the
 * Call Log panel reads it as the attempt+outcome history. The revenue-ops
 * `calls` table is only written by the campaign voice-router/webhook path
 * and `line_calls` is line-lamp activity; neither is read here and the
 * three are NEVER summed (that would double-count the same call).
 *
 * Reconciliation contract: every counter and headline count is the length
 * of `selectBriefingRecords(...)` for its kind/filter, and the records
 * endpoint returns that same selection. There is no second counting query.
 *
 * Answered mapping is disposition-based because call_outcomes has no
 * answeredAt: attempted = distinct callId with disposition !=
 * 'failed_to_dial' (that row is written before any dial); answered =
 * dispositions that only occur once someone/something picked up
 * (voicemail included, and labelled separately in headlines).
 * 'no_answer' and unknown dispositions are attempted, not answered.
 */
import { and, eq, gte, isNull, lt, or } from 'drizzle-orm';
import {
  calendarBookingSettings,
  callOutcomes,
  contacts,
  db,
  emailSends,
  researchedLeads,
  salesOpportunities,
} from '@workspace/db';
import { zonedParts, zonedTimeToUtc } from '../calendar/time.js';
import { CRM_DISPLAY_TIMEZONE, CRM_ORGANIZATION_ID } from './pure.js';

export type BriefingRange = 'today' | 'week';
export type BriefingRecordKind =
  | 'calls_attempted'
  | 'calls_answered'
  | 'contacts_added'
  | 'leads_found'
  | 'leads_verified'
  | 'emails_requested'
  | 'emails_delivered'
  | 'deals_won'
  | 'appointments_booked';

export const BRIEFING_RECORD_KINDS: BriefingRecordKind[] = [
  'calls_attempted', 'calls_answered', 'contacts_added', 'leads_found',
  'leads_verified', 'emails_requested', 'emails_delivered', 'deals_won',
  'appointments_booked',
];

export interface BriefingWindow { from: Date; to: Date }

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Half-open [from, to) window in the account timezone. Today = local
 * calendar day; week = local Monday 00:00 to next Monday 00:00. Built from
 * zoned wall-clock conversion, so DST days are 23h/25h, never +24h math.
 */
export function briefingWindow(range: BriefingRange, now: Date, timezone: string): BriefingWindow {
  const parts = zonedParts(now, timezone);
  if (range === 'today') {
    return {
      from: zonedTimeToUtc(parts.year, parts.month, parts.day, 0, 0, timezone),
      to: zonedTimeToUtc(parts.year, parts.month, parts.day + 1, 0, 0, timezone),
    };
  }
  const daysSinceMonday = (parts.weekday + 6) % 7;
  return {
    from: zonedTimeToUtc(parts.year, parts.month, parts.day - daysSinceMonday, 0, 0, timezone),
    to: zonedTimeToUtc(parts.year, parts.month, parts.day - daysSinceMonday + 7, 0, 0, timezone),
  };
}

// ─── Facts (plain rows; null section = that source was unavailable) ─────────

export interface BriefingCallFact {
  id: string; callId: string; disposition: string;
  customerName: string | null; customerNumber: string; createdAt: Date;
}
export interface BriefingContactFact {
  id: string; label: string; source: string | null; city: string | null;
  status: string; createdAt: Date;
}
export interface BriefingLeadFact {
  id: string; companyName: string; website: string | null; city: string | null;
  source: string | null; discoveredAt: Date | null; createdAt: Date;
  qualifiedAt: Date | null; pipelineState: string;
}
export interface BriefingEmailFact {
  id: string; subject: string; status: string;
  createdAt: Date; deliveredAt: Date | null;
}
export interface BriefingDealFact {
  id: string; name: string; status: string; closedAt: Date | null; source: string | null;
}

export interface BriefingFacts {
  calls: BriefingCallFact[] | null;
  contacts: BriefingContactFact[] | null;
  leads: BriefingLeadFact[] | null;
  emails: BriefingEmailFact[] | null;
  deals: BriefingDealFact[] | null;
}

export interface BriefingDrill {
  kind: BriefingRecordKind;
  city?: string;
  source?: string;
  disposition?: string;
}

export interface BriefingRecord {
  id: string; label: string; at: string;
  area: string | null; source: string | null; status: string | null;
}

export interface BriefingHeadline {
  id: string; text: string; count: number;
  area: string | null; source: string | null; drill: BriefingDrill;
}

export interface BriefingOutcome {
  id: string; text: string; count: number; drill: BriefingDrill;
}

export interface Briefing {
  timezone: string;
  range: BriefingRange;
  window: { from: string; to: string };
  generatedAt: string;
  status: 'ok' | 'no_activity' | 'unavailable';
  counters: {
    callsAttempted: number | null;
    callsAnswered: number | null;
    contactsAdded: number | null;
    uniqueLeadsFound: number | null;
  };
  counterSources: Record<string, string>;
  headlines: BriefingHeadline[];
  outcomes: BriefingOutcome[];
  /** Inline only; v1 briefing never pops anything up. */
  urgent: Array<{ id: string; text: string; drill: BriefingDrill }>;
}

const ANSWERED_DISPOSITIONS = new Set([
  'appointment_booked', 'callback_requested', 'not_interested', 'voicemail',
  'no_decision', 'qualified', 'donation_pledged', 'donation_made', 'dnc',
]);

const inWindow = (at: Date | null, w: BriefingWindow): boolean =>
  at !== null && at >= w.from && at < w.to;

/** Normalized dedupe key for a lead: domain, else company|city, else row id. */
export function leadDedupeKey(lead: BriefingLeadFact): string {
  const website = (lead.website ?? '').trim().toLowerCase();
  if (website) {
    const domain = website
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split(/[/?#]/)[0]
      ?.replace(/:\d+$/, '');
    if (domain) return `domain:${domain}`;
  }
  const company = lead.companyName.trim().toLowerCase();
  const city = (lead.city ?? '').trim().toLowerCase();
  if (company) return `company:${company}|${city}`;
  return `id:${lead.id}`;
}

const leadFoundAt = (lead: BriefingLeadFact): Date => lead.discoveredAt ?? lead.createdAt;

/**
 * THE predicate builder. Counters, headlines, outcomes and the records
 * endpoint all derive from this one selection, so they reconcile by
 * construction. `source: ''` in a filter means "source is null/empty".
 */
export function selectBriefingRecords(
  facts: BriefingFacts,
  window: BriefingWindow,
  drill: BriefingDrill,
): BriefingRecord[] | null {
  const matches = (area: string | null, source: string | null, status: string | null): boolean => {
    if (drill.city !== undefined && (area ?? '') !== drill.city) return false;
    if (drill.source !== undefined && (source ?? '') !== drill.source) return false;
    if (drill.disposition !== undefined && (status ?? '') !== drill.disposition) return false;
    return true;
  };
  const sort = (records: BriefingRecord[]): BriefingRecord[] =>
    records.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));

  switch (drill.kind) {
    case 'calls_attempted':
    case 'calls_answered':
    case 'appointments_booked': {
      if (facts.calls === null) return null;
      const byCallId = new Map<string, BriefingCallFact>();
      for (const call of facts.calls) {
        if (!inWindow(call.createdAt, window)) continue;
        if (call.disposition === 'failed_to_dial') continue; // requested, never dialed
        const prior = byCallId.get(call.callId);
        if (!prior || call.createdAt < prior.createdAt) byCallId.set(call.callId, call);
      }
      return sort([...byCallId.values()]
        .filter((call) =>
          drill.kind === 'calls_attempted' ? true
          : drill.kind === 'calls_answered' ? ANSWERED_DISPOSITIONS.has(call.disposition)
          : call.disposition === 'appointment_booked')
        .filter((call) => matches(null, null, call.disposition))
        .map((call) => ({
          id: call.id,
          label: call.customerName?.trim() || call.customerNumber,
          at: call.createdAt.toISOString(),
          area: null, source: null, status: call.disposition,
        })));
    }
    case 'contacts_added': {
      if (facts.contacts === null) return null;
      return sort(facts.contacts
        .filter((c) => inWindow(c.createdAt, window) && c.status !== 'archived')
        .filter((c) => matches(c.city, c.source, c.status))
        .map((c) => ({
          id: c.id, label: c.label, at: c.createdAt.toISOString(),
          area: c.city, source: c.source, status: c.status,
        })));
    }
    case 'leads_found': {
      if (facts.leads === null) return null;
      // One representative per dedupe key: the earliest discovery overall.
      // Rediscovery in a later window never recounts.
      const earliest = new Map<string, BriefingLeadFact>();
      for (const lead of facts.leads) {
        const key = leadDedupeKey(lead);
        const prior = earliest.get(key);
        if (!prior || leadFoundAt(lead) < leadFoundAt(prior)) earliest.set(key, lead);
      }
      return sort([...earliest.values()]
        .filter((lead) => inWindow(leadFoundAt(lead), window))
        .filter((lead) => matches(lead.city, lead.source, lead.pipelineState))
        .map((lead) => ({
          id: lead.id, label: lead.companyName, at: leadFoundAt(lead).toISOString(),
          area: lead.city, source: lead.source, status: lead.pipelineState,
        })));
    }
    case 'leads_verified': {
      if (facts.leads === null) return null;
      // Found != verified: qualifiedAt in window, deduped the same way.
      const seen = new Set<string>();
      const verified: BriefingLeadFact[] = [];
      for (const lead of [...facts.leads].sort((a, b) => leadFoundAt(a).getTime() - leadFoundAt(b).getTime())) {
        if (!inWindow(lead.qualifiedAt, window)) continue;
        const key = leadDedupeKey(lead);
        if (seen.has(key)) continue;
        seen.add(key);
        verified.push(lead);
      }
      return sort(verified
        .filter((lead) => matches(lead.city, lead.source, lead.pipelineState))
        .map((lead) => ({
          id: lead.id, label: lead.companyName, at: (lead.qualifiedAt as Date).toISOString(),
          area: lead.city, source: lead.source, status: lead.pipelineState,
        })));
    }
    case 'emails_requested':
    case 'emails_delivered': {
      if (facts.emails === null) return null;
      // Requested vs delivered stay separate, never merged: requested =
      // queued/sent rows created in window; delivered = deliveredAt in
      // window (delivered/opened/clicked all carry deliveredAt).
      return sort(facts.emails
        .filter((email) => drill.kind === 'emails_requested'
          ? (email.status === 'queued' || email.status === 'sent') && inWindow(email.createdAt, window)
          : inWindow(email.deliveredAt, window))
        .filter((email) => matches(null, null, email.status))
        .map((email) => ({
          id: email.id, label: email.subject,
          at: (drill.kind === 'emails_delivered' ? (email.deliveredAt as Date) : email.createdAt).toISOString(),
          area: null, source: null, status: email.status,
        })));
    }
    case 'deals_won': {
      if (facts.deals === null) return null;
      return sort(facts.deals
        .filter((deal) => deal.status === 'won' && inWindow(deal.closedAt, window))
        .filter((deal) => matches(null, deal.source, deal.status))
        .map((deal) => ({
          id: deal.id, label: deal.name, at: (deal.closedAt as Date).toISOString(),
          area: null, source: deal.source, status: deal.status,
        })));
    }
  }
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

function buildHeadlines(facts: BriefingFacts, window: BriefingWindow): BriefingHeadline[] {
  const headlines: BriefingHeadline[] = [];
  const add = (h: BriefingHeadline) => { if (h.count > 0) headlines.push(h); };

  // Leads by city (+ source only when the whole group shares one source).
  const found = selectBriefingRecords(facts, window, { kind: 'leads_found' });
  if (found) {
    const byCity = new Map<string, BriefingRecord[]>();
    for (const record of found) {
      if (!record.area) continue; // unknown area is never invented into a city
      byCity.set(record.area, [...(byCity.get(record.area) ?? []), record]);
    }
    for (const [city, records] of byCity) {
      const sources = new Set(records.map((r) => r.source ?? ''));
      const source = sources.size === 1 ? [...sources][0] : undefined;
      add({
        id: `leads:${city}:${source ?? ''}`,
        text: `${records.length} new ${plural(records.length, 'lead', 'leads')} found in ${city}`
          + (source ? ` via ${source}` : ''),
        count: records.length, area: city, source: source || null,
        drill: { kind: 'leads_found', city, ...(source !== undefined ? { source } : {}) },
      });
    }
  }

  const verified = selectBriefingRecords(facts, window, { kind: 'leads_verified' });
  if (verified) add({
    id: 'leads-verified',
    text: `${verified.length} ${plural(verified.length, 'lead', 'leads')} qualified`,
    count: verified.length, area: null, source: null, drill: { kind: 'leads_verified' },
  });

  const contactsAdded = selectBriefingRecords(facts, window, { kind: 'contacts_added' });
  if (contactsAdded) {
    const bySource = new Map<string, number>();
    for (const record of contactsAdded) {
      const key = record.source ?? '';
      bySource.set(key, (bySource.get(key) ?? 0) + 1);
    }
    for (const [source, count] of bySource) {
      add({
        id: `contacts:${source}`,
        text: `${count} ${plural(count, 'contact', 'contacts')} added` + (source ? ` via ${source}` : ''),
        count, area: null, source: source || null,
        drill: { kind: 'contacts_added', source },
      });
    }
  }

  for (const [disposition, label] of [
    ['appointment_booked', 'appointment booked'],
    ['callback_requested', 'callback requested'],
    ['voicemail', 'call reached voicemail'],
  ] as const) {
    const records = selectBriefingRecords(facts, window, { kind: 'calls_answered', disposition });
    if (records) add({
      id: `calls:${disposition}`,
      text: disposition === 'voicemail'
        ? `${records.length} ${plural(records.length, 'call', 'calls')} reached voicemail`
        : `${records.length} ${plural(records.length, label, `${label}s`)}`,
      count: records.length, area: null, source: null,
      drill: { kind: 'calls_answered', disposition },
    });
  }

  const delivered = selectBriefingRecords(facts, window, { kind: 'emails_delivered' });
  if (delivered) add({
    id: 'emails-delivered',
    text: `${delivered.length} ${plural(delivered.length, 'email', 'emails')} delivered`,
    count: delivered.length, area: null, source: null, drill: { kind: 'emails_delivered' },
  });
  const requested = selectBriefingRecords(facts, window, { kind: 'emails_requested' });
  if (requested) add({
    id: 'emails-requested',
    text: `${requested.length} ${plural(requested.length, 'email', 'emails')} requested`,
    count: requested.length, area: null, source: null, drill: { kind: 'emails_requested' },
  });

  return headlines.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).slice(0, 8);
}

function buildOutcomes(facts: BriefingFacts, window: BriefingWindow): BriefingOutcome[] {
  // Ranked ahead of raw volume, at most 3, never padded. Webinar replay is
  // omitted: no replay-ready field exists on 3587932, so it is not invented.
  const outcomes: BriefingOutcome[] = [];
  const deals = selectBriefingRecords(facts, window, { kind: 'deals_won' });
  if (deals && deals.length > 0) outcomes.push({
    id: 'deals-won',
    text: `${deals.length} ${plural(deals.length, 'deal', 'deals')} won`,
    count: deals.length, drill: { kind: 'deals_won' },
  });
  const appointments = selectBriefingRecords(facts, window, { kind: 'appointments_booked' });
  if (appointments && appointments.length > 0) outcomes.push({
    id: 'appointments-booked',
    text: `${appointments.length} ${plural(appointments.length, 'appointment', 'appointments')} booked`,
    count: appointments.length, drill: { kind: 'appointments_booked' },
  });
  const verified = selectBriefingRecords(facts, window, { kind: 'leads_verified' });
  if (verified && verified.length > 0) outcomes.push({
    id: 'leads-qualified',
    text: `${verified.length} ${plural(verified.length, 'lead', 'leads')} qualified`,
    count: verified.length, drill: { kind: 'leads_verified' },
  });
  return outcomes.slice(0, 3);
}

export function buildBriefing(
  facts: BriefingFacts,
  range: BriefingRange,
  window: BriefingWindow,
  timezone: string,
  generatedAt: Date = new Date(),
): Briefing {
  const count = (kind: BriefingRecordKind): number | null =>
    selectBriefingRecords(facts, window, { kind })?.length ?? null;
  const counters = {
    callsAttempted: count('calls_attempted'),
    callsAnswered: count('calls_answered'),
    contactsAdded: count('contacts_added'),
    uniqueLeadsFound: count('leads_found'),
  };
  const values = Object.values(counters);
  const headlines = buildHeadlines(facts, window);
  const status: Briefing['status'] =
    values.every((v) => v === null) ? 'unavailable'
    : values.every((v) => v === 0 || v === null) && headlines.length === 0 ? 'no_activity'
    : 'ok';
  return {
    timezone,
    range,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    generatedAt: generatedAt.toISOString(),
    status,
    counters,
    counterSources: {
      callsAttempted: 'call_outcomes: distinct call_id, disposition != failed_to_dial',
      callsAnswered: 'call_outcomes: attempted with an answered disposition (voicemail included)',
      contactsAdded: 'contacts: organization apex, status != archived, created_at in window',
      uniqueLeadsFound: 'researched_leads: deduped by domain else company|city, earliest discovery in window',
    },
    headlines,
    outcomes: range === 'week' ? buildOutcomes(facts, window) : [],
    urgent: [],
  };
}

// ─── Database loader (each section independent: one failure != blank strip) ──

async function section<T>(load: () => Promise<T>): Promise<T | null> {
  try {
    return await load();
  } catch (err) {
    console.error('[briefing] section unavailable:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

export async function loadBriefingFacts(window: BriefingWindow): Promise<BriefingFacts> {
  const [calls, contactsRows, leads, emails, deals] = await Promise.all([
    section(async () => (await db
      .select({
        id: callOutcomes.id, callId: callOutcomes.callId,
        disposition: callOutcomes.disposition,
        customerName: callOutcomes.customerName,
        customerNumber: callOutcomes.customerNumber,
        createdAt: callOutcomes.createdAt,
      })
      .from(callOutcomes)
      .where(and(gte(callOutcomes.createdAt, window.from), lt(callOutcomes.createdAt, window.to))))),
    section(async () => (await db
      .select({
        id: contacts.id, firstName: contacts.firstName, lastName: contacts.lastName,
        organizationName: contacts.organizationName, email: contacts.email,
        source: contacts.source, city: contacts.city,
        status: contacts.status, createdAt: contacts.createdAt,
      })
      .from(contacts)
      .where(and(
        eq(contacts.organizationId, CRM_ORGANIZATION_ID),
        gte(contacts.createdAt, window.from), lt(contacts.createdAt, window.to),
      ))).map((row) => ({
        id: row.id,
        label: [row.firstName, row.lastName].filter(Boolean).join(' ').trim()
          || row.organizationName || row.email || row.id,
        source: row.source, city: row.city, status: row.status, createdAt: row.createdAt,
      }))),
    section(async () => db
      .select({
        id: researchedLeads.id, companyName: researchedLeads.companyName,
        website: researchedLeads.website, city: researchedLeads.city,
        source: researchedLeads.source, discoveredAt: researchedLeads.discoveredAt,
        createdAt: researchedLeads.createdAt, qualifiedAt: researchedLeads.qualifiedAt,
        pipelineState: researchedLeads.pipelineState,
      })
      .from(researchedLeads)
      // History before the window is required for earliest-discovery dedupe.
      .where(or(
        lt(researchedLeads.discoveredAt, window.to),
        and(isNull(researchedLeads.discoveredAt), lt(researchedLeads.createdAt, window.to)),
        and(gte(researchedLeads.qualifiedAt, window.from), lt(researchedLeads.qualifiedAt, window.to)),
      ))),
    section(async () => db
      .select({
        id: emailSends.id, subject: emailSends.subject, status: emailSends.status,
        createdAt: emailSends.createdAt, deliveredAt: emailSends.deliveredAt,
      })
      .from(emailSends)
      .where(or(
        and(gte(emailSends.createdAt, window.from), lt(emailSends.createdAt, window.to)),
        and(gte(emailSends.deliveredAt, window.from), lt(emailSends.deliveredAt, window.to)),
      ))),
    section(async () => db
      .select({
        id: salesOpportunities.id, name: salesOpportunities.name,
        status: salesOpportunities.status, closedAt: salesOpportunities.closedAt,
        source: salesOpportunities.source,
      })
      .from(salesOpportunities)
      .where(and(
        eq(salesOpportunities.organizationId, CRM_ORGANIZATION_ID),
        eq(salesOpportunities.status, 'won'),
        gte(salesOpportunities.closedAt, window.from),
        lt(salesOpportunities.closedAt, window.to),
      ))),
  ]);
  return { calls, contacts: contactsRows, leads, emails, deals };
}

/** Account timezone: calendar settings when readable, else CRM display tz. */
export async function resolveBriefingTimezone(): Promise<string> {
  try {
    const [row] = await db
      .select({ timezone: calendarBookingSettings.timezone })
      .from(calendarBookingSettings)
      .where(eq(calendarBookingSettings.organizationId, CRM_ORGANIZATION_ID))
      .limit(1);
    if (row?.timezone) return row.timezone;
  } catch {
    // Fall through to the CRM display timezone.
  }
  return CRM_DISPLAY_TIMEZONE;
}

const unavailableFacts: BriefingFacts = { calls: null, contacts: null, leads: null, emails: null, deals: null };

export async function briefingReport(range: BriefingRange, now: Date = new Date()): Promise<Briefing> {
  const timezone = await resolveBriefingTimezone();
  if (!isValidTimezone(timezone)) {
    // Never guess a window from an invalid timezone.
    return buildBriefing(unavailableFacts, range, { from: now, to: now }, timezone, now);
  }
  const window = briefingWindow(range, now, timezone);
  return buildBriefing(await loadBriefingFacts(window), range, window, timezone, now);
}

export async function briefingRecordsReport(
  range: BriefingRange,
  drill: BriefingDrill,
  limit: number,
  offset: number,
  now: Date = new Date(),
): Promise<{ timezone: string; range: BriefingRange; window: { from: string; to: string }; total: number | null; records: BriefingRecord[] }> {
  const timezone = await resolveBriefingTimezone();
  if (!isValidTimezone(timezone)) {
    return { timezone, range, window: { from: now.toISOString(), to: now.toISOString() }, total: null, records: [] };
  }
  const window = briefingWindow(range, now, timezone);
  const records = selectBriefingRecords(await loadBriefingFacts(window), window, drill);
  return {
    timezone, range,
    window: { from: window.from.toISOString(), to: window.to.toISOString() },
    total: records?.length ?? null,
    records: records ? records.slice(offset, offset + limit) : [],
  };
}
