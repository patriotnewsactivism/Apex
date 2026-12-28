// Database side of written agreement to AI sales calls. The wording and the
// yes-or-no decision live in ai-call-consent.ts; enforcement in send-safeguard.ts.

import { randomUUID } from 'node:crypto';
import {
  aiCallConsents,
  consentRecords,
  contactOutreachGates,
  contacts,
  db,
  emailSends,
  researchedLeads,
  suppressions,
} from '@workspace/db';
import { and, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  consentLifetimeDays,
  currentAiCallDisclosure,
  decideAiCallConsent,
  normalizeNanpPhone,
  withAiCallOpening,
  withAiCallRules,
  type AiCallConsentDecision,
  type AiCallConsentForm,
  type AiCallConsentRecord,
} from './ai-call-consent.js';
import { CRM_ORGANIZATION_ID } from './crm/pure.js';
import {
  asExecutor,
  assertContactSendable,
  findContactIdsByDestination,
  findOrCreateContact,
  insertTimelineEvent,
  type CrmDb,
} from './crm/store.js';

type ConsentRow = typeof aiCallConsents.$inferSelect;

function toRecord(row: ConsentRow): AiCallConsentRecord {
  return {
    id: row.id,
    phoneE164: row.phoneE164,
    signature: row.signature,
    timezone: row.timezone,
    sellerName: row.sellerName,
    disclosureVersion: row.disclosureVersion,
    disclosureText: row.disclosureText,
    disclosureSha256: row.disclosureSha256,
    grantedAt: row.grantedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

/** Newest agreement for the number, revoked or not: a newer "no" wins over an older "yes". */
async function newestConsentRow(destination: string): Promise<ConsentRow | null> {
  const phone = normalizeNanpPhone(destination);
  if (!phone) return null;
  const [row] = await db.select().from(aiCallConsents)
    .where(eq(aiCallConsents.phoneE164, phone))
    .orderBy(desc(aiCallConsents.grantedAt), desc(aiCallConsents.createdAt))
    .limit(1);
  return row ?? null;
}

export async function loadAiCallConsent(destination: string): Promise<AiCallConsentRecord | null> {
  const row = await newestConsentRow(destination);
  return row ? toRecord(row) : null;
}

export async function checkAiCallConsent(destination: string, now = new Date()): Promise<AiCallConsentDecision> {
  return decideAiCallConsent(destination, await loadAiCallConsent(destination), now);
}

async function grantChannel(executor: CrmDb, input: {
  contactId: string;
  channel: 'phone' | 'email';
  evidence: Record<string, unknown>;
  grantedAt: Date;
  expiresAt: Date | null;
}): Promise<void> {
  const consent = {
    status: 'granted',
    consentType: 'explicit',
    scope: 'marketing',
    source: 'web_form',
    evidence: input.evidence,
    grantedAt: input.grantedAt,
    revokedAt: null,
    expiresAt: input.expiresAt,
  };
  await executor.insert(consentRecords).values({
    organizationId: CRM_ORGANIZATION_ID, contactId: input.contactId, channel: input.channel, ...consent,
  }).onConflictDoUpdate({
    target: [consentRecords.organizationId, consentRecords.contactId, consentRecords.channel],
    set: consent,
  });
  const gate = { gate: 'allowed', lastCheckedAt: input.grantedAt, updatedAt: input.grantedAt };
  await executor.insert(contactOutreachGates).values({
    organizationId: CRM_ORGANIZATION_ID, contactId: input.contactId, channel: input.channel, ...gate,
  }).onConflictDoUpdate({
    target: [contactOutreachGates.organizationId, contactOutreachGates.contactId, contactOutreachGates.channel],
    set: gate,
  });
}

export interface RecordAiCallConsentInput {
  form: AiCallConsentForm;
  pageUrl: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** email_sends.id from a verified link token. */
  emailSendId?: string | null;
  now?: Date;
}

/**
 * Save one signed form. All of it commits together or none of it does. A past
 * do-not-contact request is left in place: signing the form again does not
 * undo it, only the operator can.
 */
export async function recordAiCallConsent(input: RecordAiCallConsentInput): Promise<{
  consentId: string;
  contactId: string;
  doNotContact: boolean;
}> {
  const { form } = input;
  const now = input.now ?? new Date();
  const wording = currentAiCallDisclosure();
  const expiresAt = new Date(now.getTime() + consentLifetimeDays() * 24 * 60 * 60 * 1000);
  return db.transaction(async (tx) => {
    const executor = asExecutor(tx);
    const contactId = await findOrCreateContact(executor, form.phoneE164, {
      name: form.fullName,
      organizationName: form.businessName,
      source: 'ai_call_form',
    });
    const [contact] = await executor.select().from(contacts).where(eq(contacts.id, contactId)).limit(1);
    if (!contact) throw new Error('Contact for the signed form was not found.');
    // Only fill gaps. A form is not proof enough to overwrite what is on file.
    const emailOwners = await findContactIdsByDestination(executor, form.email);
    await executor.update(contacts).set({
      timezone: contact.timezone ?? form.timezone,
      organizationName: contact.organizationName ?? form.businessName,
      email: contact.email ?? (emailOwners.length === 0 ? form.email : null),
      updatedAt: now,
    }).where(eq(contacts.id, contactId));

    let leadId: string | null = null;
    if (input.emailSendId) {
      const [send] = await executor.select({ leadId: emailSends.leadId }).from(emailSends)
        .where(eq(emailSends.id, input.emailSendId)).limit(1);
      leadId = send?.leadId ?? null;
    }

    const consentId = randomUUID();
    await executor.insert(aiCallConsents).values({
      id: consentId,
      organizationId: CRM_ORGANIZATION_ID,
      contactId,
      phoneE164: form.phoneE164,
      fullName: form.fullName,
      signature: form.signature,
      businessName: form.businessName,
      email: form.email,
      timezone: form.timezone,
      sellerName: wording.sellerName,
      disclosureVersion: wording.version,
      disclosureText: wording.text,
      disclosureSha256: wording.sha256,
      emailOptIn: form.emailOptIn,
      pageUrl: input.pageUrl.slice(0, 500),
      ipAddress: input.ipAddress?.slice(0, 64) ?? null,
      userAgent: input.userAgent?.slice(0, 400) ?? null,
      source: form.source,
      campaign: form.campaign,
      emailSendId: input.emailSendId ?? null,
      leadId,
      grantedAt: now,
      expiresAt,
    });
    const evidence = { aiCallConsentId: consentId, disclosureVersion: wording.version, disclosureSha256: wording.sha256 };
    await grantChannel(executor, { contactId, channel: 'phone', evidence, grantedAt: now, expiresAt });
    if (form.emailOptIn) {
      const emailContactId = emailOwners[0] ?? contactId;
      await grantChannel(executor, { contactId: emailContactId, channel: 'email', evidence, grantedAt: now, expiresAt: null });
    }
    if (leadId) {
      const [lead] = await executor.select({ enrichment: researchedLeads.enrichment }).from(researchedLeads)
        .where(eq(researchedLeads.id, leadId)).limit(1);
      if (lead) {
        await executor.update(researchedLeads).set({
          enrichment: {
            ...(lead.enrichment ?? {}),
            outboundCompliance: {
              organizationId: CRM_ORGANIZATION_ID,
              contactId,
              linkedAt: now.toISOString(),
              linkedFrom: 'ai_call_form',
            },
          },
        }).where(eq(researchedLeads.id, leadId));
      }
    }
    await insertTimelineEvent(executor, {
      contactId,
      channel: 'internal',
      direction: 'internal',
      actorType: 'system',
      actorName: 'ai-call-form',
      eventKind: 'ai_call_consent',
      occurredAt: now,
      bodyText: `${form.fullName} signed the AI call agreement (${wording.version}).`,
      provider: 'ai_call_form',
      providerMessageId: consentId,
      sendRecordTable: 'ai_call_consents',
      sendRecordId: consentId,
    });
    return { consentId, contactId, doNotContact: contact.doNotContact };
  });
}

/** Take back one agreement. It cannot be restored; the person has to sign again. */
export async function revokeAiCallConsent(consentId: string, reason: string, by: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx.update(aiCallConsents)
      .set({ revokedAt: now, revokedReason: reason.slice(0, 200), revokedBy: by })
      .where(and(eq(aiCallConsents.id, consentId), isNull(aiCallConsents.revokedAt)))
      .returning({ contactId: aiCallConsents.contactId });
    if (!row) return false;
    await tx.update(consentRecords).set({ status: 'revoked', revokedAt: now })
      .where(and(
        eq(consentRecords.organizationId, CRM_ORGANIZATION_ID),
        eq(consentRecords.contactId, row.contactId),
        eq(consentRecords.channel, 'phone'),
      ));
    return true;
  });
}

