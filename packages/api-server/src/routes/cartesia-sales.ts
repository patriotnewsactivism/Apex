import { Router, type Request } from 'express';
import crypto from 'crypto';
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, callOutcomes, crmTasks, interactions, providerEvents, researchedLeads, suppressions, contacts, consentRecords, contactOutreachGates } from '@workspace/db';
import {
  assertContactSendable,
  calendarBookingConfigured,
  calendarOrganizationId,
  CalendarNotConnectedError,
  commitSmsMessage,
  createQueuedEmailSend,
  deliverQueuedEmailSend,
  DoNotContactError,
  evaluateOutboundAction,
  getCalendarBookingService,
  markLineFree,
  SendBlockedError,
  SlotUnavailableError,
  zonedTimeToUtc,
  loadOutboundPolicy,
  samePhone,
  findContactIdsByDestination,
  findOrCreateContact,
  insertTimelineEvent,
  syncNextFollowUp,
} from '@workspace/core';
import { cartesiaToolSecret, cartesiaWebhookSecret } from '../cartesia-sales-auth.js';

// Cartesia HTTP tools and lifecycle events are different credentials. Both
// routes fail closed until the operator configures their respective secrets.
const AGENT_ID = 'apex-sales-cartesia';
const ORG_ID = 'apex';
// Marcus fundraising outbound (2026-12-01). The Marcus agent is driven as-is
// by APEX; its Cartesia agent id is used only to attribute call-event rows.
// It is a stable public identifier, not a secret. The fundraising tool is
// deliberately NOT one of the canonical sales tools: the reconciler must never
// attach it to the Alex agent.
const MARCUS_CARTESIA_AGENT_ID = 'agent_9GYCFqMdkQkwdeWnpCiufN';
const MARCUS_AGENT_ID = 'apex-marcus-fundraising';
// Daniel (APEX Sales — BuildMyBot) and Don (sales director) are distinct
// Cartesia agents sharing these tools; attribute by Cartesia agent id so CRM
// never logs Daniel's calls as Don (2026-12-17).
const DANIEL_CARTESIA_AGENT_ID = 'agent_FX1xUmyETaASKEeJwUx9S2';
const DANIEL_AGENT_ID = 'apex-sales-daniel';
const DON_CARTESIA_AGENT_ID = 'agent_mUkKnm3VBPTV3QMkxVQqxa';
const DON_AGENT_ID = 'apex-sales-don';
const GENERIC_SALES_AGENT_IDS = new Set([AGENT_ID, 'apex-sales-001']);

/** Spoken slot label in the prospect timezone, e.g.
 *  "Friday, December 18 at 9:30 AM Central". Agents offer/confirm this label
 *  verbatim; they must never derive a spoken time from the ISO/UTC instant
 *  (2026-12-17: 15:30Z was read aloud as "3:30 PM" and booked as 9:30 AM). */
export function formatSalesSlotLabel(start: Date, timezone: string): string {
  const day = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, weekday: 'long', month: 'long', day: 'numeric',
  }).format(start);
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(start);
  const zone = timezone === 'America/Chicago' ? 'Central' : timezone.replace(/_/g, ' ');
  return `${day} at ${time} ${zone}`;
}
const phoneSchema = z.string().transform((raw) => {
  const digits = raw.replace(/\D/g, '');
  const normalized = digits.length === 10 ? `+1${digits}` : `+${digits}`;
  return normalized;
}).refine((phone) => /^\+[1-9]\d{7,14}$/.test(phone), 'Invalid phone number');
const callIdSchema = z.string().min(3).max(160);
const short = (max: number) => z.string().trim().min(1).max(max);
const optional = (max: number) => short(max).optional();

