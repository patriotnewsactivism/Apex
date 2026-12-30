import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, notInArray, sql } from 'drizzle-orm';
import {
  db,
  outboundCallCampaigns,
  outboundCallDnc,
  outboundCallEvents,
  outboundCallLeads,
  outboundCallSessions,
} from '@workspace/db';
import {
  classifySessionVoicemail,
  isPickupHangupSession,
  conversionRates,
  defaultCampaignConfig,
  flagLeadForState,
  mergeConfig,
  minutesTodayChicago,
  type FunnelCounts,
  type OutboundCampaignConfig,
  type ParsedLeadRow,
} from '@workspace/core';

export type CampaignRow = typeof outboundCallCampaigns.$inferSelect;
export type LeadRow = typeof outboundCallLeads.$inferSelect;
export type SessionRow = typeof outboundCallSessions.$inferSelect;
export type EventRow = typeof outboundCallEvents.$inferSelect;

export function campaignConfig(row: CampaignRow): OutboundCampaignConfig {
  return mergeConfig(defaultCampaignConfig(), (row.config ?? {}) as Parameters<typeof mergeConfig>[1]);
}

export async function listCampaigns(): Promise<CampaignRow[]> {
  return db.select().from(outboundCallCampaigns).orderBy(desc(outboundCallCampaigns.createdAt)).limit(100);
}

export async function getCampaign(id: string): Promise<CampaignRow | null> {
  const [row] = await db.select().from(outboundCallCampaigns).where(eq(outboundCallCampaigns.id, id)).limit(1);
  return row ?? null;
}

export async function createCampaign(name: string): Promise<CampaignRow> {
  const id = randomUUID();
  const config = defaultCampaignConfig();
  const [row] = await db.insert(outboundCallCampaigns).values({
    id,
    name: name.trim() || 'Web design outreach',
    status: 'draft',
    killSwitch: false,
    config: config as unknown as Record<string, unknown>,
  }).returning();
  await appendEvent(id, 'campaign_created', `Campaign "${row!.name}" created as draft. It will not dial until Start.`);
  return row!;
}

export async function updateCampaign(id: string, patch: { name?: string; status?: string; killSwitch?: boolean; config?: OutboundCampaignConfig }): Promise<CampaignRow | null> {
  const current = await getCampaign(id);
  if (!current) return null;
  const [row] = await db.update(outboundCallCampaigns).set({
    name: patch.name ?? current.name,
    status: patch.status ?? current.status,
    killSwitch: patch.killSwitch ?? current.killSwitch,
    config: (patch.config ?? current.config) as Record<string, unknown>,
    updatedAt: new Date(),
  }).where(eq(outboundCallCampaigns.id, id)).returning();
  return row ?? null;
}

export async function listLeads(campaignId: string): Promise<LeadRow[]> {
  return db.select().from(outboundCallLeads).where(eq(outboundCallLeads.campaignId, campaignId)).orderBy(desc(outboundCallLeads.updatedAt)).limit(500);
}

export async function findLeadByPhone(phoneE164: string): Promise<LeadRow | null> {
  const [row] = await db.select().from(outboundCallLeads).where(eq(outboundCallLeads.phoneE164, phoneE164)).orderBy(desc(outboundCallLeads.updatedAt)).limit(1);
  return row ?? null;
}

export async function getLead(id: string): Promise<LeadRow | null> {
  const [row] = await db.select().from(outboundCallLeads).where(eq(outboundCallLeads.id, id)).limit(1);
  return row ?? null;
}