export async function listAiCallConsents(limit = 100): Promise<ConsentRow[]> {
  return db.select().from(aiCallConsents).orderBy(desc(aiCallConsents.grantedAt)).limit(Math.min(Math.max(limit, 1), 500));
}

/** Recent phone and all-channel opt-outs for the consent dashboard. Read only. */
export async function listAiCallOptOuts(limit = 100): Promise<Array<{
  id: string;
  contactId: string | null;
  phoneE164: string | null;
  email: string | null;
  channel: string;
  reason: string;
  source: string | null;
  createdAt: Date;
  liftedAt: Date | null;
}>> {
  const rows = await db.select({
    id: suppressions.id,
    contactId: suppressions.contactId,
    phoneE164: suppressions.phoneE164,
    email: suppressions.email,
    channel: suppressions.channel,
    reason: suppressions.reason,
    source: suppressions.source,
    createdAt: suppressions.createdAt,
    liftedAt: suppressions.liftedAt,
  }).from(suppressions)
    .where(sql`${suppressions.channel} IN ('phone', 'all')`)
    .orderBy(desc(suppressions.createdAt))
    .limit(Math.min(Math.max(limit, 1), 500));
  return rows;
}

/**
 * Put one AI call to a person who signed the form into Pending sends. It does
 * not dial: the operator's confirmations, and every check in the send
 * safeguard, still stand between this and a ringing phone. One call per
 * agreement.
 */
