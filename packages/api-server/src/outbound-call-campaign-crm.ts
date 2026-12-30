// Logs every outbound campaign call on the CRM contact book.
// Timeline rows are append-only, so dial and hangup each write a row.
// The outbound_call_crm_logs row is updated in place as the call finishes.

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { db, outboundCallCrmLogs } from '@workspace/db';
import {
  buildCampaignCallLog,
  campaignCallLogBody,
  findOrCreateContact,
  insertTimelineEvent,
  websiteContactNote,
  type CampaignCallLogInput,
} from '@workspace/core';
import { getLead, getSession, patchLead, updateSession, type LeadRow, type SessionRow } from './outbound-call-campaign-store.js';

function rowsOf<T>(result: unknown): T[] {
  const rows = (result as { rows?: T[] }).rows ?? (result as T[]);
  return Array.isArray(rows) ? rows : [];
}

export async function ensureLeadContact(lead: LeadRow, _toNumber: string): Promise<string | null> {
  if (lead.contactId) return lead.contactId;
  try {
    const contactId = await findOrCreateContact(db, lead.phoneE164 || lead.businessEmail || '', {
      name: lead.decisionMakerName || lead.businessName,
      organizationName: lead.businessName,
      source: 'outbound_campaign',
    });
    await patchLead(lead.id, { contactId });
    return contactId;
  } catch {
    return null;
  }
}

async function writeTimeline(input: {
  contactId: string | null;
  sessionId: string;
  phase: 'dial' | 'final' | 'website';
  subject: string;
  body: string;
  actorName: string;
}): Promise<void> {
  if (!input.contactId) return;
  try {
    await insertTimelineEvent(db, {
      contactId: input.contactId,
      channel: 'call',
      direction: 'outbound',
      actorType: 'agent',
      actorName: input.actorName,
      eventKind: input.phase === 'website' ? 'note' : 'call',
      subject: input.subject,
      bodyText: input.body,
      provider: 'telnyx',
      providerMessageId: `campaign-call:${input.sessionId}:${input.phase}`,
      sendRecordTable: 'outbound_call_sessions',
      sendRecordId: input.sessionId,
    });
  } catch {
    // The campaign log row still records the call if the timeline write fails.
  }
}

function logInput(session: SessionRow, lead: LeadRow | null, contactId: string | null, extra: Partial<CampaignCallLogInput> = {}): CampaignCallLogInput {
  return {
    sessionId: session.id,
    leadId: session.leadId,
    contactId,
    campaignId: session.campaignId,
    rep: session.agentId || 'RT01',
    spokenName: session.spokenName || 'Daniel',
    testCall: session.testCall,
    toNumber: session.toNumber,
    startedAt: session.createdAt,
    answeredAt: session.answeredAt,
    endedAt: session.endedAt,
    outcome: session.outcome,
    hangupCause: session.hangupCause,
    transcript: session.transcript,
    recordingUrl: session.recordingUrl,
    websiteContactName: session.websiteContactName || lead?.websiteContactName,
    websiteContactRole: session.websiteContactRole || lead?.websiteContactRole,
    callbackAt: session.callbackAt,
    summary: session.summary,
    ...extra,
  };
}

export async function logCampaignCallStart(session: SessionRow, lead: LeadRow): Promise<string | null> {
  const contactId = await ensureLeadContact(lead, session.toNumber);
  const record = buildCampaignCallLog(logInput(session, lead, contactId, { outcome: 'dialing' }), false);
  try {
    await db.insert(outboundCallCrmLogs).values({
      id: randomUUID(),
      sessionId: session.id,
      campaignId: session.campaignId,
      leadId: session.leadId,
      contactId,
      rep: record.rep,
      spokenName: record.spokenName,
      testCall: record.testCall,
      toNumber: record.toNumber,
      outcome: record.outcome,
      durationMs: record.durationMs,
      ringMs: record.ringMs,
      transcript: record.transcript,
      summary: record.summary,
      finalized: false,
    }).onConflictDoNothing();
  } catch {
    // Session row still exists if the log table is not migrated yet.
  }
  await updateSession(session.id, { crmContactId: contactId, crmLoggedAt: new Date() });
  await writeTimeline({
    contactId,
    sessionId: session.id,
    phase: 'dial',
    subject: `${record.rep} calling as ${record.spokenName}`,
    body: campaignCallLogBody(record),
    actorName: record.rep,
  });
  return contactId;
}