export async function importLeads(campaignId: string, leads: ParsedLeadRow[], allowedStates: string[]): Promise<{
  imported: number;
  duplicates: number;
  invalid: number;
  flagged: number;
}> {
  const existing = await listLeads(campaignId);
  const phones = new Set(existing.map((row) => row.phoneE164).filter(Boolean));
  let imported = 0;
  let duplicates = 0;
  let invalid = 0;
  let flagged = 0;
  for (const lead of leads) {
    if (!lead.phoneE164 || !lead.businessName) {
      invalid += 1;
      continue;
    }
    if (phones.has(lead.phoneE164)) {
      duplicates += 1;
      continue;
    }
    phones.add(lead.phoneE164);
    const skip = flagLeadForState(lead.state, allowedStates);
    if (skip) flagged += 1;
    let contactId: string | null = null;
    try {
      const found = await db.execute(sql`select id from contacts where phone_e164 = ${lead.phoneE164} limit 1`);
      const rows = (found as unknown as { rows?: Array<{ id: string }> }).rows ?? (found as unknown as Array<{ id: string }>);
      contactId = Array.isArray(rows) && rows[0]?.id ? String(rows[0].id) : null;
    } catch {
      contactId = null;
    }
    await db.insert(outboundCallLeads).values({
      id: randomUUID(),
      campaignId,
      contactId,
      businessName: lead.businessName,
      industry: lead.industry,
      whatTheyDo: lead.whatTheyDo,
      city: lead.city,
      state: lead.state,
      websiteUrl: lead.websiteUrl,
      websiteProblem: lead.websiteProblem,
      problemVerifiedOn: lead.problemVerifiedOn,
      mainPhone: lead.mainPhone,
      phoneE164: lead.phoneE164,
      phoneLineType: lead.phoneLineType,
      businessEmail: lead.businessEmail,
      decisionMakerName: lead.decisionMakerName,
      decisionMakerTitle: lead.decisionMakerTitle,
      decisionMakerDirectContact: lead.decisionMakerDirectContact,
      yearsInBusiness: lead.yearsInBusiness,
      googleRating: lead.googleRating,
      googleReviews: lead.googleReviews,
      callOpener: lead.callOpener,
      sources: lead.sources,
      notes: lead.notes,
      consentRecorded: lead.consentRecorded,
      callStatus: skip ? 'skipped' : 'pending',
      skipReason: skip,
    });
    imported += 1;
  }
  await appendEvent(campaignId, 'import', `Imported ${imported} leads (${duplicates} duplicate phones, ${invalid} invalid, ${flagged} excluded by state).`);
  return { imported, duplicates, invalid, flagged };
}

export async function patchLead(id: string, patch: Partial<LeadRow>): Promise<LeadRow | null> {
  const [row] = await db.update(outboundCallLeads).set({ ...patch, updatedAt: new Date() }).where(eq(outboundCallLeads.id, id)).returning();
  return row ?? null;
}

/** Full session rows: the newest 100 for recent-call lists, or every live session. */
export async function listSessions(campaignId: string, liveOnly = false): Promise<SessionRow[]> {
  const s = outboundCallSessions;
  if (liveOnly) {
    return db.select().from(s)
      .where(and(eq(s.campaignId, campaignId), notInArray(s.status, ['ended', 'failed'])))
      .orderBy(desc(s.createdAt));
  }
  return db.select().from(s).where(eq(s.campaignId, campaignId)).orderBy(desc(s.createdAt)).limit(100);
}

/** All non-test sessions created on the current Central-time day, for the same-day redial guard. */
export async function listTodayRedialSessions(campaignId: string, now = new Date()) {
  const s = outboundCallSessions;
  const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return db.select({
    testCall: s.testCall,
    toNumber: s.toNumber,
    createdAt: s.createdAt,
    answeredAt: s.answeredAt,
    outcome: s.outcome,
  }).from(s)
    .where(and(
      eq(s.campaignId, campaignId),
      eq(s.testCall, false),
      sql`to_char(${s.createdAt} AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD') = ${todayKey}`,
    ))
    .orderBy(desc(s.createdAt));
}

export async function getSession(id: string): Promise<SessionRow | null> {
  const [row] = await db.select().from(outboundCallSessions).where(eq(outboundCallSessions.id, id)).limit(1);
  return row ?? null;
}