export async function stageConsentedCall(consentId: string): Promise<
  | { ok: true; sendJobId: string }
  | { ok: false; reason: string; message: string }
> {
  const [row] = await db.select().from(aiCallConsents).where(eq(aiCallConsents.id, consentId)).limit(1);
  if (!row) return { ok: false, reason: 'not_found', message: 'That agreement was not found.' };
  if (row.callJobId) return { ok: false, reason: 'already_staged', message: 'A call was already lined up from this agreement.' };
  // Sending the form twice does not earn two calls.
  const [recent] = await db.select({ id: aiCallConsents.id }).from(aiCallConsents).where(and(
    eq(aiCallConsents.phoneE164, row.phoneE164),
    isNotNull(aiCallConsents.callJobId),
    gt(aiCallConsents.grantedAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
  )).limit(1);
  if (recent) return { ok: false, reason: 'already_staged', message: 'A call to this number was already lined up in the last day.' };
  const newest = await loadAiCallConsent(row.phoneE164);
  if (newest?.id !== row.id) return { ok: false, reason: 'superseded', message: 'There is a newer agreement for this number.' };
  const decision = decideAiCallConsent(row.phoneE164, newest, new Date());
  // The hour is checked again when the call is released, so a form signed at
  // night can still be lined up for the morning.
  if (!decision.ok && decision.reason !== 'outside_calling_hours') return decision;
  try {
    await assertContactSendable({ channel: 'phone', destination: row.phoneE164 });
  } catch (error) {
    return { ok: false, reason: 'do_not_contact', message: error instanceof Error ? error.message : 'Do not contact.' };
  }

  const { AI_CALL_OPT_IN, emailGreetingName, renderPlaybookTemplate } = await import('./sales-playbooks.js');
  const { APEX_CARTESIA_CALLER_NUMBER } = await import('./cartesia-sales-client.js');
  const { getSendSafeguard } = await import('./send-safeguard.js');
  const fields = { buyerName: emailGreetingName(row.fullName), companyName: row.businessName };
  const firstMessage = withAiCallOpening(renderPlaybookTemplate(AI_CALL_OPT_IN.call.firstMessage, fields).text);
  const assistantPrompt = withAiCallRules(
    renderPlaybookTemplate(AI_CALL_OPT_IN.call.assistantPrompt, fields).text,
    APEX_CARTESIA_CALLER_NUMBER,
  );

  // Claim the agreement before staging, so two requests cannot line up two
  // calls. The claim is the job id itself, set once and enforced by a trigger.
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ callJobId: aiCallConsents.callJobId }).from(aiCallConsents)
      .where(eq(aiCallConsents.id, consentId)).for('update').limit(1);
    if (!locked || locked.callJobId) {
      return { ok: false as const, reason: 'already_staged', message: 'A call was already lined up from this agreement.' };
    }
    const engine = await getSendSafeguard();
    const { job } = await engine.createJob({
      caller: 'background-job',
      campaignKey: row.campaign ? `ai-call-optin:${row.campaign}` : 'ai-call-optin',
      createdBy: 'ai-call-form',
      recipients: [{
        channel: 'phone',
        destination: row.phoneE164,
        messageText: `${firstMessage}\n${assistantPrompt}`,
        payload: {
          kind: 'cartesia_call',
          customerName: row.fullName,
          assistantPrompt,
          firstMessage,
          leadId: row.leadId,
          campaignId: null,
          playbookId: AI_CALL_OPT_IN.id,
          createdByAgentId: null,
        },
      }],
    });
    await tx.update(aiCallConsents).set({ callJobId: job.id }).where(eq(aiCallConsents.id, consentId));
    return { ok: true as const, sendJobId: job.id };
  });
}

/** Recent sends, bounces and complaints, for the daily cap and the send brake. */
export async function recentEmailReputation(days = 7): Promise<{
  sent: number;
  sentLast24Hours: number;
  bounced: number;
  complained: number;
}> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const [row] = await db.select({
    sent: sql<number>`count(*)::int`,
    sentLast24Hours: sql<number>`count(*) filter (where ${emailSends.sentAt} >= ${dayAgo}::timestamptz)::int`,
    bounced: sql<number>`count(*) filter (where ${emailSends.bouncedAt} is not null)::int`,
    complained: sql<number>`count(*) filter (where ${emailSends.complainedAt} is not null)::int`,
  }).from(emailSends).where(sql`${emailSends.sentAt} >= ${since}::timestamptz`);
  return {
    sent: Number(row?.sent ?? 0),
    sentLast24Hours: Number(row?.sentLast24Hours ?? 0),
    bounced: Number(row?.bounced ?? 0),
    complained: Number(row?.complained ?? 0),
  };
}
