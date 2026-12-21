import { Router } from 'express';
import crypto from 'crypto';
import { db, researchedLeads, logs, smsMessages, callBridgeSessions, callOutcomes, contacts, suppressions } from '@workspace/db';
import { and, eq, gt, isNull, or, desc } from 'drizzle-orm';
import type { ApexCEO } from '@workspace/agents';
import { applyDoNotContact, assertOutboundAllowed, assertContactSendable, calendarBookingConfigured, calendarOrganizationId, CalendarNotConnectedError, commitSmsMessage, DoNotContactError, getCalendarBookingService, getWorkspaceRoot, inboundSmsAuthorized, isOptOutMessage, markLineBusy, markLineFree, SlotUnavailableError, verifyTelnyxWebhookSignature, zonedTimeToUtc } from '@workspace/core';

// ─── Apex Front Desk — Telnyx AI Assistant tool-calling surface ─────────────
//
// Backs the "Apex Front Desk" Telnyx-hosted AI Assistant (configured directly
// in the Telnyx account, not in this repo — Telnyx owns the voice/STT/LLM/TTS
// loop entirely; this router is only the set of custom actions the assistant
// can take mid-call). Three endpoints:
//
//   POST /dynamic-variables       — Telnyx calls this once at conversation
//                                   start (assistant's dynamic_variables_
//                                   webhook_url) so the greeting/instructions
//                                   can reference a real caller name instead
//                                   of a blank template.
//   POST /tools/take-message      — the assistant's "I'll pass this along"
//                                   action. Creates a real followup goal in
//                                   Apex (ceo.submitGoal), not just a log line
//                                   — a human/agent actually sees it.
//   POST /tools/send-confirmation — sends a fixed-template confirmation by
//                                   email and/or SMS. Deliberately NOT the
//                                   general send_email tool's freeform body:
//                                   this fires from an unsupervised live call
//                                   with no human approving each send, so the
//                                   content is a template Apex generates from
//                                   structured fields (name/reason), never
//                                   text the assistant composed itself.
//   POST /tools/lookup-caller-history — on-demand version of the
//                                   dynamic-variables lookup below. Unlike
//                                   dynamic-variables (which fires once, keyed
//                                   to the number the call connected from),
//                                   the assistant can call this mid-conversation
//                                   when a caller gives a DIFFERENT callback
//                                   number, and it also surfaces recent SMS
//                                   history dynamic-variables never carries.
//   POST /tools/check-calendar-availability — bookable slots from the same
//                                   APEX calendar booking service the Cartesia
//                                   sales tools use (org "apex" by default).
//                                   Read-only; never promises a time the
//                                   service did not return.
//   POST /tools/book-appointment  — books one of those slots through the
//                                   booking service (Google event created
//                                   with sendUpdates="none"; the invite waits
//                                   in Pending sends like every other APEX
//                                   booking) and records the call outcome as
//                                   appointment_booked. The assistant must
//                                   only call this after the caller confirms
//                                   a slot check-calendar-availability
//                                   returned; the service re-checks the slot
//                                   either way and refuses a taken time.
//
//   POST /events                  — Telnyx AI conversation lifecycle/insight
//                                   webhook. Persists inbound callback history
//                                   (summary, transcript, next action, outcome)
//                                   into call_outcomes for the next contact.
//   POST /sms-inbound             — Telnyx messaging-profile webhook for the
//                                   same number: logs an inbound text and
//                                   opens a followup goal, same as a missed
//                                   call would.
//
// Auth: Telnyx's AI-Assistant webhooks are a different subsystem from the
// Call Control webhooks routes/telnyx-webhook.ts protects with a header
// secret, and it is not confirmed here whether custom headers are
// deliverable on every one of these callback types. A query-string secret is
// used instead because it works unconditionally — the secret lives in the
// URL registered with Telnyx, not in a header Telnyx may or may not forward.
// Rotate by changing TELNYX_ASSISTANT_WEBHOOK_SECRET and re-saving the
// assistant/messaging-profile config with the new URL.
//
// NOTE ON PAYLOAD SHAPES: Telnyx's exact request body for dynamic-variables
// and assistant tool calls could not be fully confirmed against documentation
// in this environment. Every parser below is deliberately tolerant (several
// plausible field-name variants) and every request is logged with its full
// raw body on first receipt so the real shape can be confirmed and any dead
// branches trimmed after the first live call.

const CALLER_NAME_GOAL_PRIORITY_URGENT = 1;
const CALLER_NAME_GOAL_PRIORITY_NORMAL = 3;

function verifyAssistantKey(query: Record<string, unknown>): boolean {
  const secret = process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET;
  if (!secret) {
    console.error('[Telnyx Assistant] TELNYX_ASSISTANT_WEBHOOK_SECRET is not configured; rejecting request.');
    return false;
  }
  const received = typeof query.key === 'string' ? query.key : '';
  if (!received || received.length !== secret.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(received), Buffer.from(secret));
  } catch {
    return false;
  }
}

/** Digits-only comparison so +1 vs no-plus, spaces, and dashes never cause a
 *  known caller to look unrecognized. Exported for direct guard testing. */
export function normalizePhone(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\D/g, '').replace(/^1(\d{10})$/, '$1');
}

/** Best-effort extraction of the caller's number across the field names this
 *  could plausibly arrive under (see NOTE ON PAYLOAD SHAPES above). Exported
 *  for direct guard testing. */