export async function getSessionByControlId(callControlId: string): Promise<SessionRow | null> {
  const [row] = await db.select().from(outboundCallSessions).where(eq(outboundCallSessions.customerCallControlId, callControlId)).limit(1);
  if (row) return row;
  const [op] = await db.select().from(outboundCallSessions).where(eq(outboundCallSessions.operatorCallControlId, callControlId)).limit(1);
  return op ?? null;
}

export async function insertSession(values: typeof outboundCallSessions.$inferInsert): Promise<SessionRow> {
  const [row] = await db.insert(outboundCallSessions).values(values).returning();
  return row!;
}

export async function updateSession(id: string, patch: Partial<SessionRow>): Promise<SessionRow | null> {
  const [row] = await db.update(outboundCallSessions).set({ ...patch, updatedAt: new Date() }).where(eq(outboundCallSessions.id, id)).returning();
  return row ?? null;
}

export async function appendEvent(campaignId: string, kind: string, message: string, extra: { leadId?: string | null; callId?: string | null; detail?: Record<string, unknown> } = {}): Promise<void> {
  await db.insert(outboundCallEvents).values({
    id: randomUUID(),
    campaignId,
    leadId: extra.leadId ?? null,
    callId: extra.callId ?? null,
    kind,
    message,
    detail: extra.detail ?? {},
  });
}

export async function listEvents(campaignId: string, limit = 200): Promise<EventRow[]> {
  return db.select().from(outboundCallEvents).where(eq(outboundCallEvents.campaignId, campaignId)).orderBy(desc(outboundCallEvents.createdAt)).limit(limit);
}