// The DNC write is persistent. Require an unambiguous spoken request, not a
// model-inferred disposition from a short acknowledgement such as "yep".
export function isExplicitOptOut(quote: string | undefined): boolean {
  if (!quote || /\b(?:do\s+not|don't|dont|never)\s+(?:want\s+(?:you\s+to\s+)?)?(?:stop|quit|remove|take)\b/i.test(quote)) return false;
  return /\b(?:stop|quit)\s+(?:calling|contacting|texting|messaging)\b|\b(?:do\s+not|don't|dont|never)\s+(?:call|contact|text|message)\s+(?:me|us|again|this\s+number)\b|\bremove\s+(?:me|us|my\s+number)\s+from\b|\btake\s+(?:me|us|my\s+number)\s+off\b|\b(?:unsubscribe|opt\s*out)\b|\bput\s+(?:me|us)\s+on\s+(?:(?:the|your)\s+)?do\s+not\s+call\s+list\b|\b(?:do\s+not|don't|dont)\s+want\s+(?:any\s+)?more\s+(?:calls|texts|messages)\b/i.test(quote);
}

export function secretMatches(received: unknown, expected: string | undefined): boolean {
  if (typeof received !== 'string' || !expected || !received) return false;
  const actualBytes = Buffer.from(received);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && crypto.timingSafeEqual(actualBytes, expectedBytes);
}

function authorized(req: Request, kind: 'tool' | 'event'): boolean {
  return kind === 'tool'
    ? secretMatches(req.headers.authorization?.replace(/^Bearer\s+/i, ''), cartesiaToolSecret())
    : secretMatches(req.headers['x-webhook-secret'], cartesiaWebhookSecret());
}

const outcomeId = (callId: string) => `cartesia:${callId}`;

// ─── CRM loop (contact book) ────────────────────────────────────────────────
// Every Cartesia outcome write also lands in the CRM contact book: a contact
// found-or-created by phone, a contact_timeline + interactions pair (via
// insertTimelineEvent, deduped on provider + providerMessageId), the lead
// status moved forward, and a follow-up task for callback/qualified/booked.
// Mid-call writes dedupe per disposition; the /events finalization dedupes
// on the call's final event id, so webhook/tool replays never duplicate.

/** Normalize a provider-supplied phone to E.164, or null when unusable. */
export function normalizeEventPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`;
  return null;
}

const LEAD_STATUS_RANK: Record<string, number> = {
  new: 0, contacted: 1, callback_requested: 2, qualified: 3, appointment_booked: 4,
};

/** Lead status a call disposition implies, or null when it implies none. */
export function leadStatusForDisposition(disposition: string): string | null {
  switch (disposition) {
    case 'qualified': return 'qualified';
    case 'callback_requested': return 'callback_requested';
    case 'appointment_booked': return 'appointment_booked';
    case 'contacted':
    case 'no_decision':
    case 'not_interested':
    case 'voicemail':
    case 'no_answer':
    case 'dnc':
      return 'contacted';
    default:
      return null;
  }
}

/** Forward-only lead status: a later weaker signal never downgrades a lead,
 *  and statuses outside the sales ladder (rejected, pushed_to_buildmybot)
 *  are left exactly as the operator/pipeline set them. */
export function nextLeadStatus(current: string | null | undefined, target: string | null): string | null {
  if (!target) return current ?? null;
  if (!current) return target;
  const currentRank = LEAD_STATUS_RANK[current];
  if (currentRank === undefined) return current;
  return (LEAD_STATUS_RANK[target] ?? -1) > currentRank ? target : current;
}

export interface FollowUpPlan { kind: string; priority: string; title: string; dueAt: Date }

/** Follow-up task a disposition owes, or null when it owes none. */
export function followUpPlanForDisposition(
  disposition: string,
  now: Date = new Date(),
  appointmentAt?: Date | null,
): FollowUpPlan | null {
  switch (disposition) {
    case 'callback_requested':
      return { kind: 'call', priority: 'high', title: 'Callback requested', dueAt: new Date(now.getTime() + 24 * 3600_000) };
    case 'qualified':
      return { kind: 'call', priority: 'normal', title: 'Qualified lead follow-up', dueAt: new Date(now.getTime() + 48 * 3600_000) };
    case 'appointment_booked':
      return { kind: 'meeting', priority: 'high', title: 'Consultation booked',
        dueAt: appointmentAt ?? new Date(now.getTime() + 24 * 3600_000) };
    default:
      return null;
  }
}

export interface OutcomeFields {
  customerNumber: string;
  customerName: string | null;
  leadId: string | null;
  disposition: string;
  appointmentAt: Date | null;
  contactEmail: string | null;
  nextAction: string | null;
  callKind: string;
  createdByAgentId: string | null;
  pledgeAmountUsd: number | null;
  vipOfferAccepted: boolean | null;
}

/** Merge a new outcome write over the stored row without null-clobbering:
 *  a later write that does not state name/email/appointment/lead/next-action
 *  (or pledge/VIP) keeps what an earlier tool on the same call recorded, and
 *  the row keeps the call kind and agent it was created with. */
export function mergeOutcomeFields(
  existing: Partial<OutcomeFields> | null | undefined,
  input: {
    phone: string; name?: string | null; leadId?: string | null; disposition: string;
    appointmentAt?: Date | null; email?: string | null; notes?: string | null;
    callKind: string; agentId: string;
    pledgeAmountUsd?: number | null; vipOfferAccepted?: boolean | null;
  },
): OutcomeFields {
  return {
    customerNumber: input.phone || existing?.customerNumber || '',
    customerName: input.name ?? existing?.customerName ?? null,
    leadId: input.leadId ?? existing?.leadId ?? null,
    disposition: input.disposition,
    appointmentAt: input.appointmentAt ?? existing?.appointmentAt ?? null,
    contactEmail: input.email ?? existing?.contactEmail ?? null,
    nextAction: input.notes ?? existing?.nextAction ?? null,
    callKind: existing?.callKind ?? input.callKind,
    createdByAgentId: existing?.createdByAgentId ?? input.agentId,
    pledgeAmountUsd: input.pledgeAmountUsd ?? existing?.pledgeAmountUsd ?? null,
    vipOfferAccepted: input.vipOfferAccepted ?? existing?.vipOfferAccepted ?? null,
  };
}

export function inferCartesiaLifecycleDisposition(
  eventType: string,
  call: Record<string, any>,
  currentDisposition?: string | null,
): string {
  if (currentDisposition && currentDisposition !== 'no_decision') return currentDisposition;

  // Provider signals ONLY. Never scan the summary/transcript: a live pitch
  // that merely mentions "voicemail" ("missed calls turn into booked jobs
  // instead of going to voicemail") was mis-mapped to a voicemail disposition
  // on a 12-minute live dispute (2026-12-17).
  const combined = [
    call.end_reason,
    call.status,
    call.error_message,
    call.telephony_status,
    call.answering_machine_detection,
  ].filter((value) => typeof value === 'string').join(' ').toLowerCase()
    // Providers send snake_case/kebab-case reasons ("answering_machine_detected");
    // compare on words so the patterns below match them.
    .replace(/[_-]+/g, ' ');

  // A real two-way conversation can never be voicemail/no-answer, whatever a
  // provider flag says short of explicit machine detection.
  const userTurns = Array.isArray(call.transcript)
    ? call.transcript.filter((turn: { role?: string; text?: string }) =>
        (turn.role === 'user' || turn.role === 'caller') && (turn.text ?? '').trim().length > 0).length
    : 0;
  const durationSec = typeof call.duration === 'number' ? call.duration
    : typeof call.duration_seconds === 'number' ? call.duration_seconds : 0;
  const liveConversation = userTurns >= 2 || durationSec >= 60;
  if (liveConversation && !/answering machine|machine detected/.test(
      String(call.answering_machine_detection ?? '').toLowerCase().replace(/[_-]+/g, ' '))) {
    return eventType === 'call_failed' ? 'failed_to_dial' : 'no_decision';
  }

  if (/voicemail|voice mail|answering machine|machine detected|left a message|after the beep/.test(combined)) {
    return 'voicemail';
  }
  if (/no[ _-]?answer|not answered|unanswered|ring(?:ing)?[ _-]?timeout|timed out ringing|busy|declined|recipient unavailable|did not pick up/.test(combined)) {
    return 'no_answer';
  }
  if (eventType === 'call_failed') return 'failed_to_dial';
  return 'no_decision';
}

function lifecycleNextAction(disposition: string, currentNextAction?: string | null): string | null {
  if (currentNextAction?.trim()) return currentNextAction;
  if (disposition === 'voicemail') return 'Voicemail left; wait for a callback or follow up according to the campaign cadence.';
  if (disposition === 'no_answer') return 'No answer; retry according to the campaign cadence.';
  if (disposition === 'failed_to_dial') return 'Dial failed; inspect the provider error before retrying.';
  return null;
}

function lifecycleSummary(
  disposition: string,
  providerSummary: unknown,
  currentSummary?: string | null,
): string | null {
  if (typeof providerSummary === 'string' && providerSummary.trim()) return providerSummary.trim().slice(0, 2000);
  if (currentSummary?.trim()) return currentSummary;
  if (disposition === 'voicemail') return 'Outbound call reached voicemail.';
  if (disposition === 'no_answer') return 'Outbound call was not answered.';
  if (disposition === 'failed_to_dial') return 'Outbound call failed before a conversation connected.';
  return null;
}

async function findLead(phone: string) {
  const national = phone.startsWith('+1') ? phone.slice(2) : phone.slice(1);
  const [lead] = await db.select().from(researchedLeads)
    .where(or(eq(researchedLeads.contactPhone, phone), eq(researchedLeads.contactPhone, national)))
    .orderBy(desc(researchedLeads.createdAt)).limit(1);
  return lead;
}

async function isSuppressed(phone: string): Promise<boolean> {
  const rows = await db.select({ id: suppressions.id }).from(suppressions).where(and(
    eq(suppressions.organizationId, ORG_ID), eq(suppressions.phoneE164, phone),
    or(eq(suppressions.channel, 'all'), eq(suppressions.channel, 'phone'), eq(suppressions.channel, 'sms')),
    // An expired suppression no longer applies (same rule as the send safeguard).
    or(isNull(suppressions.expiresAt), gt(suppressions.expiresAt, new Date())),
    // So does one the operator lifted on purpose.
    isNull(suppressions.liftedAt),
  )).limit(1);
  return rows.length > 0;
}

/** The operator's saved rehearsal phone. A voice agent hearing "don't call"
 *  on a practice call must not put the operator's own number on the
 *  suppression list (2026-09-27: a rehearsal call wrote `dnc` for it). */
async function isSavedRehearsalPhone(phone: string): Promise<boolean> {
  try {
    const policy = await loadOutboundPolicy();
    return Boolean(policy?.rehearsalPhone && samePhone(phone, policy.rehearsalPhone));
  } catch {
    return false;
  }
}

async function recordExplicitSmsConsent(input: {
  phone: string;
  callId: string;
  leadId?: string | null;
}): Promise<string> {
  let [contact] = await db.select({ id: contacts.id }).from(contacts).where(and(
    eq(contacts.organizationId, ORG_ID),
    eq(contacts.phoneE164, input.phone),
  )).limit(1);

  if (!contact) {
    try {
      const inserted = await db.insert(contacts).values({
        organizationId: ORG_ID,
        phoneE164: input.phone,
        source: 'cartesia_sales_call',
        status: 'active',
        metadata: {
          researchedLeadId: input.leadId ?? null,
          firstExplicitSmsConsentCallId: input.callId,
        },
      }).returning({ id: contacts.id });
      contact = inserted[0];
    } catch {
      [contact] = await db.select({ id: contacts.id }).from(contacts).where(and(
        eq(contacts.organizationId, ORG_ID),
        eq(contacts.phoneE164, input.phone),
      )).limit(1);
    }
  }

  if (!contact) throw new Error('Could not create consent-linked contact');

  const now = new Date();
  await db.insert(consentRecords).values({
    organizationId: ORG_ID,
    contactId: contact.id,
    channel: 'sms',
    status: 'granted',
    consentType: 'explicit',
    scope: 'sales',
    source: 'phone',
    evidence: {
      cartesiaCallId: input.callId,
      explicitPermissionToText: true,
      capturedBy: AGENT_ID,
    },
    grantedAt: now,
    revokedAt: null,
    expiresAt: null,
  }).onConflictDoUpdate({
    target: [consentRecords.organizationId, consentRecords.contactId, consentRecords.channel],
    set: {
      status: 'granted',
      consentType: 'explicit',
      scope: 'sales',
      source: 'phone',
      evidence: {
        cartesiaCallId: input.callId,
        explicitPermissionToText: true,
        capturedBy: AGENT_ID,
      },
      grantedAt: now,
      revokedAt: null,
      expiresAt: null,
    },
  });

  await db.insert(contactOutreachGates).values({
    organizationId: ORG_ID,
    contactId: contact.id,
    channel: 'sms',
    gate: 'allowed',
    lastCheckedAt: now,
    updatedAt: now,
  }).onConflictDoUpdate({
    target: [contactOutreachGates.organizationId, contactOutreachGates.contactId, contactOutreachGates.channel],
    set: {
      gate: 'allowed',
      lastCheckedAt: now,
      updatedAt: now,
    },
  });

  if (input.leadId) {
    const [lead] = await db.select({
      enrichment: researchedLeads.enrichment,
    }).from(researchedLeads).where(eq(researchedLeads.id, input.leadId)).limit(1);
    if (lead) {
      await db.update(researchedLeads).set({
        enrichment: {
          ...(lead.enrichment ?? {}),
          outboundCompliance: {
            organizationId: ORG_ID,
            contactId: contact.id,
            linkedAt: now.toISOString(),
            linkedFrom: 'cartesia_explicit_sms_consent',
          },
        },
      }).where(eq(researchedLeads.id, input.leadId));
    }
  }

  return contact.id;
}

async function recordExplicitEmailConsent(input: {
  phone: string;
  email: string;
  callId: string;
  leadId?: string | null;
}): Promise<string> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const now = new Date();

  const [emailContact] = await db.select({
    id: contacts.id,
    email: contacts.email,
    phoneE164: contacts.phoneE164,
    metadata: contacts.metadata,
  }).from(contacts).where(and(
    eq(contacts.organizationId, ORG_ID),
    eq(contacts.email, normalizedEmail),
  )).limit(1);

  const [phoneContact] = await db.select({
    id: contacts.id,
    email: contacts.email,
    phoneE164: contacts.phoneE164,
    metadata: contacts.metadata,
  }).from(contacts).where(and(
    eq(contacts.organizationId, ORG_ID),
    eq(contacts.phoneE164, input.phone),
  )).limit(1);

  let contact = emailContact ?? phoneContact;
  if (!contact) {
    try {
      const inserted = await db.insert(contacts).values({
        organizationId: ORG_ID,
        email: normalizedEmail,
        phoneE164: input.phone,
        source: 'cartesia_sales_call',
        status: 'active',
        metadata: {
          researchedLeadId: input.leadId ?? null,
          firstRequestedEmailCallId: input.callId,
        },
      }).returning({
        id: contacts.id,
        email: contacts.email,
        phoneE164: contacts.phoneE164,
        metadata: contacts.metadata,
      });
      contact = inserted[0];
    } catch {
      [contact] = await db.select({
        id: contacts.id,
        email: contacts.email,
        phoneE164: contacts.phoneE164,
        metadata: contacts.metadata,
      }).from(contacts).where(and(
        eq(contacts.organizationId, ORG_ID),
        eq(contacts.email, normalizedEmail),
      )).limit(1);
    }
  } else if (!contact.email || contact.email.toLowerCase() !== normalizedEmail) {
    // The prospect just dictated/confirmed this address on the call. Update the
    // existing phone-linked contact so email compliance resolves to the same
    // identity. If another row already owns the email, emailContact would have
    // won above and we do not merge records here.
    await db.update(contacts).set({
      email: normalizedEmail,
      metadata: {
        ...(contact.metadata ?? {}),
        lastRequestedEmailCallId: input.callId,
        researchedLeadId: input.leadId ?? (contact.metadata as Record<string, unknown> | null)?.researchedLeadId ?? null,
      },
      updatedAt: now,
    }).where(eq(contacts.id, contact.id));
    contact = { ...contact, email: normalizedEmail };
  }

  if (!contact) throw new Error('Could not create email consent-linked contact');

  await db.insert(consentRecords).values({
    organizationId: ORG_ID,
    contactId: contact.id,
    channel: 'email',
    status: 'granted',
    consentType: 'explicit',
    scope: 'transactional',
    source: 'phone',
    evidence: {
      cartesiaCallId: input.callId,
      requestedOneTimeFollowUpEmail: true,
      confirmedEmail: normalizedEmail,
      capturedBy: AGENT_ID,
    },
    grantedAt: now,
    revokedAt: null,
    // One requested message, not a durable marketing subscription.
    expiresAt: new Date(now.getTime() + 60 * 60_000),
  }).onConflictDoUpdate({
    target: [consentRecords.organizationId, consentRecords.contactId, consentRecords.channel],
    set: {
      status: 'granted',
      consentType: 'explicit',
      scope: 'transactional',
      source: 'phone',
      evidence: {
        cartesiaCallId: input.callId,
        requestedOneTimeFollowUpEmail: true,
        confirmedEmail: normalizedEmail,
        capturedBy: AGENT_ID,
      },
      grantedAt: now,
      revokedAt: null,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
    },
  });

  await db.insert(contactOutreachGates).values({
    organizationId: ORG_ID,
    contactId: contact.id,
    channel: 'email',
    gate: 'allowed',
    lastCheckedAt: now,
    updatedAt: now,
  }).onConflictDoUpdate({
    target: [contactOutreachGates.organizationId, contactOutreachGates.contactId, contactOutreachGates.channel],
    set: {
      gate: 'allowed',
      lastCheckedAt: now,
      updatedAt: now,
    },
  });

  if (input.leadId) {
    const [lead] = await db.select({ enrichment: researchedLeads.enrichment })
      .from(researchedLeads).where(eq(researchedLeads.id, input.leadId)).limit(1);
    if (lead) {
      await db.update(researchedLeads).set({
        contactEmail: normalizedEmail,
        enrichment: {
          ...(lead.enrichment ?? {}),
          outboundCompliance: {
            organizationId: ORG_ID,
            contactId: contact.id,
            linkedAt: now.toISOString(),
            linkedFrom: 'cartesia_requested_email_followup',
          },
        },
      }).where(eq(researchedLeads.id, input.leadId));
    }
  }

  return contact.id;
}


/** Find-or-create the CRM contact for a call, by phone first (email second),
 *  filling in name/email/organization/lead link only where still missing. */
async function ensureCrmContact(input: {
  phone: string; name?: string | null; email?: string | null;
  leadId?: string | null; organizationName?: string | null;
}): Promise<typeof contacts.$inferSelect | null> {
  const phone = normalizeEventPhone(input.phone);
  if (!phone) return null;
  const email = input.email?.trim().toLowerCase() || null;
  let [contactId] = await findContactIdsByDestination(db, phone);
  if (!contactId && email) [contactId] = await findContactIdsByDestination(db, email);
  if (!contactId) {
    contactId = await findOrCreateContact(db, phone, {
      name: input.name ?? null,
      organizationName: input.organizationName ?? null,
      source: 'cartesia_sales_call',
    });
  }
  let [contact] = await db.select().from(contacts).where(eq(contacts.id, contactId)).limit(1);
  if (!contact) return null;

  const patch: Partial<typeof contacts.$inferInsert> = {};
  const name = input.name?.trim();
  if (name && !contact.firstName && !contact.lastName) {
    const [firstName, ...rest] = name.split(/\s+/);
    patch.firstName = firstName?.slice(0, 100) ?? null;
    patch.lastName = rest.join(' ').slice(0, 100) || null;
  }
  if (email && !contact.email) patch.email = email;
  if (!contact.phoneE164) patch.phoneE164 = phone;
  if (input.organizationName && !contact.organizationName) patch.organizationName = input.organizationName;
  const metadata = (contact.metadata ?? {}) as Record<string, unknown>;
  if (input.leadId && metadata.researchedLeadId !== input.leadId) {
    patch.metadata = { ...metadata, researchedLeadId: input.leadId };
  }
  if (Object.keys(patch).length > 0) {
    try {
      await db.update(contacts).set({ ...patch, updatedAt: new Date() }).where(eq(contacts.id, contact.id));
    } catch {
      // The email (or phone) may already belong to another contact row; keep
      // the rest of the enrichment and never merge records from a call tool.
      const { email: _email, phoneE164: _phone, ...rest } = patch;
      if (Object.keys(rest).length > 0) {
        await db.update(contacts).set({ ...rest, updatedAt: new Date() }).where(eq(contacts.id, contact.id));
      }
    }
    [contact] = await db.select().from(contacts).where(eq(contacts.id, contact.id)).limit(1);
  }
  return contact ?? null;
}

async function applyLeadStatus(leadId: string | null | undefined, disposition: string): Promise<void> {
  const target = leadStatusForDisposition(disposition);
  if (!leadId || !target) return;
  const [lead] = await db.select({ status: researchedLeads.status })
    .from(researchedLeads).where(eq(researchedLeads.id, leadId)).limit(1);
  if (!lead) return;
  const next = nextLeadStatus(lead.status, target);
  if (next && next !== lead.status) {
    await db.update(researchedLeads).set({ status: next }).where(eq(researchedLeads.id, leadId));
  }
}

/** One open follow-up task per call + disposition, deduped by a marker in the
 *  task notes so tool/webhook replays do not stack duplicates. A booking
 *  supersedes earlier same-call callback/qualified tasks. Keeps
 *  contacts.next_follow_up_at in step via syncNextFollowUp (operator.ts). */
async function ensureFollowUpTask(input: {
  contactId: string; callId: string; disposition: string; plan: FollowUpPlan;
  name?: string | null; phone: string; notes?: string | null; agentId: string;
}): Promise<void> {
  const marker = `[cartesia-call:${input.callId}:${input.disposition}]`;
  const likeMarker = marker.replace(/[%_\\]/g, '\\$&');
  const likeCall = `[cartesia-call:${input.callId}:`.replace(/[%_\\]/g, '\\$&');
  if (input.disposition === 'appointment_booked') {
    await db.update(crmTasks).set({ status: 'cancelled', updatedAt: new Date() }).where(and(
      eq(crmTasks.contactId, input.contactId),
      eq(crmTasks.status, 'open'),
      sql`${crmTasks.notes} LIKE ${`%${likeCall}%`}`,
      sql`${crmTasks.notes} NOT LIKE ${`%${likeMarker}%`}`,
    ));
  }
  const [existing] = await db.select({ id: crmTasks.id }).from(crmTasks).where(and(
    eq(crmTasks.contactId, input.contactId),
    sql`${crmTasks.notes} LIKE ${`%${likeMarker}%`}`,
  )).limit(1);
  if (!existing) {
    await db.insert(crmTasks).values({
      organizationId: ORG_ID,
      contactId: input.contactId,
      kind: input.plan.kind,
      title: `${input.plan.title}: ${input.name?.trim() || input.phone}`.slice(0, 200),
      notes: [input.notes?.trim(), marker].filter(Boolean).join('\n'),
      dueAt: input.plan.dueAt,
      priority: input.plan.priority,
      status: 'open',
      assignedTo: input.agentId,
      createdBy: input.agentId,
    });
  }
  await syncNextFollowUp(db, input.contactId);
}

/** The CRM half of an outcome write: contact, timeline + interaction (deduped
 *  on the given event suffix), last_contacted_at, lead status, follow-up task.
 *  Lead/task side effects are sales-only; fundraising calls still get the
 *  contact and timeline so the donor history is in the book. */
async function applyCrmOutcomeSideEffects(input: {
  callId: string; phone: string; name?: string | null; email?: string | null;
  leadId?: string | null; organizationName?: string | null;
  disposition: string; appointmentAt?: Date | null; notes?: string | null;
  bodyText?: string | null; agentId: string; callKind: string;
  timelineSuffix: string; direction?: 'inbound' | 'outbound'; occurredAt?: Date;
}): Promise<string | null> {
  const leadId = input.leadId ?? (normalizeEventPhone(input.phone)
    ? (await findLead(normalizeEventPhone(input.phone)!))?.id ?? null
    : null);
  const contact = await ensureCrmContact({
    phone: input.phone, name: input.name, email: input.email,
    leadId, organizationName: input.organizationName,
  });
  const at = input.occurredAt ?? new Date();
  if (contact) {
    const body = input.bodyText?.trim()
      || input.notes?.trim()
      || `Cartesia ${input.callKind} call outcome: ${input.disposition}.`;
    await insertTimelineEvent(db, {
      organizationId: ORG_ID,
      contactId: contact.id,
      channel: 'call',
      direction: input.direction ?? 'outbound',
      actorType: 'agent',
      actorName: input.agentId,
      eventKind: 'call',
      occurredAt: at,
      subject: `Call outcome: ${input.disposition}`,
      bodyText: body.slice(0, 2000),
      provider: 'cartesia',
      providerMessageId: `cartesia-call:${input.callId}:${input.timelineSuffix}`,
      sendRecordTable: 'call_outcomes',
      sendRecordId: outcomeId(input.callId),
      metadata: {
        cartesiaCallId: input.callId,
        disposition: input.disposition,
        callKind: input.callKind,
        researchedLeadId: leadId,
        appointmentAt: input.appointmentAt?.toISOString() ?? null,
      },
    });
    // insertTimelineEvent stamps last_contacted_at for outbound rows; stamp
    // it here too (guarded so a replay never moves it backwards), covering
    // inbound calls and deduped replays alike.
    await db.update(contacts).set({ lastContactedAt: at, updatedAt: new Date() }).where(and(
      eq(contacts.id, contact.id),
      or(isNull(contacts.lastContactedAt), sql`${contacts.lastContactedAt} < ${at.toISOString()}::timestamptz`),
    ));
  }
  if (input.callKind === 'sales') {
    await applyLeadStatus(leadId, input.disposition);
    const plan = followUpPlanForDisposition(input.disposition, new Date(), input.appointmentAt);
    if (plan && contact) {
      await ensureFollowUpTask({
        contactId: contact.id, callId: input.callId, disposition: input.disposition,
        plan, name: input.name, phone: input.phone, notes: input.notes, agentId: input.agentId,
      });
    }
  }
  return contact?.id ?? null;
}

async function saveOutcome(input: {
  callId: string; phone: string; name?: string; leadId?: string; disposition: string;
  appointmentAt?: Date; email?: string; notes?: string;
  callKind?: string; pledgeAmountUsd?: number | null; vipOfferAccepted?: boolean | null;
  agentId?: string; organizationName?: string;
}): Promise<{ contactId: string | null }> {
  const [existing] = await db.select().from(callOutcomes)
    .where(eq(callOutcomes.callId, outcomeId(input.callId))).limit(1);
  const merged = mergeOutcomeFields(existing, {
    phone: input.phone, name: input.name, leadId: input.leadId,
    disposition: input.disposition, appointmentAt: input.appointmentAt,
    email: input.email, notes: input.notes,
    callKind: input.callKind ?? 'sales', agentId: input.agentId ?? AGENT_ID,
    pledgeAmountUsd: input.pledgeAmountUsd, vipOfferAccepted: input.vipOfferAccepted,
  });
  await db.insert(callOutcomes).values({
    id: crypto.randomUUID(), callId: outcomeId(input.callId), ...merged,
  }).onConflictDoUpdate({ target: callOutcomes.callId, set: { ...merged, updatedAt: new Date() } });

  const contactId = await applyCrmOutcomeSideEffects({
    callId: input.callId, phone: merged.customerNumber, name: merged.customerName,
    email: merged.contactEmail, leadId: merged.leadId,
    organizationName: input.organizationName,
    disposition: merged.disposition, appointmentAt: merged.appointmentAt,
    notes: merged.nextAction, agentId: merged.createdByAgentId ?? AGENT_ID,
    callKind: merged.callKind, timelineSuffix: merged.disposition,
  });
  return { contactId };
}

/** Attribute a call event to the Marcus fundraising agent when the payload
 * names its Cartesia agent id; every other event stays on the sales agent.
 * The mid-call fundraising tool already writes the row with the Marcus agent
 * id, so this only matters for calls where no tool ran (voicemail, no answer,
 * provider failure). */
export function agentIdForEvent(event: Record<string, any>): string {
  const agentId = event.agent_id ?? event.call?.agent_id ?? event.call?.agentId;
  if (agentId === MARCUS_CARTESIA_AGENT_ID) return MARCUS_AGENT_ID;
  if (agentId === DANIEL_CARTESIA_AGENT_ID) return DANIEL_AGENT_ID;
  if (agentId === DON_CARTESIA_AGENT_ID) return DON_AGENT_ID;
  return AGENT_ID;
}

export function createCartesiaSalesRouter(): Router {
  const router = Router();
  router.use((req, res, next) => {
    if (!authorized(req, req.path === '/events' ? 'event' : 'tool')) return res.status(401).json({ error: 'Unauthorized' });
    return next();
  });

  router.post('/tools/lookup-lead', async (req, res) => {
    const parsed = z.object({ phone_number: phoneSchema }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Valid phone_number required' });
    try {
      const { phone_number: phone } = parsed.data;
      const [lead, suppressed] = await Promise.all([findLead(phone), isSuppressed(phone)]);
      const [contactId] = await findContactIdsByDestination(db, phone);
      const [contact] = contactId
        ? await db.select().from(contacts).where(eq(contacts.id, contactId)).limit(1)
        : [];
      const national = phone.startsWith('+1') ? phone.slice(2) : phone.slice(1);
      const recentCalls = await db.select({
        disposition: callOutcomes.disposition, summary: callOutcomes.summary,
        nextAction: callOutcomes.nextAction, callKind: callOutcomes.callKind,
        appointmentAt: callOutcomes.appointmentAt,
        createdAt: callOutcomes.createdAt, updatedAt: callOutcomes.updatedAt,
      }).from(callOutcomes)
        .where(or(eq(callOutcomes.customerNumber, phone), eq(callOutcomes.customerNumber, national)))
        .orderBy(desc(callOutcomes.createdAt)).limit(3);
      const recentInteractions = contact ? await db.select({
        channel: interactions.channel, direction: interactions.direction,
        type: interactions.type, subject: interactions.subject,
        bodySummary: interactions.bodySummary, occurredAt: interactions.occurredAt,
      }).from(interactions).where(eq(interactions.contactId, contact.id))
        .orderBy(desc(interactions.occurredAt)).limit(3) : [];
      const contactName = contact
        ? [contact.firstName, contact.lastName].filter(Boolean).join(' ') || null
        : null;
      return res.json({ found: !!lead, lead_id: lead?.id ?? null, company_name: lead?.companyName ?? null,
        decision_maker: lead?.decisionMakerName ?? null, interest: lead?.outreachAngle ?? null,
        status: lead?.status ?? null, do_not_contact: suppressed,
        contact: contact ? {
          contact_id: contact.id, name: contactName, email: contact.email,
          phone: contact.phoneE164, organization_name: contact.organizationName,
          lifecycle_stage: contact.lifecycleStage,
          last_contacted_at: contact.lastContactedAt?.toISOString() ?? null,
          next_follow_up_at: contact.nextFollowUpAt?.toISOString() ?? null,
        } : null,
        last_contacted_at: contact?.lastContactedAt?.toISOString() ?? null,
        next_follow_up_at: contact?.nextFollowUpAt?.toISOString() ?? null,
        recent_calls: recentCalls.map((call) => ({
          disposition: call.disposition, summary: call.summary,
          next_action: call.nextAction, call_kind: call.callKind,
          appointment_at: call.appointmentAt?.toISOString() ?? null,
          created_at: call.createdAt?.toISOString() ?? null,
          updated_at: call.updatedAt?.toISOString() ?? null,
        })),
        recent_interactions: recentInteractions.map((row) => ({
          channel: row.channel, direction: row.direction, type: row.type,
          subject: row.subject, summary: row.bodySummary,
          occurred_at: row.occurredAt?.toISOString() ?? null,
        })),
      });
    } catch { return res.status(503).json({ error: 'CRM lookup unavailable' }); }
  });

  router.post('/tools/capture-and-qualify-lead', async (req, res) => {
    const parsed = z.object({ call_id: callIdSchema, phone_number: phoneSchema, business_name: short(180),
      prospect_name: optional(160), prospect_email: z.string().email().optional(),
      interest_track: z.enum(['voice_bot', 'chat_agent', 'workflow_automation', 'full_stack']),
      call_or_ticket_volume: optional(120), current_tech_stack: optional(300),
      qualification_notes: optional(1000),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Call, phone, business, and interest track required' });
    try {
      const p = parsed.data;
      // Capturing factual CRM details is an internal write, not outbound contact.
      // Do not discard an email the prospect explicitly provides merely because
      // the phone/SMS channel is suppressed; actual outbound actions are gated
      // separately by channel-specific compliance at send time.
      let lead = await findLead(p.phone_number);
      const spoken = { interest_track: p.interest_track, call_or_ticket_volume: p.call_or_ticket_volume,
        current_tech_stack: p.current_tech_stack, qualification_notes: p.qualification_notes,
        cartesia_call_id: p.call_id };
      if (!lead) {
        const id = `cartesia-${crypto.createHash('sha256').update(p.call_id).digest('hex').slice(0, 32)}`;
        await db.insert(researchedLeads).values({ id, companyName: p.business_name,
          decisionMakerName: p.prospect_name ?? null, contactEmail: p.prospect_email ?? null,
          contactPhone: p.phone_number, fitReason: 'Prospect described a potential automation need on a sales call.',
          source: 'cartesia_sales_call', researchedByAgentId: AGENT_ID, status: 'contacted',
          enrichmentData: { sales_call: spoken },
        }).onConflictDoNothing();
        lead = await findLead(p.phone_number);
      } else {
        await db.update(researchedLeads).set({ status: lead.status === 'new' ? 'contacted' : lead.status,
          decisionMakerName: lead.decisionMakerName ?? p.prospect_name ?? null,
          contactEmail: lead.contactEmail ?? p.prospect_email ?? null,
          enrichmentData: { ...(lead.enrichmentData ?? {}), sales_call: spoken },
        }).where(eq(researchedLeads.id, lead.id));
      }
      const [prior] = await db.select({ disposition: callOutcomes.disposition })
        .from(callOutcomes).where(eq(callOutcomes.callId, outcomeId(p.call_id))).limit(1);
      let contactId: string | null = null;
      if (!prior || prior.disposition === 'no_decision') {
        ({ contactId } = await saveOutcome({ callId: p.call_id,
          phone: p.phone_number, name: p.prospect_name, leadId: lead?.id,
          disposition: 'no_decision', notes: p.qualification_notes,
          email: p.prospect_email, organizationName: p.business_name }));
      } else {
        // A stronger outcome already owns this call; still land the captured
        // identity in the contact book and mark the lead contacted.
        const contact = await ensureCrmContact({ phone: p.phone_number,
          name: p.prospect_name, email: p.prospect_email,
          leadId: lead?.id ?? null, organizationName: p.business_name });
        contactId = contact?.id ?? null;
        await applyLeadStatus(lead?.id, 'contacted');
      }
      return res.json({ saved: true, lead_id: lead?.id ?? null, contact_id: contactId });
    } catch { return res.status(503).json({ error: 'CRM write unavailable' }); }
  });

  router.post('/tools/send-requested-followup-email', async (req, res) => {
    const parsed = z.object({
      call_id: callIdSchema,
      phone_number: phoneSchema,
      prospect_email: z.string().email(),
      prospect_name: optional(160),
      follow_up_type: z.enum(['buildmybot_overview', 'apex_overview']).default('buildmybot_overview'),
      requested_by_prospect: z.literal(true),
    }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Confirmed email and explicit prospect request are required' });
    }

    try {
      const p = parsed.data;
      const normalizedEmail = p.prospect_email.trim().toLowerCase();
      const lead = await findLead(p.phone_number);
      const eventId =
        'requested-email:' + p.call_id + ':' +
        crypto.createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 16);

      const [prior] = await db.select({ id: providerEvents.id }).from(providerEvents).where(and(
        eq(providerEvents.provider, 'cartesia'),
        eq(providerEvents.externalEventId, eventId),
      )).limit(1);
      if (prior) {
        return res.json({ sent: true, already_sent: true, to: normalizedEmail });
      }

      await recordExplicitEmailConsent({
        phone: p.phone_number,
        email: normalizedEmail,
        callId: p.call_id,
        leadId: lead?.id ?? null,
      });

      const firstName = p.prospect_name?.trim().split(/\s+/)[0] || 'there';
      const isBuildMyBot = p.follow_up_type === 'buildmybot_overview';
      const subject = isBuildMyBot
        ? 'BuildMyBot follow-up you requested'
        : 'APEX follow-up you requested';
      const productName = isBuildMyBot ? 'BuildMyBot' : 'APEX Work Solutions';
      const productUrl = isBuildMyBot ? 'https://www.buildmybot.app/' : 'https://apexwork.org/';
      const html =
        '<p>Hi ' + firstName.replace(/[<>&"]/g, '') + ',</p>' +
        '<p>As requested, here is the follow-up from our call.</p>' +
        '<p><strong>' + productName + '</strong>: <a href="' + productUrl + '">' + productUrl + '</a></p>' +
        (isBuildMyBot
          ? '<p>BuildMyBot helps businesses handle inbound calls and automate follow-up workflows.</p>'
          : '<p>APEX is an AI-powered business automation and revenue-workforce platform.</p>') +
        '<p>— Don<br>BuildMyBot / APEX</p>';
      const text =
        'Hi ' + firstName + ',\n\n' +
        'As requested, here is the follow-up from our call.\n\n' +
        productName + ': ' + productUrl + '\n\n' +
        (isBuildMyBot
          ? 'BuildMyBot helps businesses handle inbound calls and automate follow-up workflows.\n\n'
          : 'APEX is an AI-powered business automation and revenue-workforce platform.\n\n') +
        '— Don\nBuildMyBot / APEX';

      const sendId = crypto.randomUUID();
      await createQueuedEmailSend({
        id: sendId,
        leadId: lead?.id ?? null,
        toEmail: normalizedEmail,
        toName: p.prospect_name ?? null,
        subject,
        body: html,
        createdByAgentId: AGENT_ID,
      });
      let result: Awaited<ReturnType<typeof deliverQueuedEmailSend>>;
      try {
        result = await deliverQueuedEmailSend(sendId, normalizedEmail, subject, html, {
          text,
          leadId: lead?.id ?? null,
          purpose: 'requested_followup_email',
        });
      } catch (error) {
        const { SendSafeguardError } = await import('@workspace/core');
        if (error instanceof SendSafeguardError) {
          return res.status(202).json({
            sent: false,
            awaitingSafeguard: true,
            sendJobId: error.jobId,
            error: 'Nothing was sent. Clear this send in Pending sends.',
          });
        }
        throw error;
      }
      if (!result.success) {
        return res.status(result.status === 'suppressed' ? 409 : 503).json({
          sent: false,
          error: result.error ?? 'Requested email could not be sent',
        });
      }

      const now = new Date();
      await db.insert(providerEvents).values({
        provider: 'cartesia',
        externalEventId: eventId,
        eventType: 'requested_email_sent',
        payload: {
          call_id: p.call_id,
          email_send_id: sendId,
          follow_up_type: p.follow_up_type,
        },
        status: 'processed',
        processedAt: now,
      }).onConflictDoNothing();

      if (lead) {
        await db.update(researchedLeads).set({ contactEmail: normalizedEmail })
          .where(eq(researchedLeads.id, lead.id));
      }
      // Record the confirmed address only; next_action belongs to the call
      // outcome and must not be clobbered by the email side effect.
      await db.update(callOutcomes).set({
        contactEmail: normalizedEmail,
        updatedAt: now,
      }).where(eq(callOutcomes.callId, outcomeId(p.call_id)));

      return res.json({
        sent: true,
        email_send_id: sendId,
        to: normalizedEmail,
        message: 'Requested follow-up email sent.',
      });
    } catch (error) {
      return res.status(503).json({
        sent: false,
        error: error instanceof Error ? error.message.slice(0, 240) : 'Requested email could not be sent',
      });
    }
  });

  router.post('/tools/check-calendar-availability', async (req, res) => {
    const parsed = z.object({ start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      timezone: short(80), preferred_time_of_day: z.enum(['morning', 'afternoon', 'any']).default('any') }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Start/end dates and timezone required' });
    if (!calendarBookingConfigured()) return res.status(503).json({ error: 'Live calendar is not connected; offer a callback instead' });
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: parsed.data.timezone });
      const { start_date, end_date, timezone, preferred_time_of_day } = parsed.data;
      if (start_date > end_date || (Date.parse(end_date) - Date.parse(start_date)) > 14 * 86400_000)
        return res.status(400).json({ error: 'Use a date range of at most 14 days' });
      const [startYear, startMonth, startDay] = start_date.split('-').map(Number);
      const [endYear, endMonth, endDay] = end_date.split('-').map(Number);
      const start = zonedTimeToUtc(startYear!, startMonth!, startDay!, 0, 0, timezone);
      const end = zonedTimeToUtc(endYear!, endMonth!, endDay! + 1, 0, 0, timezone);
      const found = await getCalendarBookingService().findSlots(calendarOrganizationId(), start, end);
      const offered = found.filter((slot) => {
        const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' }).format(slot.start)) % 24;
        return preferred_time_of_day === 'any' || (preferred_time_of_day === 'morning' ? hour < 12 : hour >= 12);
      }).slice(0, 3);
      // The label is the ONLY spoken form of a slot. `start` is a UTC instant
      // for the booking tool, never a time to say out loud.
      const slots = offered.map((slot) => ({
        start: slot.start.toISOString(),
        end: slot.end.toISOString(),
        label: formatSalesSlotLabel(slot.start, timezone),
        timezone,
      }));
      return res.json({
        slots,
        slot_times: slots.map((slot) => slot.start),
        timezone,
        invite_sent: false,
        message: slots.length > 0
          ? `Available: ${slots.map((slot) => slot.label).join('; ')}. Offer these labels exactly as written. Never convert or read the ISO start values aloud. Before booking, read back the chosen day, time and zone from its label and get an explicit yes.`
          : 'No openings in that range. Ask for different dates or offer a callback.',
      });
    } catch (err) {
      if (err instanceof CalendarNotConnectedError) {
        return res.status(503).json({ error: 'Live calendar is not connected; offer a callback instead' });
      }
      console.error('[cartesia-sales] check-calendar-availability failed:', err instanceof Error ? err.message : err);
      return res.status(503).json({ error: 'Calendar unavailable; do not promise a time' });
    }
  });

  router.post('/tools/book-consultation', async (req, res) => {
    const parsed = z.object({ call_id: callIdSchema, phone_number: phoneSchema,
      prospect_name: short(160), prospect_email: z.string().email(), slot_time: z.string().datetime({ offset: true }),
      timezone: short(80), scope_summary: optional(500), confirmed_label: optional(160) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Confirmed slot, name, email, phone, timezone and call_id required' });
    if (!calendarBookingConfigured()) return res.status(503).json({ error: 'Live calendar is not connected; offer a callback instead' });
    try {
      const p = parsed.data;
      new Intl.DateTimeFormat('en-US', { timeZone: p.timezone });
      if (await isSuppressed(p.phone_number)) return res.status(409).json({ error: 'Contact opted out' });
      const at = new Date(p.slot_time);
      if (at.getTime() <= Date.now()) return res.status(400).json({ error: 'Slot is in the past' });
      const label = formatSalesSlotLabel(at, p.timezone);
      // If the agent states the label it read back, it must match the slot
      // being booked; a mismatch means the spoken time and the stored
      // instant disagree, so refuse and make it re-confirm.
      if (p.confirmed_label && p.confirmed_label.trim().toLowerCase() !== label.toLowerCase()) {
        return res.status(409).json({
          booked: false,
          label,
          error: `That slot is ${label}, not "${p.confirmed_label}". Read back "${label}" and get an explicit yes before booking.`,
        });
      }
      const [existing] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, outcomeId(p.call_id))).limit(1);
      if (existing?.disposition === 'appointment_booked') {
        await applyCrmOutcomeSideEffects({ callId: p.call_id, phone: p.phone_number,
          name: p.prospect_name, email: p.prospect_email,
          leadId: existing.leadId ?? (await findLead(p.phone_number))?.id ?? null,
          disposition: 'appointment_booked', appointmentAt: existing.appointmentAt ?? at,
          notes: existing.nextAction, agentId: AGENT_ID, callKind: 'sales',
          timelineSuffix: 'appointment_booked' });
        const existingLabel = existing.appointmentAt ? formatSalesSlotLabel(existing.appointmentAt, p.timezone) : label;
        return res.json({ booked: true, already_booked: true, invite_sent: false,
          start: existing.appointmentAt?.toISOString(), label: existingLabel, timezone: p.timezone,
          message: `Already booked for ${existingLabel}. Confirm only that label.` });
      }
      const service = getCalendarBookingService();
      const settings = await service.getSettings(calendarOrganizationId());
      const result = await service.book({
        organizationId: calendarOrganizationId(),
        start: at,
        end: new Date(at.getTime() + settings.slotMinutes * 60_000),
        title: `Consultation with ${p.prospect_name}`,
        attendeeEmail: p.prospect_email,
        attendeeName: p.prospect_name,
        notes: p.scope_summary ?? null,
        actor: { kind: 'agent', id: AGENT_ID, name: 'Cartesia Sales' },
      });
      let recorded = true;
      try {
        await saveOutcome({ callId: p.call_id, phone: p.phone_number, name: p.prospect_name,
          leadId: (await findLead(p.phone_number))?.id, disposition: 'appointment_booked',
          appointmentAt: at, email: p.prospect_email,
          notes: `APEX meeting ${result.meeting.id}; invite waits for the send safeguard; ${p.scope_summary ?? ''}` });
      } catch { recorded = false; }
      return res.json({
        booked: true,
        invite_sent: false,
        recorded,
        meeting_id: result.meeting.id,
        start: result.meeting.start.toISOString(),
        label,
        timezone: p.timezone,
        message: `Booked for ${label}. Confirm only that label. Time is held; the invite is not sent until the send safeguard clears.`,
      });
    } catch (err) {
      if (err instanceof DoNotContactError) return res.status(409).json({ error: 'Contact opted out' });
      if (err instanceof SlotUnavailableError) return res.status(409).json({ error: 'That time is not available; do not claim it is booked' });
      if (err instanceof CalendarNotConnectedError) return res.status(503).json({ error: 'Live calendar is not connected; offer a callback instead' });
      console.error('[cartesia-sales] book-consultation failed:', err instanceof Error ? err.message : err);
      return res.status(503).json({ error: 'Booking failed; do not claim it is booked' });
    }
  });

  router.post('/tools/record-outcome', async (req, res) => {
    const parsed = z.object({ call_id: callIdSchema, phone_number: phoneSchema,
      disposition: z.enum(['qualified', 'callback_requested', 'not_interested', 'no_decision', 'dnc']),
      prospect_name: optional(160), notes: optional(500), opt_out_quote: optional(240) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid call outcome' });
    if (parsed.data.disposition === 'dnc' && !isExplicitOptOut(parsed.data.opt_out_quote))
      return res.status(400).json({ error: 'DNC requires an explicit spoken opt-out; ask for clarification if uncertain' });
    try {
      const p = parsed.data;
      if (p.disposition === 'dnc' && await isSavedRehearsalPhone(p.phone_number)) {
        console.warn(`[cartesia-sales] dnc on call ${p.call_id} for the saved rehearsal phone (***-***-${p.phone_number.replace(/\D/g, '').slice(-4)}): outcome recorded, suppression NOT written`);
      } else if (p.disposition === 'dnc') {
        const [existing] = await db.select({ id: suppressions.id }).from(suppressions).where(and(
          eq(suppressions.organizationId, ORG_ID), eq(suppressions.phoneE164, p.phone_number), eq(suppressions.channel, 'all'),
          // A lifted row is history, not a live block: a fresh spoken opt-out
          // has to write a new blocking record.
          isNull(suppressions.liftedAt))).limit(1);
        if (!existing) await db.insert(suppressions).values({ organizationId: ORG_ID,
          phoneE164: p.phone_number, channel: 'all', reason: 'dnc', source: 'cartesia_sales_call' });
      }
      const [existingOutcome] = await db.select({ disposition: callOutcomes.disposition })
        .from(callOutcomes).where(eq(callOutcomes.callId, outcomeId(p.call_id))).limit(1);
      if (existingOutcome?.disposition === 'dnc') return res.json({ recorded: true, do_not_contact: true });
      if (existingOutcome?.disposition === 'appointment_booked' && p.disposition !== 'dnc') {
        const [booked] = await db.select().from(callOutcomes)
          .where(eq(callOutcomes.callId, outcomeId(p.call_id))).limit(1);
        await applyCrmOutcomeSideEffects({ callId: p.call_id, phone: p.phone_number,
          name: p.prospect_name ?? booked?.customerName, email: booked?.contactEmail,
          leadId: booked?.leadId ?? (await findLead(p.phone_number))?.id ?? null,
          disposition: 'appointment_booked', appointmentAt: booked?.appointmentAt,
          notes: booked?.nextAction, agentId: AGENT_ID, callKind: 'sales',
          timelineSuffix: 'appointment_booked' });
        return res.json({ recorded: true, preserved_booking: true });
      }
      await saveOutcome({ callId: p.call_id, phone: p.phone_number, name: p.prospect_name,
        leadId: (await findLead(p.phone_number))?.id, disposition: p.disposition, notes: p.notes });
      return res.json({ recorded: true, do_not_contact: p.disposition === 'dnc' });
    } catch { return res.status(503).json({ error: 'Outcome was not saved' }); }
  });

  // Marcus fundraising outcome (2026-12-01). Same bearer auth, same DNC rules
  // and the same number-level suppression as the sales outcome tool, but the
  // row is stored distinctly: call_kind 'fundraising', created_by_agent_id
  // 'apex-marcus-fundraising', and the pledge amount / VIP acceptance travel
  // with it. The sales dispositions are not reused here.
  router.post('/tools/record-fundraising-outcome', async (req, res) => {
    const parsed = z.object({ call_id: callIdSchema, phone_number: phoneSchema,
      disposition: z.enum(['donation_pledged', 'donation_made', 'callback_requested', 'not_interested', 'no_decision', 'dnc']),
      donor_name: optional(160), notes: optional(500),
      // Coerced, not strict: a model that sends the amount as "150" must not
      // lose the whole outcome to a 400. Finite/positive/max still apply.
      pledge_amount: z.coerce.number().finite().positive().max(1_000_000).optional(),
      vip_offer_accepted: z.boolean().optional(),
      opt_out_quote: optional(240) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid fundraising outcome' });
    if (parsed.data.disposition === 'dnc' && !isExplicitOptOut(parsed.data.opt_out_quote))
      return res.status(400).json({ error: 'DNC requires an explicit spoken opt-out; ask for clarification if uncertain' });
    try {
      const p = parsed.data;
      if (p.disposition === 'dnc' && await isSavedRehearsalPhone(p.phone_number)) {
        console.warn(`[cartesia-sales] dnc on fundraising call ${p.call_id} for the saved rehearsal phone (***-***-${p.phone_number.replace(/\D/g, '').slice(-4)}): outcome recorded, suppression NOT written`);
      } else if (p.disposition === 'dnc') {
        const [existing] = await db.select({ id: suppressions.id }).from(suppressions).where(and(
          eq(suppressions.organizationId, ORG_ID), eq(suppressions.phoneE164, p.phone_number), eq(suppressions.channel, 'all'),
          // A lifted row is history, not a live block: a fresh spoken opt-out
          // has to write a new blocking record.
          isNull(suppressions.liftedAt))).limit(1);
        if (!existing) await db.insert(suppressions).values({ organizationId: ORG_ID,
          phoneE164: p.phone_number, channel: 'all', reason: 'dnc', source: 'cartesia_fundraising_call' });
      }
      const [existingOutcome] = await db.select({ disposition: callOutcomes.disposition })
        .from(callOutcomes).where(eq(callOutcomes.callId, outcomeId(p.call_id))).limit(1);
      if (existingOutcome?.disposition === 'dnc') return res.json({ recorded: true, do_not_contact: true });
      await saveOutcome({ callId: p.call_id, phone: p.phone_number, name: p.donor_name,
        leadId: (await findLead(p.phone_number))?.id, disposition: p.disposition, notes: p.notes,
        callKind: 'fundraising', pledgeAmountUsd: p.pledge_amount,
        vipOfferAccepted: p.vip_offer_accepted, agentId: MARCUS_AGENT_ID });
      return res.json({ recorded: true, do_not_contact: p.disposition === 'dnc' });
    } catch { return res.status(503).json({ error: 'Fundraising outcome was not saved' }); }
  });

  router.post('/tools/send-demo-link', async (req, res) => {
    const parsed = z.object({ call_id: callIdSchema, phone_number: phoneSchema, consent_to_text: z.literal(true),
      demo_type: z.enum(['buildmybot_live_demo', 'apex_overview']) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Phone and explicit permission to text required' });
    const p = parsed.data;
    const key = process.env.TELNYX_API_KEY;
    const from = process.env.APEX_FRONT_DESK_NUMBER;
    if (!key || !from) return res.status(503).json({ error: 'SMS provider not configured' });
    try {
      if (await isSuppressed(p.phone_number)) return res.status(409).json({ error: 'Contact opted out' });

      const lead = await findLead(p.phone_number);
      const contactId = await recordExplicitSmsConsent({
        phone: p.phone_number,
        callId: p.call_id,
        leadId: lead?.id ?? null,
      });
      const compliance = await evaluateOutboundAction({
        organizationId: ORG_ID,
        contactId,
        channel: 'sms',
        destination: p.phone_number,
        purpose: 'requested_demo_link',
      });
      if (compliance.decision !== 'allow') {
        return res.status(409).json({
          error: 'SMS blocked by compliance evaluator',
          reasons: compliance.reasons.map((reason) => reason.code),
        });
      }

      const url = p.demo_type === 'buildmybot_live_demo' ? 'https://www.buildmybot.app/' : 'https://apexwork.org/';
      const eventId = `demo:${p.call_id}:${p.demo_type}`;
      const [prior] = await db.select({ id: providerEvents.id }).from(providerEvents).where(and(
        eq(providerEvents.provider, 'cartesia'), eq(providerEvents.externalEventId, eventId))).limit(1);
      if (prior) return res.json({ sent: true, already_sent: true, url });
      const text = `As requested, here is ${p.demo_type === 'buildmybot_live_demo' ? 'BuildMyBot' : 'APEX Work Solutions'}: ${url} Reply STOP to opt out.`;
      try {
        await assertContactSendable({ channel: 'sms', destination: p.phone_number, contactId });
      } catch (error) {
        if (error instanceof SendBlockedError) return res.status(409).json({ error: error.message, doNotContact: true });
        throw error;
      }
      try {
        const { assertSendAllowed, openOutboundSendJob } = await import('@workspace/core');
        const opened = await openOutboundSendJob({
          caller: 'voice',
          createdBy: AGENT_ID,
          storyKey: p.call_id,
          recipients: [{
            channel: 'sms',
            destination: p.phone_number,
            messageText: text,
            payload: { kind: 'telnyx_sms', from, text },
          }],
        });
        await assertSendAllowed(opened.jobId, p.phone_number, 'sms');
      } catch (error) {
        const { SendSafeguardError } = await import('@workspace/core');
        if (error instanceof SendSafeguardError) {
          return res.status(202).json({
            sent: false,
            awaitingSafeguard: true,
            sendJobId: error.jobId,
            error: 'Nothing was sent. Clear this send in Pending sends.',
          });
        }
        throw error;
      }
      const response = await fetch('https://api.telnyx.com/v2/messages', { method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: p.phone_number, text }), signal: AbortSignal.timeout(6000) });
      if (!response.ok) throw new Error(`SMS provider returned ${response.status}`);
      const result = await response.json() as { data?: { id?: string } };
      try {
        const id = crypto.randomUUID();
        await commitSmsMessage({ id, direction: 'outbound',
          counterpartyNumber: p.phone_number, fromNumber: from, toNumber: p.phone_number,
          body: text, status: 'sent', providerId: result.data?.id, createdByAgentId: AGENT_ID,
        }, { actorType: 'agent', actorName: AGENT_ID });
        await db.insert(providerEvents).values({ provider: 'cartesia',
          externalEventId: eventId, eventType: 'demo_link_sent',
          payload: { call_id: p.call_id, sms_id: id, demo_type: p.demo_type }, status: 'processed',
          processedAt: new Date() }).onConflictDoNothing();
        return res.json({ sent: true, recorded: true, url });
      } catch {
        // Provider accepted the text. Do not invite the agent to resend it.
        return res.json({ sent: true, recorded: false, url });
      }
    } catch { return res.status(503).json({ error: 'Text could not be sent; do not say it was delivered' }); }
  });

  router.post('/events', async (req, res) => {
    const event = req.body as Record<string, any>;
    if (!event || typeof event.webhook_request_id !== 'string' || typeof event.call_id !== 'string' ||
      typeof event.type !== 'string')
      return res.status(400).json({ error: 'Invalid event' });

    // One webhook is attached to the canonical Cartesia sales agent, so Cartesia
    // also sends lifecycle/turn events we do not need to persist. They are valid
    // authenticated deliveries, not errors: ACK them to prevent pointless retries.
    if (!['call_completed', 'call_failed', 'post_call_analysis'].includes(event.type))
      return res.json({ received: true, ignored: true, type: event.type });

    try {
      const call = event.call ?? {};
      if (event.type === 'call_completed' || event.type === 'call_failed') {
        await markLineFree({ callId: outcomeId(event.call_id), reason: event.type });
      }
      const params = call.telephony_params ?? {};
      const rawPhone = params.direction === 'inbound' ? params.from : params.to;
      const [current] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, outcomeId(event.call_id))).limit(1);
      // Resolve lead/contact by phone when no mid-call tool ran (voicemail,
      // no answer, provider failure), so finalization still lands in the CRM.
      const phone = normalizeEventPhone(rawPhone) ?? normalizeEventPhone(current?.customerNumber);
      const lead = current?.leadId
        ? (await db.select().from(researchedLeads).where(eq(researchedLeads.id, current.leadId)).limit(1))[0]
        : (phone ? await findLead(phone) : undefined);
      const leadId = current?.leadId ?? lead?.id ?? null;
      const customerName = current?.customerName ?? lead?.decisionMakerName ?? null;
      const contactEmail = current?.contactEmail ?? lead?.contactEmail ?? null;
      const eventAgentId = agentIdForEvent(event);
      const agentId = current?.createdByAgentId && !GENERIC_SALES_AGENT_IDS.has(current.createdByAgentId)
        ? current.createdByAgentId
        : (eventAgentId !== AGENT_ID ? eventAgentId : current?.createdByAgentId ?? eventAgentId);
      const callKind = current?.callKind
        ?? (agentIdForEvent(event) === MARCUS_AGENT_ID ? 'fundraising' : 'sales');
      const direction = params.direction === 'inbound' ? 'inbound' as const : 'outbound' as const;
      const endedAtRaw = call.ended_at ?? call.end_time ?? event.timestamp ?? event.created_at;
      const endedAtParsed = typeof endedAtRaw === 'string' ? new Date(endedAtRaw) : null;
      const occurredAt = endedAtParsed && !Number.isNaN(endedAtParsed.getTime())
        && endedAtParsed.getTime() <= Date.now() + 5 * 60_000 ? endedAtParsed : new Date();

      if (event.type === 'post_call_analysis') {
        if (typeof event.analysis?.summary === 'string') {
          const summary = event.analysis.summary.slice(0, 2000);
          await db.insert(callOutcomes).values({
            id: crypto.randomUUID(), callId: outcomeId(event.call_id),
            leadId, customerNumber: phone ?? current?.customerNumber ?? '',
            customerName, contactEmail,
            disposition: current?.disposition ?? 'no_decision', summary,
            nextAction: current?.nextAction ?? null, createdByAgentId: agentId,
            callKind,
          }).onConflictDoUpdate({ target: callOutcomes.callId,
            set: { summary, leadId, customerName, contactEmail, createdByAgentId: agentId,
              ...(phone ? { customerNumber: phone } : {}), updatedAt: new Date() } });
          if (phone) await applyCrmOutcomeSideEffects({
            callId: event.call_id, phone, name: customerName, email: contactEmail,
            leadId, disposition: current?.disposition ?? 'no_decision',
            appointmentAt: current?.appointmentAt, notes: current?.nextAction,
            bodyText: summary, agentId, callKind, direction, occurredAt,
            timelineSuffix: `analysis:${crypto.createHash('sha256').update(summary).digest('hex').slice(0, 12)}`,
          });
        }
      } else {
        // Never overwrite a meaningful decision captured by a mid-call tool.
        // When no tool could run (voicemail/no-answer/provider failure), infer a
        // conservative lifecycle disposition so the operator sees what happened
        // without having to read the raw transcript.
        const transcript = Array.isArray(call.transcript) ? call.transcript
          .map((turn: { role?: string; text?: string }) => `${turn.role ?? 'unknown'}: ${turn.text ?? ''}`).join('\n').slice(0, 50000) : null;
        const disposition = inferCartesiaLifecycleDisposition(event.type, call, current?.disposition);
        const summary = lifecycleSummary(disposition, call.summary, current?.summary);
        const nextAction = lifecycleNextAction(disposition, current?.nextAction);
        const endedReason = typeof call.end_reason === 'string'
          ? call.end_reason.slice(0, 500)
          : (typeof call.error_message === 'string' ? call.error_message.slice(0, 500) : current?.endedReason ?? null);

        await db.insert(callOutcomes).values({
          id: crypto.randomUUID(),
          callId: outcomeId(event.call_id),
          leadId,
          customerNumber: phone ?? current?.customerNumber ?? '',
          customerName,
          contactEmail,
          disposition,
          transcript: transcript ?? current?.transcript ?? null,
          summary,
          nextAction,
          endedReason,
          createdByAgentId: agentId,
          callKind,
        }).onConflictDoUpdate({
          target: callOutcomes.callId,
          set: {
            leadId,
            ...(phone ? { customerNumber: phone } : {}),
            customerName,
            contactEmail,
            disposition,
            transcript: transcript ?? current?.transcript ?? null,
            summary,
            nextAction,
            endedReason,
            createdByAgentId: agentId,
            updatedAt: new Date(),
          },
        });
        // Final CRM write for the call, deduped on the final event id so a
        // webhook replay does not duplicate timeline/interaction/task rows.
        if (phone) await applyCrmOutcomeSideEffects({
          callId: event.call_id, phone, name: customerName, email: contactEmail,
          leadId, disposition, appointmentAt: current?.appointmentAt,
          notes: nextAction, bodyText: summary, agentId, callKind,
          direction, occurredAt, timelineSuffix: 'final',
        });
      }
      return res.json({ received: true });
    } catch { return res.status(503).json({ error: 'Webhook storage unavailable' }); }
  });
  return router;
}