export function extractCallerNumber(body: Record<string, unknown>): string {
  const data = body.data as Record<string, unknown> | undefined;
  const dataPayload = data?.payload as Record<string, unknown> | undefined;
  const payload = body.payload as Record<string, unknown> | undefined;
  const call = body.call as Record<string, unknown> | undefined;
  const candidates = [
    dataPayload?.telnyx_end_user_target,
    dataPayload?.end_user_target,
    dataPayload?.from,
    dataPayload?.caller_number,
    payload?.telnyx_end_user_target,
    payload?.end_user_target,
    body.telnyx_end_user_target,
    body.end_user_target,
    body.from,
    body.caller_number,
    call?.from,
    payload?.from,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

/** The number the caller dialed, i.e. which of OUR lines this call is on. */
function extractDialedNumber(body: Record<string, unknown>): string {
  const data = body.data as Record<string, unknown> | undefined;
  const dataPayload = data?.payload as Record<string, unknown> | undefined;
  const payload = body.payload as Record<string, unknown> | undefined;
  const candidates = [
    dataPayload?.telnyx_agent_target,
    dataPayload?.to,
    payload?.telnyx_agent_target,
    payload?.to,
    body.telnyx_agent_target,
    body.to,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function extractCallControlId(body: Record<string, unknown>): string {
  const data = body.data as Record<string, unknown> | undefined;
  const dataPayload = data?.payload as Record<string, unknown> | undefined;
  const payload = body.payload as Record<string, unknown> | undefined;
  const candidates = [
    dataPayload?.call_control_id,
    payload?.call_control_id,
    body.call_control_id,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

function firstNameFrom(fullName: string): string {
  const trimmed = fullName.trim();
  if (!trimmed || /^first\s+name$/i.test(trimmed)) return 'there';
  return trimmed.split(/\s+/)[0] || 'there';
}

export function agentDisplayName(agentId: string | null | undefined): string {
  if (!agentId) return 'Don';
  if (agentId === 'apex-sales-don') return 'Don';
  if (agentId === 'apex-front-desk') return 'Barbara';
  if (agentId === 'apex-marcus-fundraising') return 'Marcus';
  // Daniel is the canonical APEX sales agent; legacy generic sales ids are
  // his dispatch/tool rows. The spoken name is operator-configured
  // (CARTESIA_SALES_SPOKEN_NAME=Daniel in production), never hardcoded Don.
  if (agentId === 'apex-sales-daniel' || agentId === 'apex-sales-cartesia' || agentId === 'apex-sales-001') {
    return process.env.CARTESIA_SALES_SPOKEN_NAME?.trim() || 'Daniel';
  }
  return agentId
    .replace(/^apex-/, '')
    .replace(/-\d+$/, '')
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ') || 'Don';
}

function dispositionLabel(value: string | null | undefined): string {
  const labels: Record<string, string> = {
    appointment_booked: 'appointment booked',
    qualified: 'qualified opportunity',
    callback_requested: 'callback requested',
    dnc: 'do not contact',
    not_interested: 'not interested',
    voicemail: 'voicemail left',
    no_answer: 'no answer',
    no_decision: 'conversation ended without a final decision',
    failed_to_dial: 'call did not connect',
  };
  return labels[value ?? ''] ?? (value || 'unknown outcome').replace(/_/g, ' ');
}

function recentCallDiscussion(call: typeof callOutcomes.$inferSelect): string {
  const summary = call.summary?.trim();
  if (summary) return summary.slice(0, 900);
  const transcript = call.transcript?.trim();
  if (transcript) return transcript.slice(-900);
  return '';
}

function returningCallerContext(
  call: typeof callOutcomes.$inferSelect,
  firstName: string,
  company: string | null | undefined,
): string {
  const agentName = agentDisplayName(call.createdByAgentId);
  const discussion = recentCallDiscussion(call);
  const lastStep = call.nextAction?.trim() || '';
  const companyPhrase = company ? ` at ${company}` : '';
  const priorResult = dispositionLabel(call.disposition);
  return [
    'RETURNING CALL MODE: this person is calling us inbound after an earlier APEX outreach call.',
    'Do NOT use the outbound cold-call opener, do NOT ask whether you reached them, and do NOT speak as though you placed this call.',
    `Answer warmly as ${agentName}: "Hi ${firstName}, this is ${agentName} with BuildMyBot. Thanks for calling me back."`,
    `You are speaking with ${firstName}${companyPhrase}. The previous call result was: ${priorResult}.`,
    discussion ? `Previous discussion: ${discussion}` : '',
    lastStep ? `Last recorded next step: ${lastStep}` : '',
    call.endedReason ? `Previous call ended because: ${call.endedReason.slice(0, 300)}` : '',
    'Continue naturally from that context. Briefly remind them why we reached out or what the last step was, then listen to why they called back. Do not restart the original pitch from the top unless they ask.',
  ].filter(Boolean).join(' ');
}

function dynamicVariablesForPerson(input: {
  fullName: string;
  callerNumber: string;
  company?: string | null;
  context?: string | null;
  knownCaller: boolean;
  previousCall?: typeof callOutcomes.$inferSelect | null;
}): Record<string, string> {
  const rawName = input.fullName.trim();
  const fullName = !rawName || /^first\s+name$/i.test(rawName) ? 'there' : rawName;
  const firstName = firstNameFrom(fullName);
  const previousCall = input.previousCall ?? null;
  const callbackContext = previousCall ? returningCallerContext(previousCall, firstName, input.company) : '';
  return {
    caller_number: input.callerNumber || 'unknown',
    call_direction: 'inbound',
    is_known_caller: String(input.knownCaller),
    is_returning_caller: String(Boolean(previousCall)),
    first_name: firstName,
    customer_name: firstName,
    full_name: fullName,
    caller_name: fullName,
    caller_company: input.company ?? '',
    returning_agent_name: previousCall ? agentDisplayName(previousCall.createdByAgentId) : 'Don',
    previous_call_disposition: previousCall?.disposition ?? '',
    previous_call_summary: previousCall ? recentCallDiscussion(previousCall) : '',
    previous_call_next_action: previousCall?.nextAction ?? '',
    previous_call_ended_reason: previousCall?.endedReason ?? '',
    previous_call_at: previousCall?.updatedAt?.toISOString() ?? '',
    caller_context: [callbackContext, input.context ?? ''].filter(Boolean).join(' '),
  };
}

/** Telnyx wraps a function-call's arguments per the OpenAI-aligned assistant
 *  API convention; tolerate either the wrapped or the flat shape. */
function extractToolArgs(body: Record<string, unknown>): Record<string, unknown> {
  const wrapped = body.arguments;
  if (wrapped && typeof wrapped === 'object') return wrapped as Record<string, unknown>;
  return body;
}

// ─── Calendar tool payload parsing ──────────────────────────────────────────
//
// Telnyx webhook tools are configured with snake_case parameter names (the
// shapes below); camelCase aliases are accepted too because the assistant
// model occasionally camelCases an argument name it saw elsewhere. Every
// parser returns either a clean value or one plain sentence the assistant
// can say out loud — never a stack trace, never a guessed time.

const DEFAULT_CALENDAR_TIMEZONE = 'America/Chicago';
const MAX_AVAILABILITY_RANGE_DAYS = 14;
const MAX_SLOTS_OFFERED = 3;

function toolString(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** YYYY-MM-DD in `timezone` for `date` (en-CA formats as ISO order). */
function dateKeyInTimezone(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function parseDateKey(value: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Round-trip so 2026-02-31 is rejected instead of rolling into March.
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return { year, month, day };
}

function addDaysToDateKey(key: string, days: number): string {
  const parsed = parseDateKey(key);
  if (!parsed) return key;
  const shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days));
  return shifted.toISOString().slice(0, 10);
}

export type PreferredTimeOfDay = 'morning' | 'afternoon' | 'evening' | 'any';

export interface AvailabilityArgs {
  startDate: string;
  endDate: string;
  timezone: string;
  preferredTimeOfDay: PreferredTimeOfDay;
}

/** Exported for direct guard testing. Defaults: today through six days out
 *  in the caller's timezone, so "what do you have this week?" works with no
 *  dates at all. */
export function parseAvailabilityArgs(
  args: Record<string, unknown>,
  now: Date = new Date(),
): { ok: true; value: AvailabilityArgs } | { ok: false; message: string } {
  const timezone = toolString(args, 'timezone', 'time_zone', 'timeZone') || DEFAULT_CALENDAR_TIMEZONE;
  if (!isValidTimezone(timezone)) {
    return { ok: false, message: 'I need a valid timezone, like America/Chicago, before I can check the calendar.' };
  }
  const startDate = toolString(args, 'start_date', 'startDate') || dateKeyInTimezone(now, timezone);
  const endDate = toolString(args, 'end_date', 'endDate') || addDaysToDateKey(startDate, 6);
  if (!parseDateKey(startDate) || !parseDateKey(endDate)) {
    return { ok: false, message: 'I need the dates as year-month-day, for example 2026-12-18, before I can check the calendar.' };
  }
  if (startDate > endDate) {
    return { ok: false, message: 'That date range ends before it starts. Give me a start date on or before the end date.' };
  }
  if (Date.parse(endDate) - Date.parse(startDate) > MAX_AVAILABILITY_RANGE_DAYS * 86_400_000) {
    return { ok: false, message: `I can check up to ${MAX_AVAILABILITY_RANGE_DAYS} days at a time. Narrow the date range and I will look again.` };
  }
  const preferredRaw = toolString(args, 'preferred_time_of_day', 'preferredTimeOfDay').toLowerCase();
  const preferredTimeOfDay: PreferredTimeOfDay =
    preferredRaw === 'morning' || preferredRaw === 'afternoon' || preferredRaw === 'evening' ? preferredRaw : 'any';
  return { ok: true, value: { startDate, endDate, timezone, preferredTimeOfDay } };
}

/** A slot_time with an offset/Z is taken as-is; a naive wall-clock time
 *  ("2026-12-18T14:00:00", what a voice model naturally produces after
 *  hearing "two o'clock") is read in the caller's timezone, not UTC.
 *  Exported for direct guard testing. */
export function parseSlotTime(raw: string, timezone: string): Date | null {
  const value = raw.trim();
  if (!value) return null;
  const naive = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (naive) {
    const [, y, mo, d, h, mi, s] = naive;
    if (!parseDateKey(`${y}-${mo}-${d}`) || Number(h) > 23 || Number(mi) > 59) return null;
    const utc = zonedTimeToUtc(Number(y), Number(mo), Number(d), Number(h), Number(mi), timezone);
    return new Date(utc.getTime() + Number(s ?? 0) * 1000);
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Spoken-friendly slot label, e.g. "Thursday, December 18 at 2:00 PM".
 *  Exported for direct guard testing. */
export function formatSlotLabel(start: Date, timezone: string): string {
  const day = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, weekday: 'long', month: 'long', day: 'numeric',
  }).format(start);
  const time = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hour: 'numeric', minute: '2-digit',
  }).format(start);
  return `${day} at ${time}`;
}

/** Exported for direct guard testing. */
export function filterSlotsByTimeOfDay<T extends { start: Date }>(
  slots: T[],
  timezone: string,
  preferred: PreferredTimeOfDay,
): T[] {
  if (preferred === 'any') return slots;
  return slots.filter((slot) => {
    const hour = Number(new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hour: 'numeric', hourCycle: 'h23',
    }).format(slot.start)) % 24;
    if (preferred === 'morning') return hour < 12;
    if (preferred === 'afternoon') return hour >= 12 && hour < 17;
    return hour >= 17;
  });
}

export interface BookingArgs {
  callerName: string;
  callerEmail: string;
  callerPhone: string;
  slotStart: Date;
  timezone: string;
  notes: string;
  callId: string;
}

/** Exported for direct guard testing. All validation here is pure — it runs
 *  before any database or calendar access, so a bad payload can never book
 *  or write anything. */
export function parseBookingArgs(
  args: Record<string, unknown>,
  fallbackPhone: string,
  fallbackCallId: string,
  now: Date = new Date(),
): { ok: true; value: BookingArgs } | { ok: false; message: string } {
  const timezone = toolString(args, 'timezone', 'time_zone', 'timeZone') || DEFAULT_CALENDAR_TIMEZONE;
  if (!isValidTimezone(timezone)) {
    return { ok: false, message: 'I need a valid timezone, like America/Chicago, before I can book that.' };
  }
  const callerName = toolString(args, 'caller_name', 'callerName', 'name', 'prospect_name');
  if (!callerName) {
    return { ok: false, message: 'I need the caller\'s name before I can book the appointment.' };
  }
  const callerEmail = toolString(args, 'caller_email', 'callerEmail', 'email', 'prospect_email').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(callerEmail)) {
    return { ok: false, message: 'I need a valid email address for the appointment invite before I can book that.' };
  }
  const callerPhoneRaw = toolString(args, 'caller_phone', 'callerPhone', 'phone_number', 'phoneNumber', 'phone') || fallbackPhone;
  const callerPhone = memoryPhone(callerPhoneRaw);
  if (normalizePhone(callerPhoneRaw).length < 10) {
    return { ok: false, message: 'I need a valid callback phone number before I can book the appointment.' };
  }
  const slotRaw = toolString(args, 'slot_time', 'slotTime', 'start', 'start_time');
  const slotStart = slotRaw ? parseSlotTime(slotRaw, timezone) : null;
  if (!slotStart) {
    return { ok: false, message: 'I need the exact slot time from check-calendar-availability before I can book it.' };
  }
  if (slotStart.getTime() <= now.getTime()) {
    return { ok: false, message: 'That time has already passed. Check availability again and pick a future slot.' };
  }
  return {
    ok: true,
    value: {
      callerName: callerName.slice(0, 160),
      callerEmail,
      callerPhone,
      slotStart,
      timezone,
      notes: toolString(args, 'notes', 'note', 'reason', 'scope_summary').slice(0, 1000),
      callId: toolString(args, 'call_id', 'callId', 'conversation_id') || fallbackCallId,
    },
  };
}

/** The call_outcomes row a booking writes to. Reusing the lifecycle
 *  webhook's telnyx-ai: key means the post-call event updates this same row
 *  (and preserves appointment_booked) instead of creating a second one. */
function bookingOutcomeCallId(callId: string): string {
  const trimmed = callId.trim();
  if (!trimmed) return `telnyx-ai:booking-${crypto.randomUUID()}`;
  return trimmed.startsWith('telnyx-ai:') ? trimmed : `telnyx-ai:${trimmed}`;
}

/** Existing CRM contact for this caller, if any. Read-only on purpose: the
 *  booking service writes its hold/booking timeline rows against this id,
 *  but creating a contact (with the consent records that implies) is not
 *  this tool's job. A lookup miss still books. */
async function findExistingContactId(organizationId: string, email: string, phoneE164: string): Promise<string | null> {
  try {
    const [byEmail] = await db.select({ id: contacts.id }).from(contacts)
      .where(and(eq(contacts.organizationId, organizationId), eq(contacts.email, email))).limit(1);
    if (byEmail) return byEmail.id;
    const [byPhone] = await db.select({ id: contacts.id }).from(contacts)
      .where(and(eq(contacts.organizationId, organizationId), eq(contacts.phoneE164, phoneE164))).limit(1);
    return byPhone?.id ?? null;
  } catch (err) {
    console.warn('[Telnyx Assistant] contact lookup for booking failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Full do-not-contact only. A caller who opted out of texts but phones in
 *  and asks to book is not blocked here; the booking service separately
 *  refuses a suppressed invite email. */
async function isFullySuppressed(organizationId: string, phoneE164: string): Promise<boolean> {
  const rows = await db.select({ id: suppressions.id }).from(suppressions).where(and(
    eq(suppressions.organizationId, organizationId),
    eq(suppressions.phoneE164, phoneE164),
    eq(suppressions.channel, 'all'),
    or(isNull(suppressions.expiresAt), gt(suppressions.expiresAt, new Date())),
    isNull(suppressions.liftedAt),
  )).limit(1);
  return rows.length > 0;
}

async function findKnownCaller(phone: string) {
  if (!phone) return null;
  const norm = normalizePhone(phone);
  if (norm.length < 7) return null;
  const variants = [...new Set([phone, norm, norm.length === 10 ? `+1${norm}` : '', norm.length === 10 ? `1${norm}` : ''].filter(Boolean))];
  const candidates = await db
    .select()
    .from(researchedLeads)
    .where(or(...variants.map((value) => eq(researchedLeads.contactPhone, value))))
    .limit(10);
  return candidates.find((candidate) => normalizePhone(candidate.contactPhone) === norm) ?? null;
}

async function findRecentCallHistory(phone: string, limit = 5) {
  if (!phone) return [];
  const norm = normalizePhone(phone);
  if (norm.length < 7) return [];
  const variants = [...new Set([phone, norm, norm.length === 10 ? `+1${norm}` : '', norm.length === 10 ? `1${norm}` : ''].filter(Boolean))];
  const rows = await db
    .select()
    .from(callOutcomes)
    .where(or(...variants.map((value) => eq(callOutcomes.customerNumber, value))))
    .orderBy(desc(callOutcomes.updatedAt))
    .limit(limit * 3);
  return rows.filter((row) => normalizePhone(row.customerNumber) === norm).slice(0, limit);
}

function memoryPhone(phone: string): string {
  const trimmed = phone.trim();
  if (/^\+[1-9]\d{7,14}$/.test(trimmed)) return trimmed;
  const norm = normalizePhone(trimmed);
  return norm.length === 10 ? `+1${norm}` : trimmed;
}

function dynamicVariableEnvelope(
  dynamicVariables: Record<string, string>,
  callerNumber: string,
  metadata: Record<string, string> = {},
) {
  const e164 = memoryPhone(callerNumber);
  return {
    dynamic_variables: dynamicVariables,
    ...(e164
      ? {
          memory: {
            // Telnyx native conversation memory: automatically bring the last
            // five calls from this same caller into the next inbound callback.
            conversation_query: `metadata->telnyx_end_user_target=eq.${e164}&limit=5&order=last_message_at.desc`,
          },
          conversation: {
            metadata: {
              apex_caller_number: e164,
              apex_call_direction: 'inbound',
              ...metadata,
            },
          },
        }
      : {}),
  };
}

function telnyxEventData(body: Record<string, unknown>): Record<string, any> {
  const data = body.data;
  if (data && typeof data === 'object') return data as Record<string, any>;
  return body as Record<string, any>;
}

function telnyxCallOutcomeId(payload: Record<string, any>): string | null {
  const raw = payload.call_control_id || payload.call_session_id || payload.conversation_id;
  return typeof raw === 'string' && raw.trim() ? `telnyx-ai:${raw.trim()}` : null;
}

function stringifyInsightResult(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function flattenInsightText(results: unknown): string {
  if (!Array.isArray(results)) return '';
  return results
    .map((item) => {
      if (!item || typeof item !== 'object') return stringifyInsightResult(item);
      const result = (item as Record<string, unknown>).result;
      return stringifyInsightResult(result);
    })
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);
}

function extractNamedInsight(results: unknown, keys: RegExp): string | null {
  if (!Array.isArray(results)) return null;
  const walk = (value: unknown, depth = 0): string | null => {
    if (depth > 4 || value == null) return null;
    if (typeof value === 'string') return null;
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = walk(entry, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (typeof value !== 'object') return null;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (keys.test(key) && (typeof child === 'string' || typeof child === 'number' || typeof child === 'boolean')) {
        return String(child).trim().slice(0, 2000);
      }
      const nested = walk(child, depth + 1);
      if (nested) return nested;
    }
    return null;
  };
  return walk(results);
}

export function inferInboundDisposition(insightText: string, prior: string | null | undefined): string {
  if (prior && prior !== 'no_decision') return prior;
  const text = insightText.toLowerCase();
  if (/appointment.{0,30}(booked|scheduled|confirmed)|meeting.{0,30}(booked|scheduled|confirmed)/.test(text)) return 'appointment_booked';
  if (/callback requested|call back (?:later|tomorrow|next)|asked (?:us|me) to call back/.test(text)) return 'callback_requested';
  if (/not interested|declined|no interest|does not want/.test(text)) return 'not_interested';
  if (/qualified|good fit|strong fit|sales qualified/.test(text)) return 'qualified';
  return 'no_decision';
}

function normalizeConversationMessages(payload: unknown): Array<{ role: string; text: string }> {
  const root = payload as Record<string, any> | null;
  const candidates = [
    root?.data,
    root?.messages,
    root?.items,
    root?.data?.messages,
    root?.data?.items,
  ];
  const rows = candidates.find(Array.isArray) as unknown[] | undefined;
  if (!rows) return [];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const item = row as Record<string, any>;
      const role = typeof item.role === 'string' ? item.role : typeof item.sender === 'string' ? item.sender : 'unknown';
      const text = typeof item.content === 'string'
        ? item.content
        : typeof item.text === 'string'
          ? item.text
          : typeof item.message === 'string'
            ? item.message
            : '';
      return text.trim() ? { role, text: text.trim() } : null;
    })
    .filter((row): row is { role: string; text: string } => Boolean(row));
}

async function telnyxApiGet(path: string): Promise<unknown | null> {
  const key = process.env.TELNYX_API_KEY?.trim();
  if (!key) return null;
  try {
    const response = await fetch(`https://api.telnyx.com/v2/${path.replace(/^\//, '')}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      console.warn(`[Telnyx Assistant] GET /${path} returned HTTP ${response.status}`);
      return null;
    }
    return await response.json();
  } catch (err) {
    console.warn('[Telnyx Assistant] Telnyx conversation enrichment failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

async function enrichInboundConversation(input: {
  outcomeCallId: string;
  conversationId?: string | null;
  results?: unknown;
}): Promise<void> {
  try {
    const [existing] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, input.outcomeCallId)).limit(1);
    if (!existing) return;

    let resultPayload = input.results;
    let transcript: string | null = existing.transcript ?? null;

    if (input.conversationId) {
      const [messagesResponse, insightsResponse] = await Promise.all([
        telnyxApiGet(`ai/conversations/${encodeURIComponent(input.conversationId)}/messages`),
        telnyxApiGet(`ai/conversations/${encodeURIComponent(input.conversationId)}/conversations-insights`),
      ]);

      const messages = normalizeConversationMessages(messagesResponse);
      if (messages.length > 0) {
        transcript = messages.map((message) => `${message.role}: ${message.text}`).join('\n').slice(0, 50000);
      }

      if (!resultPayload && insightsResponse) {
        const root = insightsResponse as Record<string, any>;
        resultPayload = root?.data ?? root?.results ?? root;
      }
    }

    const insightText = flattenInsightText(resultPayload);
    const explicitSummary = extractNamedInsight(resultPayload, /summary|conversation_summary|call_summary/i);
    const explicitNextAction = extractNamedInsight(resultPayload, /next.?action|next.?step|follow.?up/i);
    const explicitOutcome = extractNamedInsight(resultPayload, /disposition|outcome|result|status/i);
    const summary = (explicitSummary || insightText || existing.summary || 'Inbound callback completed.').slice(0, 2000);
    const nextAction = (explicitNextAction || existing.nextAction || 'Review the callback and continue from the recorded conversation context.').slice(0, 1000);
    const disposition = inferInboundDisposition([explicitOutcome, insightText, summary].filter(Boolean).join(' '), existing.disposition);

    await db.update(callOutcomes).set({
      disposition,
      transcript,
      summary,
      nextAction,
      updatedAt: new Date(),
    }).where(eq(callOutcomes.callId, input.outcomeCallId));

    await db.insert(logs).values({
      agentId: existing.createdByAgentId ?? 'apex-front-desk',
      taskId: null,
      level: 'acting',
      message: `📝 Inbound call history updated for ${existing.customerName ?? existing.customerNumber}: ${dispositionLabel(disposition)} — ${summary.slice(0, 220)}`,
      timestamp: new Date(),
    });
  } catch (err) {
    console.error('[Telnyx Assistant] inbound post-call enrichment failed:', err instanceof Error ? err.message : String(err));
  }
}


export async function processTelnyxAssistantLifecycleEvent(eventInput: Record<string, any>): Promise<{
  received: true;
  recorded?: boolean;
  ignored?: boolean;
  reason?: string;
  eventType?: string | null;
  callId?: string;
}> {
  try {
    const event = telnyxEventData(eventInput);
    const eventType = typeof event.event_type === 'string' ? event.event_type : '';
    const payload = event.payload && typeof event.payload === 'object'
      ? event.payload as Record<string, any>
      : eventInput;

    if (!['call.conversation.ended', 'call.conversation_insights.generated'].includes(eventType)) {
      return { received: true, ignored: true, eventType: eventType || null };
    }

    const callId = telnyxCallOutcomeId(payload);
    if (!callId) {
      console.warn('[Telnyx Assistant] post-call event missing call/conversation identifier', { eventType });
      return { received: true, ignored: true, reason: 'missing_call_id' };
    }

    if (eventType === 'call.conversation.ended') {
      await markLineFree({
        callId,
        lineNumber: typeof payload.to === 'string' ? payload.to : null,
        reason: typeof payload.reason === 'string' ? payload.reason : 'conversation_ended',
      });
      const callerNumber = typeof payload.from === 'string' ? payload.from : '';
      const [lead, priorCalls] = await Promise.all([
        findKnownCaller(callerNumber),
        findRecentCallHistory(callerNumber, 5),
      ]);
      const previousOutbound = priorCalls.find((row) => !row.callId.startsWith('telnyx-ai:')) ?? priorCalls[0] ?? null;
      const name = lead?.decisionMakerName?.trim() || previousOutbound?.customerName?.trim() || lead?.companyName || null;
      const handlingAgentId = previousOutbound?.createdByAgentId ?? 'apex-front-desk';
      const duration = typeof payload.duration_sec === 'number' ? payload.duration_sec : null;
      const reason = typeof payload.reason === 'string' ? payload.reason : null;

      await db.insert(callOutcomes).values({
        id: crypto.randomUUID(),
        callId,
        leadId: lead?.id ?? previousOutbound?.leadId ?? null,
        customerNumber: callerNumber || previousOutbound?.customerNumber || 'unknown',
        customerName: name,
        disposition: 'no_decision',
        summary: duration != null ? `Inbound callback completed after ${duration} seconds.` : 'Inbound callback completed.',
        nextAction: 'Post-call conversation enrichment pending.',
        endedReason: reason,
        createdByAgentId: handlingAgentId,
        createdAt: new Date(),
        updatedAt: new Date(),
      }).onConflictDoUpdate({
        target: callOutcomes.callId,
        set: {
          leadId: lead?.id ?? previousOutbound?.leadId ?? null,
          customerNumber: callerNumber || previousOutbound?.customerNumber || 'unknown',
          customerName: name,
          endedReason: reason,
          updatedAt: new Date(),
        },
      });

      await db.insert(logs).values({
        agentId: handlingAgentId,
        taskId: null,
        level: 'acting',
        message: `📞 Inbound callback completed from ${(name ?? callerNumber) || 'unknown caller'}${duration != null ? ` (${duration}s)` : ''}. Post-call transcript/insight enrichment queued.`,
        timestamp: new Date(),
      });

      void enrichInboundConversation({
        outcomeCallId: callId,
        conversationId: typeof payload.conversation_id === 'string' ? payload.conversation_id : null,
      });

      return { received: true, recorded: true, callId };
    }

    const results = payload.results;
    const [existing] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, callId)).limit(1);
    if (!existing) {
      await db.insert(callOutcomes).values({
        id: crypto.randomUUID(),
        callId,
        customerNumber: 'unknown',
        disposition: 'no_decision',
        summary: 'Inbound call insights received.',
        nextAction: 'Review generated call insights.',
        createdByAgentId: 'apex-front-desk',
        createdAt: new Date(),
        updatedAt: new Date(),
      }).onConflictDoNothing();
    }
    void enrichInboundConversation({ outcomeCallId: callId, results });
    return { received: true, recorded: true, callId };
  } catch (err) {
    console.error('[Telnyx Assistant] post-call event error:', err instanceof Error ? err.message : String(err));
    return { received: true, recorded: false };
  }
}

export function createTelnyxAssistantRouter(ceo: ApexCEO): Router {
  const router = Router();

  // ── POST /dynamic-variables ─────────────────────────────────────────────
  router.post('/dynamic-variables', async (req, res) => {
    if (!verifyAssistantKey(req.query as Record<string, unknown>)) {
      return res.status(403).json({ error: 'Invalid or missing key' });
    }
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const callerNumber = extractCallerNumber(body);
      const callControlId = extractCallControlId(body);
      const dialedNumber = extractDialedNumber(body);
      if (dialedNumber) {
        // Fire-and-forget: the assistant must not wait on lamp bookkeeping.
        void markLineBusy({
          lineNumber: dialedNumber,
          direction: 'inbound',
          source: 'telnyx-call-start',
          remoteNumber: callerNumber || null,
          callId: callControlId || null,
        });
      }
      const ownerNumber = process.env.TELNYX_OWNER_NUMBER ?? '';
      if (callerNumber && ownerNumber && normalizePhone(callerNumber) === normalizePhone(ownerNumber)) {
        console.log('[Telnyx Assistant] dynamic-variables request', {
          callerNumber,
          callControlId: callControlId || null,
          knownCaller: true,
          ownerSelfTest: true,
        });
        return res.json(dynamicVariableEnvelope(
          dynamicVariablesForPerson({
            fullName: 'Matthew Reardon',
            callerNumber,
            company: 'BuildMyBot / APEX',
            context: 'Owner-requested internal self-pitch test. Use the name Matthew Reardon. Never use Sam.',
            knownCaller: true,
          }),
          callerNumber,
          { apex_known_caller: 'true', apex_returning_agent: 'Don', apex_owner_self_test: 'true' },
        ));
      }

      if (callControlId) {
        const [bridgeSession] = await db
          .select()
          .from(callBridgeSessions)
          .where(or(eq(callBridgeSessions.customerCallControlId, callControlId), eq(callBridgeSessions.aiCallControlId, callControlId)))
          .limit(1);
        if (bridgeSession?.buyerName) {
          console.log('[Telnyx Assistant] dynamic-variables request', {
            callerNumber: callerNumber || '(none found in payload)',
            callControlId,
            knownCaller: true,
            callBridgeSession: bridgeSession.id,
          });
          const resolvedNumber = callerNumber || bridgeSession.customerNumber;
          return res.json(dynamicVariableEnvelope(
            dynamicVariablesForPerson({
              fullName: bridgeSession.buyerName,
              callerNumber: resolvedNumber,
              company: bridgeSession.operatorNumber === bridgeSession.customerNumber ? 'BuildMyBot / APEX' : '',
              context: bridgeSession.operatorNumber === bridgeSession.customerNumber
                ? 'Owner-requested internal self-pitch test. Use the saved buyer name. Never use Sam.'
                : '',
              knownCaller: true,
            }),
            resolvedNumber,
            { apex_known_caller: 'true', apex_bridge_session_id: bridgeSession.id },
          ));
        }
      }

      const [lead, recentCalls] = await Promise.all([
        findKnownCaller(callerNumber),
        findRecentCallHistory(callerNumber, 5),
      ]);
      const previousCall = recentCalls[0] ?? null;

      console.log('[Telnyx Assistant] dynamic-variables request', {
        callerNumber: callerNumber || '(none found in payload)',
        callControlId: callControlId || null,
        knownCaller: Boolean(lead || previousCall),
        returningCaller: Boolean(previousCall),
        previousDisposition: previousCall?.disposition ?? null,
      });

      if (lead || previousCall) {
        const name = lead?.decisionMakerName?.trim() || previousCall?.customerName?.trim() || lead?.companyName || 'there';
        if (previousCall) {
          await db.insert(logs).values({
            agentId: 'apex-front-desk',
            taskId: null,
            level: 'acting',
            message: `↩️ Inbound callback recognized from ${name} (${callerNumber || previousCall.customerNumber}). Previous result: ${dispositionLabel(previousCall.disposition)}. Resuming with ${agentDisplayName(previousCall.createdByAgentId)}.`,
            timestamp: new Date(),
          });
        }
        const resolvedNumber = callerNumber || previousCall?.customerNumber || '';
        const returningAgent = previousCall ? agentDisplayName(previousCall.createdByAgentId) : 'Don';
        return res.json(dynamicVariableEnvelope(
          dynamicVariablesForPerson({
            fullName: name,
            callerNumber: resolvedNumber,
            company: lead?.companyName ?? null,
            context: lead?.outreachAngle ?? null,
            knownCaller: true,
            previousCall,
          }),
          resolvedNumber,
          {
            apex_known_caller: 'true',
            apex_returning_caller: String(Boolean(previousCall)),
            apex_returning_agent: returningAgent,
            apex_lead_id: lead?.id ?? previousCall?.leadId ?? '',
          },
        ));
      }

      return res.json(dynamicVariableEnvelope(
        {
          caller_number: callerNumber || 'unknown',
          call_direction: 'inbound',
          is_known_caller: 'false',
          is_returning_caller: 'false',
          first_name: 'there',
          customer_name: 'there',
          full_name: 'there',
          caller_name: 'there',
          caller_company: '',
          returning_agent_name: 'Don',
          previous_call_disposition: '',
          previous_call_summary: '',
          previous_call_next_action: '',
          previous_call_ended_reason: '',
          previous_call_at: '',
          caller_context: 'This is an inbound call. Greet the caller as an inbound caller and ask how you can help; never use an outbound cold-call opener.',
        },
        callerNumber,
        { apex_known_caller: 'false', apex_returning_caller: 'false', apex_returning_agent: 'Don' },
      ));
    } catch (err) {
      console.error('[Telnyx Assistant] dynamic-variables error:', err instanceof Error ? err.message : String(err));
      // A blank variable set beats failing conversation start entirely.
      return res.json({ dynamic_variables: { caller_number: '', is_known_caller: 'false' } });
    }
  });

  // ── POST/GET /front-desk-voice — TeXML inbound entry for the Apex Front
  // Desk number (+1 832 307 1234). Mirrors donmatthews.live's /voice route:
  // answers with a <Connect><AIAssistant> verb so Telnyx hands the call to
  // the "Apex Front Desk" assistant (dynamic variables are fetched by the
  // assistant itself via its own dynamic_variables_webhook_url). No secret
  // needed: the route discloses only the assistant id, and reaching it
  // requires already calling the newsroom's own number.
  const frontDeskTeXml = () => `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <AIAssistant id="${process.env.TELNYX_FRONT_DESK_ASSISTANT_ID ?? 'assistant-7b4cf04f-c8b9-4940-a07e-24e4d41c67d9'}"></AIAssistant>
  </Connect>
</Response>`;
  router.post('/front-desk-voice', (_req, res) => {
    res.set('Content-Type', 'text/xml');
    return res.send(frontDeskTeXml());
  });
  router.get('/front-desk-voice', (_req, res) => {
    res.set('Content-Type', 'text/xml');
    return res.send(frontDeskTeXml());
  });

  // ── POST /events — inbound conversation lifecycle + insights ───────────
  router.post('/events', async (req, res) => {
    if (!verifyAssistantKey(req.query as Record<string, unknown>)) {
      return res.status(403).json({ error: 'Invalid or missing key' });
    }
    const result = await processTelnyxAssistantLifecycleEvent((req.body ?? {}) as Record<string, any>);
    return res.status(200).json(result);
  });

  // ── POST /tools/take-message ────────────────────────────────────────────
  router.post('/tools/take-message', async (req, res) => {
    if (!verifyAssistantKey(req.query as Record<string, unknown>)) {
      return res.status(403).json({ error: 'Invalid or missing key' });
    }
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const args = extractToolArgs(body);
      const callerNumber = extractCallerNumber(body);

      const callerName = typeof args.callerName === 'string' && args.callerName.trim() ? args.callerName.trim() : 'Unknown caller';
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : '(no reason captured)';
      const callbackNumber = typeof args.callbackNumber === 'string' && args.callbackNumber.trim()
        ? args.callbackNumber.trim()
        : callerNumber || 'not provided';
      const urgent = args.urgency === 'urgent';

      const title = `Front desk message: ${callerName}`;
      const description = [
        `A caller reached the Apex front desk AI assistant and asked for a followup.`,
        `Caller: ${callerName} (callback: ${callbackNumber}).`,
        `What they need: ${reason}`,
        urgent ? 'Caller described this as urgent.' : '',
        `Follow up directly — this did not go through any qualification beyond what the caller stated.`,
      ].filter(Boolean).join(' ');

      const goalId = await ceo.submitGoal(title, description, urgent ? CALLER_NAME_GOAL_PRIORITY_URGENT : CALLER_NAME_GOAL_PRIORITY_NORMAL);

      await db.insert(logs).values({
        agentId: 'apex-front-desk',
        taskId: null,
        level: 'acting',
        message: `📞 Front desk took a message from ${callerName} (${callbackNumber}): ${reason.slice(0, 200)}`,
        timestamp: new Date(),
      });

      return res.json({
        result: {
          success: true,
          goalId,
          message: `Got it — I've logged this and someone will follow up with you at ${callbackNumber}.`,
        },
      });
    } catch (err) {
      console.error('[Telnyx Assistant] take-message error:', err instanceof Error ? err.message : String(err));
      return res.status(500).json({
        result: {
          success: false,
          message: `I wasn't able to log that just now, but I've noted it — please also try emailing if this is urgent.`,
        },
      });
    }
  });

  // ── POST /tools/send-confirmation ───────────────────────────────────────
  // Fixed-template only — see file header for why this doesn't take freeform
  // content from the assistant.
  router.post('/tools/send-confirmation', async (req, res) => {
    if (!verifyAssistantKey(req.query as Record<string, unknown>)) {
      return res.status(403).json({ error: 'Invalid or missing key' });
    }
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const args = extractToolArgs(body);
      const callerNumber = extractCallerNumber(body);

      const contactName = typeof args.contactName === 'string' && args.contactName.trim() ? args.contactName.trim() : 'there';
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'your call to Apex';
      const toEmail = typeof args.toEmail === 'string' && args.toEmail.trim() ? args.toEmail.trim() : '';
      const toPhoneRaw = typeof args.toPhone === 'string' && args.toPhone.trim() ? args.toPhone.trim() : callerNumber;
      const channel = args.channel === 'email' || args.channel === 'sms' || args.channel === 'both' ? args.channel : 'both';

      const sentVia: string[] = [];
      const errors: string[] = [];

      if ((channel === 'email' || channel === 'both') && toEmail) {
        const { getToolRegistry } = await import('@workspace/core');
        const registry = getToolRegistry();
        const html = `<p>Hi ${contactName},</p><p>Thanks for calling Apex. This confirms we received your message about: ${reason}.</p><p>Someone will follow up with you shortly.</p><p>— Apex Front Desk</p>`;
        try {
          const result = await registry.execute(
            'send_email',
            { toEmail, toName: contactName === 'there' ? undefined : contactName, subject: 'Apex — we received your message', html },
            { agentId: 'apex-front-desk', workspaceRoot: getWorkspaceRoot(), requestApproval: async () => true },
          );
          const data = result && typeof result === 'object' && 'data' in result
            ? (result as { data?: { success?: boolean; awaitingSafeguard?: boolean; error?: string } }).data
            : undefined;
          const failed = (result as { success?: boolean }).success === false || data?.success === false || data?.awaitingSafeguard === true;
          if (failed) {
            errors.push(`email: ${data?.awaitingSafeguard ? 'Nothing was sent. Clear this send in Pending sends.' : (data?.error ?? (result as { error?: string }).error ?? 'unknown error')}`);
          } else {
            sentVia.push('email');
          }
        } catch (err) {
          errors.push(`email: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if ((channel === 'sms' || channel === 'both') && toPhoneRaw) {
        const normalized = toPhoneRaw.replace(/[\s()-]/g, '');
        const toPhone = normalized.startsWith('+') ? normalized : `+1${normalized.replace(/\D/g, '')}`;
        const apiKey = process.env.TELNYX_API_KEY;
        const from = process.env.APEX_FRONT_DESK_NUMBER;
        if (!apiKey || !from) {
          errors.push('sms: TELNYX_API_KEY or APEX_FRONT_DESK_NUMBER not configured');
        } else {
          const text = `Apex: thanks for calling — we received your message about "${reason}" and will follow up soon.`;
          try {
            await assertOutboundAllowed({
              channel: 'sms',
              destination: toPhone,
              purpose: 'front_desk_confirmation',
            });
            await assertContactSendable({ channel: 'sms', destination: toPhone });
            const { assertSendAllowed, openOutboundSendJob, SendSafeguardError } = await import('@workspace/core');
            const opened = await openOutboundSendJob({
              caller: 'voice',
              createdBy: 'apex-front-desk',
              recipients: [{
                channel: 'sms',
                destination: toPhone,
                messageText: text,
                payload: { kind: 'telnyx_sms', from, text },
              }],
            });
            await assertSendAllowed(opened.jobId, toPhone, 'sms');
            const smsRes = await fetch('https://api.telnyx.com/v2/messages', {
              method: 'POST',
              headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ from, to: toPhone, text }),
            });
            if (!smsRes.ok) {
              errors.push(`sms: Telnyx returned ${smsRes.status}`);
            } else {
              sentVia.push('sms');
            }
            const smsJson = smsRes.ok ? await smsRes.clone().json().catch(() => null) as { data?: { id?: string } } | null : null;
            await commitSmsMessage({
              id: crypto.randomUUID(),
              direction: 'outbound',
              counterpartyNumber: toPhone,
              fromNumber: from,
              toNumber: toPhone,
              body: text,
              status: smsRes.ok ? 'sent' : 'failed',
              providerId: smsJson?.data?.id ?? null,
              errorMessage: smsRes.ok ? null : `Telnyx returned ${smsRes.status}`,
              createdByAgentId: 'apex-front-desk',
            }, { actorType: 'agent', actorName: 'apex-front-desk' });
          } catch (err) {
            errors.push(`sms: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      await db.insert(logs).values({
        agentId: 'apex-front-desk',
        taskId: null,
        level: errors.length > 0 && sentVia.length === 0 ? 'error' : 'acting',
        message: `📧 Front desk confirmation to ${contactName} — sent via [${sentVia.join(', ') || 'none'}]${errors.length ? `, errors: ${errors.join('; ')}` : ''}`,
        timestamp: new Date(),
      });

      return res.json({
        result: {
          success: sentVia.length > 0,
          sentVia,
          message: sentVia.length > 0
            ? `Confirmation sent via ${sentVia.join(' and ')}.`
            : `I wasn't able to send that confirmation right now.`,
        },
      });
    } catch (err) {
      console.error('[Telnyx Assistant] send-confirmation error:', err instanceof Error ? err.message : String(err));
      return res.status(500).json({ result: { success: false, message: `I wasn't able to send that confirmation right now.` } });
    }
  });

  // ── POST /tools/lookup-caller-history ───────────────────────────────────
  // See file header for why this exists alongside dynamic-variables rather
  // than replacing it.
  router.post('/tools/lookup-caller-history', async (req, res) => {
    if (!verifyAssistantKey(req.query as Record<string, unknown>)) {
      return res.status(403).json({ error: 'Invalid or missing key' });
    }
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const args = extractToolArgs(body);
      const phone = toolString(args, 'phone_number', 'phoneNumber', 'caller_phone', 'callerPhone', 'phone')
        || extractCallerNumber(body);

      const norm = normalizePhone(phone);
      if (norm.length < 7) {
        return res.json({ result: { found: false, message: 'No usable phone number to look up.' } });
      }
      const e164 = norm.length === 10 ? `+1${norm}` : phone;

      const [lead, recentMessages, recentCalls] = await Promise.all([
        findKnownCaller(phone),
        db
          .select({ direction: smsMessages.direction, body: smsMessages.body, createdAt: smsMessages.createdAt })
          .from(smsMessages)
          .where(or(eq(smsMessages.counterpartyNumber, phone), eq(smsMessages.counterpartyNumber, e164)))
          .orderBy(desc(smsMessages.createdAt))
          .limit(5),
        findRecentCallHistory(phone, 5),
      ]);

      // Flat last-contact fields alongside the arrays below: the assistant
      // should not have to dig recentCalls[0] out mid-conversation to answer
      // "when did we last talk, what was said, and what was the next step?"
      const lastCall = recentCalls[0] ?? null;
      const lastMessage = recentMessages[0] ?? null;
      const lastContact = lastCall && (!lastMessage || lastCall.updatedAt >= lastMessage.createdAt)
        ? {
            type: 'call' as const,
            when: lastCall.updatedAt.toISOString(),
            disposition: lastCall.disposition,
            summary: recentCallDiscussion(lastCall) || null,
            nextAction: lastCall.nextAction,
            agentName: agentDisplayName(lastCall.createdByAgentId),
          }
        : lastMessage
          ? {
              type: 'sms' as const,
              when: lastMessage.createdAt.toISOString(),
              disposition: null,
              summary: `${lastMessage.direction === 'inbound' ? 'Caller texted' : 'We texted'}: ${lastMessage.body.slice(0, 300)}`,
              nextAction: lastCall?.nextAction ?? null,
              agentName: null,
            }
          : null;
      const callerName = lead?.decisionMakerName?.trim() || lastCall?.customerName?.trim() || lead?.companyName || null;

      return res.json({
        result: {
          found: Boolean(lead) || recentMessages.length > 0 || recentCalls.length > 0,
          isKnownLead: Boolean(lead),
          isReturningCaller: recentCalls.length > 0,
          callerName,
          callerPhone: e164,
          leadCompany: lead?.companyName ?? null,
          leadContext: lead?.outreachAngle ?? null,
          leadStatus: lead?.status ?? null,
          lastContact,
          lastContactAt: lastContact?.when ?? null,
          lastCallSummary: lastCall ? recentCallDiscussion(lastCall) || null : null,
          lastCallNextAction: lastCall?.nextAction ?? null,
          message: lastContact
            ? `Last contact was a ${lastContact.type} on ${lastContact.when.slice(0, 10)}${lastContact.summary ? `: ${lastContact.summary.slice(0, 300)}` : ''}${lastContact.nextAction ? ` Next step: ${lastContact.nextAction}` : ''}`
            : lead
              ? `Known lead${lead.companyName ? ` at ${lead.companyName}` : ''}, but no prior call or text on record.`
              : 'No prior contact on record for this number.',
          callbackContext: recentCalls[0]
            ? returningCallerContext(
                recentCalls[0],
                firstNameFrom(lead?.decisionMakerName?.trim() || recentCalls[0].customerName?.trim() || lead?.companyName || 'there'),
                lead?.companyName,
              )
            : null,
          recentCalls: recentCalls.map((call) => ({
            disposition: call.disposition,
            summary: recentCallDiscussion(call) || null,
            nextAction: call.nextAction,
            endedReason: call.endedReason,
            agentName: agentDisplayName(call.createdByAgentId),
            when: call.updatedAt.toISOString(),
          })),
          recentMessages: recentMessages.map((m) => ({
            direction: m.direction,
            body: m.body.slice(0, 300),
            when: m.createdAt.toISOString(),
          })),
        },
      });
    } catch (err) {
      console.error('[Telnyx Assistant] lookup-caller-history error:', err instanceof Error ? err.message : String(err));
      return res.json({ result: { found: false, message: 'Lookup failed — proceed without history.' } });
    }
  });

  // ── POST /tools/check-calendar-availability ─────────────────────────────
  // Same booking service and org as the Cartesia sales calendar tools
  // (calendarOrganizationId() defaults to "apex"). Read-only.
  router.post('/tools/check-calendar-availability', async (req, res) => {
    if (!verifyAssistantKey(req.query as Record<string, unknown>)) {
      return res.status(403).json({ error: 'Invalid or missing key' });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = parseAvailabilityArgs(extractToolArgs(body));
    if (!parsed.ok) {
      return res.status(400).json({ result: { success: false, slots: [], message: parsed.message } });
    }
    if (!calendarBookingConfigured()) {
      return res.status(503).json({
        result: { success: false, slots: [], message: 'The live calendar is not connected right now. Offer to take a message instead of promising a time.' },
      });
    }
    try {
      const { startDate, endDate, timezone, preferredTimeOfDay } = parsed.value;
      const startParts = parseDateKey(startDate)!;
      const endParts = parseDateKey(endDate)!;
      const rangeStart = zonedTimeToUtc(startParts.year, startParts.month, startParts.day, 0, 0, timezone);
      const rangeEnd = zonedTimeToUtc(endParts.year, endParts.month, endParts.day + 1, 0, 0, timezone);
      const found = await getCalendarBookingService().findSlots(calendarOrganizationId(), rangeStart, rangeEnd);
      const offered = filterSlotsByTimeOfDay(found, timezone, preferredTimeOfDay).slice(0, MAX_SLOTS_OFFERED);
      const slots = offered.map((slot) => ({
        start: slot.start.toISOString(),
        end: slot.end.toISOString(),
        label: formatSlotLabel(slot.start, timezone),
      }));
      return res.json({
        result: {
          success: true,
          timezone,
          preferredTimeOfDay,
          slots,
          // Flat ISO list for tool configs that only read one field; pass a
          // chosen value back as slot_time to book-appointment unchanged.
          slotTimes: slots.map((slot) => slot.start),
          inviteSent: false,
          message: slots.length > 0
            ? `Available: ${slots.map((slot) => slot.label).join('; ')}. Offer these times and book only the one the caller confirms.`
            : 'No openings in that range. Ask for different dates or offer to take a message.',
        },
      });
    } catch (err) {
      if (err instanceof CalendarNotConnectedError) {
        return res.status(503).json({
          result: { success: false, slots: [], message: 'The live calendar is not connected right now. Offer to take a message instead of promising a time.' },
        });
      }
      console.error('[Telnyx Assistant] check-calendar-availability error:', err instanceof Error ? err.message : String(err));
      return res.status(503).json({
        result: { success: false, slots: [], message: 'I could not check the calendar just now. Do not promise a time; offer to take a message.' },
      });
    }
  });

  // ── POST /tools/book-appointment ────────────────────────────────────────
  // Books through the booking service, which re-checks the slot, creates the
  // Google event with sendUpdates="none", writes the contact timeline when
  // the caller is a known contact, and stages the invite in Pending sends.
  // Nothing is emailed from here.
  router.post('/tools/book-appointment', async (req, res) => {
    if (!verifyAssistantKey(req.query as Record<string, unknown>)) {
      return res.status(403).json({ error: 'Invalid or missing key' });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = parseBookingArgs(extractToolArgs(body), extractCallerNumber(body), extractCallControlId(body));
    if (!parsed.ok) {
      return res.status(400).json({ result: { success: false, booked: false, message: parsed.message } });
    }
    if (!calendarBookingConfigured()) {
      return res.status(503).json({
        result: { success: false, booked: false, message: 'The live calendar is not connected right now, so I cannot book that. Offer to take a message instead.' },
      });
    }
    try {
      const p = parsed.value;
      const organizationId = calendarOrganizationId();
      const outcomeCallId = bookingOutcomeCallId(p.callId);

      // Idempotent per call: a repeated tool call (model retry, caller
      // re-confirming) returns the existing booking instead of double-booking.
      const [existing] = await db.select().from(callOutcomes)
        .where(eq(callOutcomes.callId, outcomeCallId)).limit(1);
      if (existing?.disposition === 'appointment_booked' && existing.appointmentAt) {
        return res.json({
          result: {
            success: true,
            booked: true,
            alreadyBooked: true,
            start: existing.appointmentAt.toISOString(),
            label: formatSlotLabel(existing.appointmentAt, p.timezone),
            timezone: p.timezone,
            inviteSent: false,
            message: `Already booked for ${formatSlotLabel(existing.appointmentAt, p.timezone)}. Do not book a second appointment.`,
          },
        });
      }

      if (await isFullySuppressed(organizationId, p.callerPhone)) {
        return res.status(409).json({
          result: { success: false, booked: false, message: 'This number is on the do-not-contact list, so I cannot book or send an invite. Offer to take a message for a human to review.' },
        });
      }

      const [lead, contactId] = await Promise.all([
        findKnownCaller(p.callerPhone),
        findExistingContactId(organizationId, p.callerEmail, p.callerPhone),
      ]);
      const service = getCalendarBookingService();
      const settings = await service.getSettings(organizationId);
      const slotEnd = new Date(p.slotStart.getTime() + settings.slotMinutes * 60_000);
      const label = formatSlotLabel(p.slotStart, p.timezone);
      const result = await service.book({
        organizationId,
        start: p.slotStart,
        end: slotEnd,
        title: `Appointment with ${p.callerName}`,
        contactId,
        attendeeEmail: p.callerEmail,
        attendeeName: p.callerName,
        notes: [
          `Booked by Barbara (Apex Front Desk) on an inbound call from ${p.callerPhone}.`,
          p.notes,
        ].filter(Boolean).join(' '),
        actor: { kind: 'agent', id: 'apex-front-desk', name: 'Barbara — Apex Front Desk' },
      });

      // Record the outcome on the same row the post-call lifecycle webhook
      // will update. A failure here does not unbook the meeting, so it is
      // reported, not thrown.
      let recorded = true;
      try {
        const summary = `Appointment booked for ${label} (${p.timezone}) with ${p.callerName}. APEX meeting ${result.meeting.id}; invite waits in Pending sends.${p.notes ? ` Notes: ${p.notes}` : ''}`;
        await db.insert(callOutcomes).values({
          id: crypto.randomUUID(),
          callId: outcomeCallId,
          leadId: lead?.id ?? existing?.leadId ?? null,
          customerNumber: p.callerPhone,
          customerName: p.callerName,
          contactEmail: p.callerEmail,
          disposition: 'appointment_booked',
          appointmentAt: result.meeting.start,
          summary,
          nextAction: 'Release the calendar invite from Pending sends and confirm with the caller.',
          createdByAgentId: 'apex-front-desk',
          createdAt: new Date(),
          updatedAt: new Date(),
        }).onConflictDoUpdate({
          target: callOutcomes.callId,
          set: {
            leadId: lead?.id ?? existing?.leadId ?? null,
            customerNumber: p.callerPhone,
            customerName: p.callerName,
            contactEmail: p.callerEmail,
            disposition: 'appointment_booked',
            appointmentAt: result.meeting.start,
            summary,
            nextAction: 'Release the calendar invite from Pending sends and confirm with the caller.',
            updatedAt: new Date(),
          },
        });
        await db.insert(logs).values({
          agentId: 'apex-front-desk',
          taskId: null,
          level: 'acting',
          message: `📅 Front desk booked ${p.callerName} (${p.callerPhone}) for ${label} ${p.timezone}. Invite waiting in Pending sends.`,
          timestamp: new Date(),
        });
      } catch (err) {
        recorded = false;
        console.error('[Telnyx Assistant] book-appointment outcome write failed:', err instanceof Error ? err.message : String(err));
      }

      return res.json({
        result: {
          success: true,
          booked: true,
          alreadyBooked: false,
          recorded,
          meetingId: result.meeting.id,
          start: result.meeting.start.toISOString(),
          end: result.meeting.end.toISOString(),
          label,
          timezone: p.timezone,
          inviteSent: false,
          inviteStatus: result.invite === null
            ? 'no_external_attendee'
            : result.invite.sendJobId ? 'waiting_in_pending_sends' : `not_queued:${result.invite.blockedReason ?? 'unknown'}`,
          message: `Booked for ${label}. Tell the caller the time is held and a calendar invite will follow by email.`,
        },
      });
    } catch (err) {
      if (err instanceof DoNotContactError) {
        return res.status(409).json({
          result: { success: false, booked: false, message: 'That contact has opted out, so I cannot book or send an invite. Offer to take a message for a human to review.' },
        });
      }
      if (err instanceof SlotUnavailableError) {
        return res.status(409).json({
          result: { success: false, booked: false, message: 'That time is no longer available. Do not say it is booked; check availability again and offer another slot.' },
        });
      }
      if (err instanceof CalendarNotConnectedError) {
        return res.status(503).json({
          result: { success: false, booked: false, message: 'The live calendar is not connected right now, so I cannot book that. Offer to take a message instead.' },
        });
      }
      console.error('[Telnyx Assistant] book-appointment error:', err instanceof Error ? err.message : String(err));
      return res.status(503).json({
        result: { success: false, booked: false, message: 'Booking failed just now. Do not say the appointment is booked; offer to take a message.' },
      });
    }
  });

  // ── POST /sms-inbound ────────────────────────────────────────────────────
  // Messaging-profile webhook_url for the front-desk number. A text to this
  // number gets the same "someone will see this" treatment as a missed call.
  router.post('/sms-inbound', async (req, res) => {
    const rawBody = (req as { rawBody?: Buffer }).rawBody?.toString('utf8') ?? JSON.stringify(req.body ?? {});
    const signatureHeader = req.header('telnyx-signature-ed25519');
    const timestampHeader = req.header('telnyx-timestamp');
    const signatureOk = verifyTelnyxWebhookSignature({
      publicKeyBase64: process.env.TELNYX_PUBLIC_KEY ?? '',
      signatureBase64: signatureHeader,
      timestamp: timestampHeader,
      rawBody,
    });
    const authorized = inboundSmsAuthorized({
      signatureOk,
      signaturePresent: Boolean(signatureHeader || timestampHeader),
      queryKeyOk: verifyAssistantKey(req.query as Record<string, unknown>),
    });
    if (!authorized) {
      return res.status(403).json({ error: 'Invalid Telnyx signature' });
    }
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const payload = (body.data as Record<string, unknown> | undefined)?.payload as Record<string, unknown> | undefined;
      const fromField = payload?.from;
      const fromPhone = fromField && typeof fromField === 'object'
        ? (fromField as Record<string, unknown>).phone_number
        : fromField;
      const from = typeof fromPhone === 'string' && fromPhone
        ? fromPhone
        : (extractCallerNumber(body) || 'unknown');
      const text = typeof payload?.text === 'string' ? payload.text : '(no text)';
      const toField = payload?.to;
      const toEntry = Array.isArray(toField) ? (toField[0] as Record<string, unknown> | undefined) : undefined;
      const to = typeof toEntry?.phone_number === 'string'
        ? toEntry.phone_number
        : (process.env.APEX_FRONT_DESK_NUMBER ?? 'unknown');

      const goalId = await ceo.submitGoal(
        `Front desk SMS: ${from}`,
        `An inbound text arrived at the Apex front desk number from ${from}: "${text}". Follow up directly.`,
        CALLER_NAME_GOAL_PRIORITY_NORMAL,
      );

      // Persisted separately from the goal/log line above so the Sales
      // Operations SMS thread view has real conversation history to render,
      // not just a one-line summary buried in the agent log stream.
      const providerId = typeof payload?.id === 'string' ? payload.id : null;
      await commitSmsMessage({
        id: crypto.randomUUID(),
        direction: 'inbound',
        counterpartyNumber: from,
        fromNumber: from,
        toNumber: to,
        body: text,
        status: 'received',
        providerId,
        createdByAgentId: 'apex-front-desk',
      }, { actorType: 'system', actorName: 'telnyx' });
      const optOut = isOptOutMessage(text);
      if (optOut.matched && from !== 'unknown') {
        await applyDoNotContact(db, {
          destination: from,
          reason: optOut.phrase ?? 'STOP',
          setBy: 'telnyx-sms',
          channel: 'sms',
          providerMessageId: providerId ? `sms-optout:${providerId}` : undefined,
        });
      }

      await db.insert(logs).values({
        agentId: 'apex-front-desk',
        taskId: null,
        level: 'acting',
        message: `💬 Front desk received SMS from ${from}: ${text.slice(0, 200)}`,
        timestamp: new Date(),
      });

      return res.status(200).json({ received: true, goalId });
    } catch (err) {
      console.error('[Telnyx Assistant] sms-inbound error:', err instanceof Error ? err.message : String(err));
      return res.status(200).json({ received: true });
    }
  });

  return router;
}