export async function isDnc(phoneE164: string): Promise<boolean> {
  const [row] = await db.select().from(outboundCallDnc).where(eq(outboundCallDnc.phoneE164, phoneE164)).limit(1);
  if (row) return true;
  try {
    const found = await db.execute(sql`select 1 from contacts where phone_e164 = ${phoneE164} and do_not_contact = true limit 1`);
    const rows = (found as unknown as { rows?: unknown[] }).rows ?? (found as unknown as unknown[]);
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

export async function addDnc(phoneE164: string, reason: string, source: string, campaignId?: string | null): Promise<void> {
  await db.insert(outboundCallDnc).values({
    id: randomUUID(),
    phoneE164,
    reason,
    source,
    campaignId: campaignId ?? null,
  }).onConflictDoNothing();
}

export async function listDnc(): Promise<Array<typeof outboundCallDnc.$inferSelect>> {
  return db.select().from(outboundCallDnc).orderBy(desc(outboundCallDnc.createdAt)).limit(500);
}

export async function campaignFunnel(campaignId: string): Promise<FunnelCounts & { rates: Record<string, number | null> }> {
  const leads = await listLeads(campaignId);
  const s = outboundCallSessions;
  const sessions = await db.select({
    testCall: s.testCall,
    status: s.status,
    stage: s.stage,
    outcome: s.outcome,
    voicemailLeft: s.voicemailLeft,
    amdResult: s.amdResult,
    amdDecision: s.amdDecision,
    transcript: s.transcript,
    answeredAt: s.answeredAt,
    createdAt: s.createdAt,
    durationMs: s.durationMs,
  }).from(s).where(eq(s.campaignId, campaignId));
  const nonTest = sessions.filter((row) => !row.testCall);
  const dialed = nonTest.length;
  let voicemailLeft = 0;
  let voicemailNoMessage = 0;
  let answered = 0;
  let pickupHangup = 0;
  for (const row of nonTest) {
    const vm = classifySessionVoicemail(row);
    if (vm === 'voicemail_left') voicemailLeft += 1;
    else if (vm === 'voicemail_no_message') voicemailNoMessage += 1;
    else if (row.answeredAt) {
      answered += 1;
      if (row.outcome === 'pickup_hangup' || isPickupHangupSession(row)) pickupHangup += 1;
    }
  }
  const voicemail = voicemailLeft + voicemailNoMessage;
  const minutesToday = minutesTodayChicago(sessions);
  const reachedDecisionMaker = nonTest.filter((row) => ['decision_maker', 'interested', 'booking'].includes(row.stage)).length
    + leads.filter((lead) => lead.outcome === 'reached_decision_maker').length;
  const interested = leads.filter((lead) => ['interested', 'appointment_set', 'quote_sent', 'closed'].includes(lead.outcome ?? '')).length;
  const quoteSent = leads.filter((lead) => ['quote_sent', 'closed'].includes(lead.outcome ?? '')).length;
  const closed = leads.filter((lead) => lead.outcome === 'closed').length;
  const funnel: FunnelCounts = {
    dialed,
    answered,
    pickupHangup,
    voicemail,
    voicemailLeft,
    voicemailNoMessage,
    minutesToday,
    reachedDecisionMaker: Math.min(reachedDecisionMaker, answered || reachedDecisionMaker),
    interested,
    quoteSent,
    closed,
  };
  return { ...funnel, rates: conversionRates(funnel) };
}

export async function agentStats(campaignId: string): Promise<Array<{ agentId: string; spokenName: string; dialed: number; answered: number; testCalls: number }>> {
  const s = outboundCallSessions;
  const sessions = await db.select({
    agentId: s.agentId,
    spokenName: s.spokenName,
    testCall: s.testCall,
    answeredAt: s.answeredAt,
  }).from(s).where(eq(s.campaignId, campaignId)).orderBy(desc(s.createdAt));
  const byAgent = new Map<string, { agentId: string; spokenName: string; dialed: number; answered: number; testCalls: number }>();
  for (const session of sessions) {
    const agentId = session.agentId || 'RT01';
    const row = byAgent.get(agentId) ?? { agentId, spokenName: session.spokenName || 'Daniel', dialed: 0, answered: 0, testCalls: 0 };
    if (session.testCall) row.testCalls += 1;
    else {
      row.dialed += 1;
      if (session.answeredAt) row.answered += 1;
    }
    byAgent.set(agentId, row);
  }
  return [...byAgent.values()];
}

export async function nextDialableLeads(campaignId: string, limit: number): Promise<LeadRow[]> {
  const rows = await db.select().from(outboundCallLeads)
    .where(and(eq(outboundCallLeads.campaignId, campaignId)))
    .orderBy(outboundCallLeads.createdAt)
    .limit(2000);
  // Pending leads first, then retries. Retries that must wait for another local day/hour
  // are skipped by decideDial; if they came first they could fill the whole window and
  // stall the campaign (Dec 30: 20 retry leads blocked 131 pending ones).
  const pending = rows.filter((row) => row.callStatus === 'pending');
  const retry = rows.filter((row) => row.callStatus === 'retry');
  return [...pending, ...retry].slice(0, Math.max(limit, 100));
}

export async function activeCallCount(campaignId: string): Promise<number> {
  const s = outboundCallSessions;
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(s)
    .where(and(
      eq(s.campaignId, campaignId),
      eq(s.testCall, false),
      notInArray(s.status, ['ended', 'failed']),
    ));
  return Number(row?.count ?? 0);
}

export async function callsInLastHour(campaignId: string): Promise<number> {
  const s = outboundCallSessions;
  const since = new Date(Date.now() - 60 * 60_000);
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(s)
    .where(and(
      eq(s.campaignId, campaignId),
      eq(s.testCall, false),
      gte(s.createdAt, since),
    ));
  return Number(row?.count ?? 0);
}

export async function reflagLeadsForStates(campaignId: string, allowedStates: string[]): Promise<number> {
  const leads = await listLeads(campaignId);
  let flagged = 0;
  for (const lead of leads) {
    const skip = flagLeadForState(lead.state, allowedStates);
    if (skip && lead.callStatus !== 'skipped' && lead.callStatus !== 'dnc' && lead.callStatus !== 'completed') {
      await patchLead(lead.id, { callStatus: 'skipped', skipReason: skip });
      flagged += 1;
    } else if (!skip && lead.callStatus === 'skipped' && lead.skipReason?.startsWith('Excluded state')) {
      await patchLead(lead.id, { callStatus: 'pending', skipReason: null });
    }
  }
  return flagged;
}