export async function logCampaignCallFinal(sessionId: string, extra: { hangupCause?: string | null; failed?: boolean } = {}): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) return;
  const lead = session.leadId ? await getLead(session.leadId) : null;
  const contactId = session.crmContactId || lead?.contactId || (lead ? await ensureLeadContact(lead, session.toNumber) : null);
  const record = buildCampaignCallLog(logInput(session, lead, contactId, {
    hangupCause: extra.hangupCause ?? session.hangupCause,
    failed: extra.failed || session.status === 'failed',
    endedAt: session.endedAt ?? new Date(),
  }), true);
  try {
    await db.insert(outboundCallCrmLogs).values({
      id: randomUUID(),
      sessionId: session.id,
      campaignId: session.campaignId,
      leadId: session.leadId,
      contactId,
      rep: record.rep,
      spokenName: record.spokenName,
      testCall: record.testCall,
      toNumber: record.toNumber,
      outcome: record.outcome,
      durationMs: record.durationMs,
      ringMs: record.ringMs,
      transcript: record.transcript,
      recordingUrl: record.recordingUrl,
      websiteContactName: record.websiteContactName,
      websiteContactRole: record.websiteContactRole,
      callbackAt: record.callbackAt,
      summary: record.summary,
      finalized: true,
    }).onConflictDoUpdate({
      target: outboundCallCrmLogs.sessionId,
      set: {
        contactId,
        outcome: record.outcome,
        durationMs: record.durationMs,
        ringMs: record.ringMs,
        transcript: record.transcript,
        recordingUrl: record.recordingUrl,
        websiteContactName: record.websiteContactName,
        websiteContactRole: record.websiteContactRole,
        callbackAt: record.callbackAt,
        summary: record.summary,
        finalized: true,
        updatedAt: new Date(),
      },
    });
  } catch {
    // Timeline write below is the fallback record.
  }
  await updateSession(session.id, {
    outcome: session.outcome || record.outcome,
    ringMs: record.ringMs,
    durationMs: record.durationMs,
    crmContactId: contactId,
    crmLoggedAt: new Date(),
    summary: session.summary || record.summary,
  });
  await writeTimeline({
    contactId,
    sessionId: session.id,
    phase: 'final',
    subject: `${record.rep} call ${record.outcome}`,
    body: campaignCallLogBody(record),
    actorName: record.rep,
  });
}

export async function saveWebsiteContact(input: {
  session: SessionRow;
  lead: LeadRow;
  name: string;
  role: string | null;
  bestTime: string | null;
  at?: Date;
}): Promise<void> {
  const at = input.at ?? new Date();
  const note = websiteContactNote(input.name, input.role, at);
  await patchLead(input.lead.id, {
    websiteContactName: input.name,
    websiteContactRole: input.role,
    notes: [input.lead.notes, note, input.bestTime ? `Best time: ${input.bestTime}` : ''].filter(Boolean).join('\n'),
  });
  await updateSession(input.session.id, {
    websiteContactName: input.name,
    websiteContactRole: input.role,
    callbackAt: input.bestTime,
  });
  const contactId = input.session.crmContactId || input.lead.contactId || await ensureLeadContact(input.lead, input.session.toNumber);
  if (contactId) {
    try {
      await db.execute(sql`update contacts set notes = trim(both from concat_ws(E'\n', notes, ${note})), updated_at = now() where id = ${contactId}::uuid`);
    } catch {
      // Lead row still holds the captured name.
    }
  }
  await writeTimeline({
    contactId,
    sessionId: input.session.id,
    phase: 'website',
    subject: 'Website contact captured',
    body: note,
    actorName: input.session.agentId || 'RT01',
  });
}

export async function listUnloggedSessions(): Promise<Array<{ id: string; customerCallControlId: string | null; status: string }>> {
  try {
    const found = await db.execute(sql`
      select s.id, s.customer_call_control_id as "customerCallControlId", s.status
      from outbound_call_sessions s
      left join outbound_call_crm_logs l on l.session_id = s.id
      where l.id is null
         or (s.status in ('ended', 'failed') and coalesce(l.finalized, false) = false)
         or (s.status not in ('ended', 'failed') and s.updated_at < now() - interval '2 minutes')
      order by s.created_at desc
      limit 50
    `);
    return rowsOf(found);
  } catch {
    return [];
  }
}

export async function crmLogForSession(sessionId: string) {
  const [row] = await db.select().from(outboundCallCrmLogs).where(eq(outboundCallCrmLogs.sessionId, sessionId)).limit(1);
  return row ?? null;
}
