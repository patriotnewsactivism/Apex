// Server-side send safeguard. Every outbound email, call, SMS, and calendar
// invite must pass assertSendAllowed before the provider is contacted.
// Fail closed: a missing job, a lock, a kill switch, or any lookup error blocks
// the send. The four-digit code is never logged, stored in events, or returned.

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import {
  CALL_LEG_PAYLOAD_KEY,
  decideAiCallConsent,
  isOwnerPhone,
  needsAiCallConsent,
  type AiCallConsentRecord,
  type CallLeg,
} from './ai-call-consent.js';
import {
  NEWSROOM_CALL_COUNT_DAYS,
  NEWSROOM_CALL_KIND,
  decideNewsroomCall,
  isNewsroomCallType,
  type NewsroomCallOk,
  type NewsroomCallType,
} from './newsroom-calls.js';

const scryptAsync = promisify(scrypt);

export const SEND_CODE_THRESHOLD = 5;
export const SEND_CODE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SEND_CODE_MAX_FAILURES = 3;

export type SendChannel = 'email' | 'phone' | 'sms' | 'calendar';

export type SendCaller =
  | 'operator-dashboard'
  | 'agent'
  | 'tool'
  | 'api-token'
  | 'voice'
  | 'chat'
  | 'background-job';

export type SendJobStatus =
  | 'waiting_confirm'
  | 'waiting_second_confirm'
  | 'waiting_code'
  | 'waiting_release'
  | 'sending'
  | 'stopped'
  | 'completed'
  | 'voided';

export type RecipientStatus =
  | 'queued'
  | 'released'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'cancelled'
  | 'blocked'
  | 'voided';

export type SafeguardEventType =
  | 'job_created'
  | 'operator_direct'
  | 'operator_alert'
  | 'confirm_1'
  | 'confirm_2'
  | 'code_ok'
  | 'code_failed'
  | 'code_rejected_source'
  | 'code_set'
  | 'locked'
  | 'unlocked'
  | 'stop'
  | 'voided'
  | 'send_attempt';

export type SendStatusLabel =
  | 'waiting for confirm'
  | 'waiting for code'
  | 'code entered, sending'
  | 'stopped'
  | 'locked';

export interface SendJobRecord {
  id: string;
  campaignKey: string | null;
  storyKey: string | null;
  fullAuto: boolean;
  status: SendJobStatus;
  confirm1At: string | null;
  confirm2At: string | null;
  codeVerifiedAt: string | null;
  contentHash: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface SendRecipientRecord {
  id: string;
  jobId: string;
  channel: SendChannel;
  destination: string;
  messageText: string;
  payload: Record<string, unknown>;
  status: RecipientStatus;
  released: boolean;
  externalId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Set on the record assertSendAllowed returns (never stored) when an
   *  operator rehearsal send went out past the kill switch and/or a
   *  suppression. */
  rehearsalBypass?: RehearsalBypassKind[];
}

// ─── Operator rehearsal bypass ────────────────────────────────────────────────
//
// The operator practising on themself ("Sell to me", rehearse a lead) must not
// be stopped by the outbound kill switch or by a stale "do not call" on their
// own number. Every other send keeps every check. A send qualifies only when
// ALL of these hold:
//   1. its job was created by the operator dashboard as an operatorDirect +
//      operatorRehearsal job (createJob writes the payload marker; a caller-
//      supplied marker is stripped), with exactly one recipient;
//   2. the send runs in an operator-dashboard caller context;
//   3. the destination is exactly the saved rehearsal phone (normalized E.164)
//      or rehearsal email (lowercased) from the outbound policy;
//   4. that destination is also in APEX_OPERATOR_REHEARSAL_DESTINATIONS
//      (comma-separated; unset or empty disables the bypass entirely), so
//      changing the saved destination alone cannot redirect it;
//   5. fewer than APEX_OPERATOR_REHEARSAL_DAILY_CAP (default 20) bypassed
//      rehearsal sends in the last 24 hours.
// The send-code lockout is never bypassed. Every bypass writes an
// outbound_audit row with the destination masked.

/** Recipient payload key marking an operator rehearsal send. */
export const OPERATOR_REHEARSAL_PAYLOAD_KEY = 'operatorRehearsal';
export const OPERATOR_REHEARSAL_DESTINATIONS_ENV = 'APEX_OPERATOR_REHEARSAL_DESTINATIONS';
export const OPERATOR_REHEARSAL_DAILY_CAP_ENV = 'APEX_OPERATOR_REHEARSAL_DAILY_CAP';
export const OPERATOR_REHEARSAL_DEFAULT_DAILY_CAP = 20;
export const REHEARSAL_BYPASS_WINDOW_MS = 24 * 60 * 60 * 1000;

export type RehearsalBypassKind = 'kill switch' | 'suppression';

export interface RehearsalDestinations {
  phone: string | null;
  email: string | null;
}

export interface RehearsalBypassAuditEntry {
  jobId: string;
  channel: SendChannel;
  /** Already masked: "***-***-1234" or "***@example.com". */
  maskedDestination: string;
  bypassed: RehearsalBypassKind[];
  detail: string;
}

/** Normalized allowlist from APEX_OPERATOR_REHEARSAL_DESTINATIONS. */
export function operatorRehearsalAllowlist(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>();
  for (const raw of String(env[OPERATOR_REHEARSAL_DESTINATIONS_ENV] ?? '').split(',')) {
    const value = raw.trim();
    if (!value) continue;
    if (value.includes('@')) out.add(normalizeDestination('email', value));
    else {
      const phone = normalizeDestination('phone', value);
      if (/^\+\d{8,15}$/.test(phone)) out.add(phone);
    }
  }
  return out;
}

export function operatorRehearsalDailyCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(String(env[OPERATOR_REHEARSAL_DAILY_CAP_ENV] ?? ''), 10);
  if (!Number.isFinite(raw) || raw < 0) return OPERATOR_REHEARSAL_DEFAULT_DAILY_CAP;
  return Math.min(raw, 200);
}

/** True when the destination may use the operator rehearsal bypass.
 *
 *  The bypass is only ever reachable from the operator dashboard, only for the
 *  destination saved in the outbound policy (changing it needs an operator
 *  session), and only with an audit row plus the daily cap. The env allowlist
 *  narrows that further; it is not a precondition. While it was required, an
 *  unset APEX_OPERATOR_REHEARSAL_DESTINATIONS made the whole bypass inert, so a
 *  single stale do-not-contact on the operator's own saved rehearsal line
 *  blocked every practice call while the practice email still went out. */
export function operatorRehearsalDestinationAllowlisted(channel: SendChannel, destination: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (channel !== 'phone' && channel !== 'email') return false;
  const allowed = operatorRehearsalAllowlist(env);
  if (allowed.size === 0) return true;
  return allowed.has(normalizeDestination(channel, destination));
}

export function maskRehearsalDestination(channel: SendChannel, destination: string): string {
  if (channel === 'email' || channel === 'calendar') {
    const at = destination.lastIndexOf('@');
    return at > 0 ? `***${destination.slice(at)}` : '***';
  }
  const digits = destination.replace(/\D/g, '');
  return digits.length >= 4 ? `***-***-${digits.slice(-4)}` : '***';
}

export function rehearsalBypassDetail(bypassed: RehearsalBypassKind[]): string {
  return `rehearsal destination: ${bypassed.join(' + ')} bypassed`;
}

// ─── Operator alerts ──────────────────────────────────────────────────────────
//
// Apex telling the operator about something on their own desk (today: a new
// pilot application) by text and email. These run from a background caller
// with no operator present, so they cannot wait for two confirmations. They
// skip only the confirmations and the volume code. The kill switch, the
// send-code lockout and do-not-contact all still apply. A job qualifies only
// when ALL of these hold:
//   1. it is created with operatorAlert set to a known alert kind, by caller
//      `background-job`, with exactly one recipient on sms or email;
//   2. the destination is in APEX_OPERATOR_ALERT_DESTINATIONS (comma-separated
//      E.164 numbers and email addresses; unset or empty turns alerts off), so
//      only the operator's own number and address can ever receive one;
//   3. the message text is exactly the fixed wording for that kind and
//      channel below. No caller text, and nothing an applicant typed, can ride
//      along;
//   4. fewer than APEX_OPERATOR_ALERT_DAILY_CAP (default 10) alert jobs were
//      created in the last 24 hours.
// The marker is written by createJob only, and assertSendAllowed checks the
// allowlist again at the moment of send.

export const OPERATOR_ALERT_PAYLOAD_KEY = 'operatorAlert';
export const OPERATOR_ALERT_DESTINATIONS_ENV = 'APEX_OPERATOR_ALERT_DESTINATIONS';
export const OPERATOR_ALERT_DAILY_CAP_ENV = 'APEX_OPERATOR_ALERT_DAILY_CAP';
export const OPERATOR_ALERT_DEFAULT_DAILY_CAP = 10;
export const OPERATOR_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const OPERATOR_ALERT_CREATED_BY = 'operator-alert';

export const OPERATOR_ALERT_MESSAGES = {
  pilot_application: {
    sms: 'Apex: a new pilot application came in. Open Pilot applications on your desk to review it.',
    emailSubject: 'Apex: new pilot application',
    email: 'A new pilot application came in on apexwork.org.\n\nOpen Pilot applications on your Apex desk to review it. This alert carries no applicant details.',
  },
} as const;

export type OperatorAlertKind = keyof typeof OPERATOR_ALERT_MESSAGES;

export function isOperatorAlertKind(value: unknown): value is OperatorAlertKind {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(OPERATOR_ALERT_MESSAGES, value);
}

/** The only text an operator alert may carry on this channel. */
export function operatorAlertText(kind: OperatorAlertKind, channel: SendChannel): string | null {
  const messages = OPERATOR_ALERT_MESSAGES[kind];
  if (channel === 'sms') return messages.sms;
  if (channel === 'email') return messages.email;
  return null;
}

/** Normalized allowlist from APEX_OPERATOR_ALERT_DESTINATIONS. Empty means off. */
export function operatorAlertAllowlist(env: NodeJS.ProcessEnv = process.env): { phones: Set<string>; emails: Set<string> } {
  const phones = new Set<string>();
  const emails = new Set<string>();
  for (const raw of String(env[OPERATOR_ALERT_DESTINATIONS_ENV] ?? '').split(',')) {
    const value = raw.trim();
    if (!value) continue;
    if (value.includes('@')) {
      const email = normalizeDestination('email', value);
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) emails.add(email);
    } else {
      const phone = normalizeDestination('sms', value);
      if (/^\+\d{8,15}$/.test(phone)) phones.add(phone);
    }
  }
  return { phones, emails };
}

export function operatorAlertDestinationAllowed(channel: SendChannel, destination: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const allowed = operatorAlertAllowlist(env);
  if (channel === 'sms') return allowed.phones.has(normalizeDestination('sms', destination));
  if (channel === 'email') return allowed.emails.has(normalizeDestination('email', destination));
  return false;
}

export function operatorAlertDailyCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(String(env[OPERATOR_ALERT_DAILY_CAP_ENV] ?? ''), 10);
  if (!Number.isFinite(raw) || raw < 0) return OPERATOR_ALERT_DEFAULT_DAILY_CAP;
  return Math.min(raw, 50);
}

// ─── Newsroom calls ───────────────────────────────────────────────────────────
//
// Marcus Cole or Hank Vance phoning people the operator picked in the Newsroom.
// These do not use the signed sales form. Each person needs their own recorded
// OK instead (newsroom-calls.ts), checked again at the moment of dialing. A job
// takes this path only when ALL of these hold:
//   1. the operator dashboard created it with newsroomCall set;
//   2. every recipient is a phone number with the newsroom_call kind and the id
//      of the OK recorded for that person.
// The marker is written by createJob only. The kill switch, the lockout, stop,
// do-not-contact, confirmations and the volume code apply as to any other send.

/** Recipient payload key naming the call type and the person's OK. */
export const NEWSROOM_CALL_PAYLOAD_KEY = 'newsroomCall';

export interface OperatorCodeRecord {
  codeHash: string | null;
  salt: string | null;
  failedAttempts: number;
  locked: boolean;
  lockedAt: string | null;
}

export interface SafeguardEventRecord {
  id: string;
  jobId: string | null;
  eventType: SafeguardEventType;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface SendSafeguardStore {
  now(): Date;
  listJobs(): Promise<SendJobRecord[]>;
  getJob(id: string): Promise<SendJobRecord | null>;
  saveJob(job: SendJobRecord): Promise<void>;
  listRecipients(jobId?: string): Promise<SendRecipientRecord[]>;
  getRecipient(id: string): Promise<SendRecipientRecord | null>;
  saveRecipient(row: SendRecipientRecord): Promise<void>;
  appendEvent(event: SafeguardEventRecord): Promise<void>;
  listEvents(jobId?: string | null): Promise<SafeguardEventRecord[]>;
  getCode(): Promise<OperatorCodeRecord>;
  saveCode(row: OperatorCodeRecord): Promise<void>;
  isKillSwitchOn(): Promise<boolean>;
  isSuppressed(channel: SendChannel, destination: string): Promise<boolean>;
  /** Saved rehearsal phone/email from the outbound policy, read at send time.
   *  A store without it never grants the rehearsal bypass. */
  rehearsalDestinations?(): Promise<RehearsalDestinations>;
  /** Bypassed rehearsal sends since `since` (for the daily cap). */
  countRehearsalBypassesSince?(since: Date): Promise<number>;
  /** Writes the outbound_audit row for a bypass. Must throw on failure: a
   *  bypass that cannot be audited does not happen. */
  recordRehearsalBypass?(entry: RehearsalBypassAuditEntry): Promise<void>;
  /** Newest signed agreement to AI calls for this number, or null. A store
   *  without it never clears an AI sales call. */
  aiCallConsent?(destination: string): Promise<AiCallConsentRecord | null>;
  /** One recorded newsroom OK. A store without it never clears a newsroom call. */
  newsroomCallOk?(okId: string): Promise<NewsroomCallOk | null>;
  /** Newsroom calls already placed to this number since `since`. */
  countNewsroomCallsSince?(destination: string, since: Date): Promise<number>;
}

export interface SendStatusEvent {
  type: 'send-safeguard:status';
  jobId: string | null;
  status: string;
  label: SendStatusLabel;
  timestamp: string;
}

export class SendSafeguardError extends Error {
  readonly reason: string;
  readonly jobId: string | null;
  readonly channel: SendChannel | null;

  constructor(message: string, reason: string, jobId: string | null = null, channel: SendChannel | null = null) {
    super(message);
    this.name = 'SendSafeguardError';
    this.reason = reason;
    this.jobId = jobId;
    this.channel = channel;
  }
}

// One caller context for the whole process. The API loads this module through
// the @workspace/core entrypoint and again through the relative dynamic import
// in getSendSafeguard(), which under the tsx loader produces a second module
// instance. A module-local AsyncLocalStorage then hid the operator's caller
// context from the engine that actually checked the send: rehearsalQualifies()
// always saw "not_operator", so the operator rehearsal bypass never engaged and
// a stale do-not-contact on the operator's own saved rehearsal line blocked
// every practice call while the practice email still went out. A process-wide
// store keeps every copy of this module in agreement.
const CALLER_STORE_KEY = Symbol.for('apex.send-safeguard.caller-store');
const callerStoreSlot = globalThis as unknown as Record<symbol, AsyncLocalStorage<SendCaller> | undefined>;
const callerStore: AsyncLocalStorage<SendCaller> = callerStoreSlot[CALLER_STORE_KEY] ?? new AsyncLocalStorage<SendCaller>();
callerStoreSlot[CALLER_STORE_KEY] = callerStore;

export function runWithSendCaller<T>(caller: SendCaller, fn: () => T): T {
  return callerStore.run(caller, fn);
}

export function currentSendCaller(): SendCaller | null {
  return callerStore.getStore() ?? null;
}

const NON_OPERATOR_CALLERS = new Set<SendCaller>([
  'agent',
  'tool',
  'api-token',
  'voice',
  'chat',
  'background-job',
]);

export function classifySendCaller(input: {
  declared?: string | null;
  operatorSessionValid: boolean;
}): SendCaller {
  const declared = (input.declared ?? '').trim();
  if (NON_OPERATOR_CALLERS.has(declared as SendCaller)) return declared as SendCaller;
  const runtime = currentSendCaller();
  if (runtime && runtime !== 'operator-dashboard') return runtime;
  if (input.operatorSessionValid && (declared === '' || declared === 'operator-dashboard')) {
    return 'operator-dashboard';
  }
  return 'api-token';
}

export function normalizeDestination(channel: SendChannel, raw: string): string {
  const value = raw.trim();
  if (channel === 'email' || channel === 'calendar') return value.toLowerCase();
  const digits = value.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (value.startsWith('+') && digits.length > 0) return `+${digits}`;
  return digits ? `+${digits}` : value.toLowerCase();
}

export function hashSendContent(
  recipients: Array<{ channel: SendChannel; destination: string; messageText: string }>,
): string {
  const canonical = recipients.map((recipient) => ({
    channel: recipient.channel,
    destination: normalizeDestination(recipient.channel, recipient.destination),
    message: recipient.messageText,
  }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export async function hashOperatorSendCode(code: string, salt = randomBytes(16).toString('hex')): Promise<{ hash: string; salt: string }> {
  const derived = (await scryptAsync(code, salt, 32)) as Buffer;
  return { hash: derived.toString('hex'), salt };
}

export async function operatorSendCodeMatches(code: string, hash: string, salt: string): Promise<boolean> {
  const derived = (await scryptAsync(code, salt, 32)) as Buffer;
  const expected = Buffer.from(hash, 'hex');
  if (expected.length === 0 || expected.length !== derived.length) return false;
  return timingSafeEqual(expected, derived);
}

let statusHook: ((event: SendStatusEvent) => void) | null = null;

export function setSendSafeguardStatusHook(hook: ((event: SendStatusEvent) => void) | null): void {
  statusHook = hook;
}

function emitStatus(jobId: string | null, status: string, label: SendStatusLabel): void {
  const event: SendStatusEvent = {
    type: 'send-safeguard:status',
    jobId,
    status,
    label,
    timestamp: new Date().toISOString(),
  };
  if (statusHook) {
    statusHook(event);
    return;
  }
  void import('./base-agent.js')
    .then((mod) => {
      mod.emitApexEvent(event);
      if (label === 'locked') {
        mod.emitApexEvent({
          type: 'health:alert',
          alertId: `send-safeguard-lock-${event.timestamp}`,
          severity: 'critical',
          message: 'Outbound sending is locked after repeated safeguard code failures.',
          component: 'send-safeguard',
        });
      }
    })
    .catch((error: unknown) => {
      console.error(
        '[send-safeguard] status event failed',
        error instanceof Error ? error.message : 'unavailable',
      );
    });
}

function labelForStatus(status: SendJobStatus): SendStatusLabel | null {
  if (status === 'waiting_confirm' || status === 'waiting_second_confirm' || status === 'waiting_release') {
    return 'waiting for confirm';
  }
  if (status === 'waiting_code') return 'waiting for code';
  if (status === 'sending') return 'code entered, sending';
  if (status === 'stopped') return 'stopped';
  return null;
}

function emptyCode(): OperatorCodeRecord {
  return { codeHash: null, salt: null, failedAttempts: 0, locked: false, lockedAt: null };
}

const COUNTED_STATUSES = new Set<RecipientStatus>([
  'queued',
  'released',
  'sending',
  'sent',
  'failed',
  'cancelled',
  'blocked',
]);

export class MemorySendSafeguardStore implements SendSafeguardStore {
  jobs = new Map<string, SendJobRecord>();
  recipients = new Map<string, SendRecipientRecord>();
  events: SafeguardEventRecord[] = [];
  code: OperatorCodeRecord = emptyCode();
  killSwitch = false;
  suppressed = new Set<string>();
  rehearsal: RehearsalDestinations = { phone: null, email: null };
  rehearsalAudit: Array<RehearsalBypassAuditEntry & { at: string }> = [];
  aiCallConsents = new Map<string, AiCallConsentRecord>();
  newsroomOks = new Map<string, NewsroomCallOk>();
  newsroomDials: Array<{ destination: string; at: Date }> = [];
  clock = new Date();

  async newsroomCallOk(okId: string): Promise<NewsroomCallOk | null> {
    return this.newsroomOks.get(okId) ?? null;
  }

  async countNewsroomCallsSince(destination: string, since: Date): Promise<number> {
    const phone = normalizeDestination('phone', destination);
    return this.newsroomDials.filter((dial) => dial.destination === phone && dial.at >= since).length;
  }

  async aiCallConsent(destination: string): Promise<AiCallConsentRecord | null> {
    return this.aiCallConsents.get(normalizeDestination('phone', destination)) ?? null;
  }

  async rehearsalDestinations(): Promise<RehearsalDestinations> {
    return { ...this.rehearsal };
  }

  async countRehearsalBypassesSince(since: Date): Promise<number> {
    return this.rehearsalAudit.filter((row) => Date.parse(row.at) >= since.getTime()).length;
  }

  async recordRehearsalBypass(entry: RehearsalBypassAuditEntry): Promise<void> {
    this.rehearsalAudit.push({ ...entry, at: this.now().toISOString() });
  }

  now(): Date {
    return new Date(this.clock.getTime());
  }

  async listJobs(): Promise<SendJobRecord[]> {
    return [...this.jobs.values()];
  }

  async getJob(id: string): Promise<SendJobRecord | null> {
    return this.jobs.get(id) ?? null;
  }

  async saveJob(job: SendJobRecord): Promise<void> {
    this.jobs.set(job.id, { ...job });
  }

  async listRecipients(jobId?: string): Promise<SendRecipientRecord[]> {
    const rows = [...this.recipients.values()];
    return jobId ? rows.filter((row) => row.jobId === jobId) : rows;
  }

  async getRecipient(id: string): Promise<SendRecipientRecord | null> {
    return this.recipients.get(id) ?? null;
  }

  async saveRecipient(row: SendRecipientRecord): Promise<void> {
    this.recipients.set(row.id, { ...row, payload: { ...row.payload } });
  }

  async appendEvent(event: SafeguardEventRecord): Promise<void> {
    this.events.push({ ...event, detail: { ...event.detail } });
  }

  async listEvents(jobId?: string | null): Promise<SafeguardEventRecord[]> {
    if (jobId === undefined) return [...this.events];
    return this.events.filter((event) => event.jobId === jobId);
  }

  async getCode(): Promise<OperatorCodeRecord> {
    return { ...this.code };
  }

  async saveCode(row: OperatorCodeRecord): Promise<void> {
    this.code = { ...row };
  }

  async isKillSwitchOn(): Promise<boolean> {
    return this.killSwitch;
  }

  async isSuppressed(channel: SendChannel, destination: string): Promise<boolean> {
    const normalized = normalizeDestination(channel, destination);
    return this.suppressed.has(`${channel}:${normalized}`) || this.suppressed.has(`all:${normalized}`);
  }
}

export interface CreateSendJobInput {
  caller: SendCaller;
  campaignKey?: string | null;
  storyKey?: string | null;
  fullAuto?: boolean;
  /**
   * Operator-started rehearsal or test send. Honored only for caller
   * `operator-dashboard`. It records both confirmations and waives the
   * volume code for this job alone. The kill switch, lockout, and
   * do-not-contact checks still run. Any other caller is rejected.
   */
  operatorDirect?: boolean;
  /**
   * Operator rehearsal send ("Sell to me" / rehearse a lead) to the saved
   * rehearsal phone or email. Honored only with operatorDirect from caller
   * `operator-dashboard` and a single recipient. See "Operator rehearsal
   * bypass" above for every condition the send itself must still meet.
   */
  operatorRehearsal?: boolean;
  /**
   * Alert to the operator's own allowlisted number or address. Honored only
   * for caller `background-job` with one recipient and the fixed wording;
   * any mismatch is refused. See "Operator alerts" above.
   */
  operatorAlert?: OperatorAlertKind;
  /**
   * What kind of phone leg this is, when it is not an AI sales call. Leave it
   * out for anything an AI will speak on: those need a signed agreement on
   * file for the number (see ai-call-consent.ts). `operator_led` means the
   * operator is on the line for a call they placed themselves; `internal`
   * means a leg to Apex's own line or the operator's own phone.
   */
  callLeg?: CallLeg;
  /**
   * Newsroom calls by Marcus or Hank. Honored only for caller
   * `operator-dashboard`, and only when every recipient carries the id of its
   * own recorded OK. Any mismatch is refused. See "Newsroom calls" above.
   */
  newsroomCall?: { callType: NewsroomCallType };
  createdBy: string;
  recipients: Array<{
    channel: SendChannel;
    destination: string;
    messageText: string;
    payload?: Record<string, unknown>;
    /** newsroom_call_oks.id. Only read together with newsroomCall. */
    newsroomOkId?: string;
  }>;
}

function scrubDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (key === 'code' || key === 'hash' || key === 'codeHash' || key === 'salt' || key === 'password') continue;
    clean[key] = value;
  }
  return clean;
}

export class SendSafeguard {
  constructor(private readonly store: SendSafeguardStore) {}

  private iso(date = this.store.now()): string {
    return date.toISOString();
  }

  private requireOperator(caller: SendCaller): void {
    if (caller !== 'operator-dashboard') {
      throw new SendSafeguardError(
        'This safeguard action is only available from an authenticated operator dashboard session.',
        'operator_session_required',
      );
    }
  }

  private async audit(
    jobId: string | null,
    eventType: SafeguardEventType,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.store.appendEvent({
      id: randomUUID(),
      jobId,
      eventType,
      detail: scrubDetail(detail),
      createdAt: this.iso(),
    });
  }

  private async readCode(): Promise<OperatorCodeRecord> {
    try {
      return await this.store.getCode();
    } catch (error) {
      throw new SendSafeguardError(
        'Safeguard code state is unavailable.',
        'safeguard_error',
        null,
        null,
      );
    }
  }

  private async killSwitchOn(): Promise<boolean> {
    try {
      return await this.store.isKillSwitchOn();
    } catch {
      throw new SendSafeguardError('Kill switch state is unavailable. Sending is blocked.', 'kill_switch');
    }
  }

  async isLocked(): Promise<boolean> {
    const code = await this.readCode();
    return code.locked;
  }

  async list(): Promise<Array<{ job: SendJobRecord; recipients: SendRecipientRecord[] }>> {
    const jobs = await this.store.listJobs();
    const out = [];
    for (const job of jobs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
      out.push({ job, recipients: await this.store.listRecipients(job.id) });
    }
    return out;
  }

  async describe(jobId: string): Promise<{ job: SendJobRecord; recipients: SendRecipientRecord[] }> {
    const job = await this.requireJob(jobId);
    return { job, recipients: await this.store.listRecipients(jobId) };
  }

  async aggregatedCount(job: SendJobRecord): Promise<number> {
    const jobs = await this.store.listJobs();
    const since = this.store.now().getTime() - SEND_CODE_WINDOW_MS;
    const keyKind = job.campaignKey ? 'campaign' : job.storyKey ? 'story' : null;
    let total = 0;
    for (const other of jobs) {
      if (keyKind === 'campaign' && other.campaignKey !== job.campaignKey) continue;
      if (keyKind === 'story' && other.storyKey !== job.storyKey) continue;
      if (!keyKind && other.id !== job.id) continue;
      if (other.id !== job.id && Date.parse(other.createdAt) < since) continue;
      const recipients = await this.store.listRecipients(other.id);
      total += recipients.filter((row) => COUNTED_STATUSES.has(row.status)).length;
    }
    return total;
  }

  async requiresCode(job: SendJobRecord): Promise<boolean> {
    return (await this.aggregatedCount(job)) >= SEND_CODE_THRESHOLD;
  }

  async createJob(input: CreateSendJobInput): Promise<{ job: SendJobRecord; recipients: SendRecipientRecord[] }> {
    if (input.recipients.length === 0) {
      throw new SendSafeguardError('A send job needs at least one recipient.', 'empty_job');
    }
    if (await this.isLocked()) {
      throw new SendSafeguardError('Outbound sending is locked.', 'locked');
    }
    const alert = input.operatorAlert !== undefined;
    if (alert) await this.assertOperatorAlertJob(input);
    if (input.newsroomCall) this.assertNewsroomCallJob(input);
    const direct = input.operatorDirect === true;
    const rehearsal = direct
      && input.caller === 'operator-dashboard'
      && input.operatorRehearsal === true
      && input.recipients.length === 1;
    const normalized = input.recipients.map((recipient) => {
      // The rehearsal marker is only ever written here, never taken from the
      // caller's payload.
      const {
        [OPERATOR_REHEARSAL_PAYLOAD_KEY]: _ignored,
        [OPERATOR_ALERT_PAYLOAD_KEY]: _ignoredAlert,
        [CALL_LEG_PAYLOAD_KEY]: _ignoredLeg,
        [NEWSROOM_CALL_PAYLOAD_KEY]: _ignoredNewsroom,
        ...payload
      } = recipient.payload ?? {};
      void _ignored;
      void _ignoredAlert;
      void _ignoredLeg;
      void _ignoredNewsroom;
      if (input.newsroomCall) {
        payload[NEWSROOM_CALL_PAYLOAD_KEY] = { callType: input.newsroomCall.callType, okId: recipient.newsroomOkId };
      }
      if (input.callLeg && recipient.channel === 'phone') payload[CALL_LEG_PAYLOAD_KEY] = input.callLeg;
      if (alert) payload[OPERATOR_ALERT_PAYLOAD_KEY] = input.operatorAlert;
      if (rehearsal && (recipient.channel === 'phone' || recipient.channel === 'email')) {
        payload[OPERATOR_REHEARSAL_PAYLOAD_KEY] = true;
      }
      return {
        channel: recipient.channel,
        destination: normalizeDestination(recipient.channel, recipient.destination),
        messageText: recipient.messageText,
        payload,
      };
    });
    if (await this.killSwitchOn()) {
      // Queue past the kill switch only for a send that would qualify for
      // the rehearsal bypass right now. The send itself is checked again.
      const queueable = rehearsal
        && (await this.rehearsalQualifies(normalized[0]!, { checkCap: true })).ok;
      if (!queueable) {
        await this.audit(null, 'send_attempt', { result: 'blocked', reason: 'kill_switch', phase: 'enqueue' });
        throw new SendSafeguardError('The outbound kill switch is on. Nothing was queued.', 'kill_switch');
      }
    }
    if (direct && input.caller !== 'operator-dashboard') {
      throw new SendSafeguardError(
        'Only an operator-started rehearsal or test send can go out without the confirmations.',
        'operator_session_required',
      );
    }
    const now = this.iso();
    const cleared = direct || alert;
    const job: SendJobRecord = {
      id: randomUUID(),
      campaignKey: alert ? null : input.campaignKey?.trim() || null,
      storyKey: alert ? null : input.storyKey?.trim() || null,
      fullAuto: cleared || (input.caller === 'operator-dashboard' && input.fullAuto === true),
      status: cleared ? 'sending' : 'waiting_confirm',
      confirm1At: cleared ? now : null,
      confirm2At: cleared ? now : null,
      codeVerifiedAt: cleared ? now : null,
      contentHash: hashSendContent(normalized),
      createdBy: alert ? OPERATOR_ALERT_CREATED_BY : input.createdBy,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.saveJob(job);
    const recipients: SendRecipientRecord[] = [];
    for (const recipient of normalized) {
      const row: SendRecipientRecord = {
        id: randomUUID(),
        jobId: job.id,
        channel: recipient.channel,
        destination: recipient.destination,
        messageText: recipient.messageText,
        payload: recipient.payload,
        status: 'queued',
        released: false,
        externalId: null,
        createdAt: now,
        updatedAt: now,
      };
      await this.store.saveRecipient(row);
      recipients.push(row);
    }
    await this.audit(job.id, alert ? 'operator_alert' : direct ? 'operator_direct' : 'job_created', {
      count: recipients.length,
      channels: [...new Set(recipients.map((row) => row.channel))],
      fullAuto: job.fullAuto,
      operatorDirect: direct,
      ...(rehearsal ? { operatorRehearsal: true } : {}),
      ...(alert
        ? { operatorAlert: input.operatorAlert, to: maskRehearsalDestination(recipients[0]!.channel, recipients[0]!.destination) }
        : {}),
    });
    emitStatus(job.id, job.status, cleared ? 'code entered, sending' : 'waiting for confirm');
    return { job, recipients };
  }

  async revise(
    jobId: string,
    caller: SendCaller,
    recipients: CreateSendJobInput['recipients'],
  ): Promise<SendJobRecord> {
    const job = await this.requireJob(jobId);
    if (job.status === 'stopped' || job.status === 'completed') {
      throw new SendSafeguardError('This send job can no longer be edited.', 'not_editable', jobId);
    }
    const now = this.iso();
    const normalized = recipients.map((recipient) => ({
      channel: recipient.channel,
      destination: normalizeDestination(recipient.channel, recipient.destination),
      messageText: recipient.messageText,
      payload: recipient.payload ?? {},
    }));
    // A revised job is no longer the operator's direct rehearsal.
    for (const recipient of normalized) {
      delete (recipient.payload as Record<string, unknown>)[OPERATOR_REHEARSAL_PAYLOAD_KEY];
      delete (recipient.payload as Record<string, unknown>)[OPERATOR_ALERT_PAYLOAD_KEY];
      // Edited wording counts as an AI sales call again.
      delete (recipient.payload as Record<string, unknown>)[CALL_LEG_PAYLOAD_KEY];
      delete (recipient.payload as Record<string, unknown>)[NEWSROOM_CALL_PAYLOAD_KEY];
    }
    const nextHash = hashSendContent(normalized);
    if (nextHash === job.contentHash) return job;
    const existing = await this.store.listRecipients(jobId);
    for (const row of existing) {
      if (row.status === 'sent' || row.status === 'failed' || row.status === 'cancelled') continue;
      row.status = 'voided';
      row.updatedAt = now;
      await this.store.saveRecipient(row);
    }
    for (const recipient of normalized) {
      await this.store.saveRecipient({
        id: randomUUID(),
        jobId,
        channel: recipient.channel,
        destination: recipient.destination,
        messageText: recipient.messageText,
        payload: recipient.payload,
        status: 'queued',
        released: false,
        externalId: null,
        createdAt: now,
        updatedAt: now,
      });
    }
    job.contentHash = nextHash;
    job.confirm1At = null;
    job.confirm2At = null;
    job.codeVerifiedAt = null;
    job.status = 'waiting_confirm';
    job.updatedAt = now;
    await this.store.saveJob(job);
    await this.audit(jobId, 'voided', { reason: 'content_changed', caller });
    emitStatus(jobId, job.status, 'waiting for confirm');
    return job;
  }

  async setFullAuto(jobId: string, caller: SendCaller, fullAuto: boolean): Promise<SendJobRecord> {
    this.requireOperator(caller);
    const job = await this.requireJob(jobId);
    job.fullAuto = fullAuto;
    job.updatedAt = this.iso();
    if (job.confirm1At && job.confirm2At) await this.advanceAfterClearance(job);
    else await this.store.saveJob(job);
    return job;
  }

  async confirm(jobId: string, caller: SendCaller, step: 1 | 2): Promise<SendJobRecord> {
    this.requireOperator(caller);
    if (await this.isLocked()) {
      throw new SendSafeguardError('Outbound sending is locked.', 'locked', jobId);
    }
    const job = await this.requireJob(jobId);
    if (job.status === 'stopped' || job.status === 'voided') {
      throw new SendSafeguardError('This send job is not waiting for confirmation.', 'not_confirmable', jobId);
    }
    const now = this.iso();
    if (step === 1) {
      if (!job.confirm1At) {
        job.confirm1At = now;
        job.status = 'waiting_second_confirm';
        job.updatedAt = now;
        await this.store.saveJob(job);
        await this.audit(jobId, 'confirm_1', { count: await this.aggregatedCount(job) });
        emitStatus(jobId, job.status, 'waiting for confirm');
      }
      return job;
    }
    if (!job.confirm1At) {
      throw new SendSafeguardError('Confirm the send once before the second confirmation.', 'confirm_order', jobId);
    }
    if (!job.confirm2At) {
      job.confirm2At = now;
      job.updatedAt = now;
      await this.audit(jobId, 'confirm_2', { count: await this.aggregatedCount(job) });
      await this.advanceAfterClearance(job);
    }
    return (await this.store.getJob(jobId)) ?? job;
  }

  private async advanceAfterClearance(job: SendJobRecord): Promise<void> {
    const needsCode = await this.requiresCode(job);
    if (needsCode && !job.codeVerifiedAt) {
      job.status = 'waiting_code';
      job.updatedAt = this.iso();
      await this.store.saveJob(job);
      emitStatus(job.id, job.status, 'waiting for code');
      return;
    }
    job.status = job.fullAuto ? 'sending' : 'waiting_release';
    job.updatedAt = this.iso();
    await this.store.saveJob(job);
    const label = labelForStatus(job.status);
    if (label) emitStatus(job.id, job.status, label);
  }

  async submitCode(jobId: string, caller: SendCaller, code: string): Promise<SendJobRecord> {
    if (caller !== 'operator-dashboard') {
      await this.audit(jobId, 'code_rejected_source', { caller });
      throw new SendSafeguardError(
        'The safeguard code can only be entered from the operator dashboard.',
        'code_source_rejected',
        jobId,
      );
    }
    const state = await this.readCode();
    if (state.locked) {
      throw new SendSafeguardError('Outbound sending is locked.', 'locked', jobId);
    }
    if (!/^\d{4}$/.test(code)) {
      throw new SendSafeguardError('Enter the four-digit operator code.', 'invalid_code_format', jobId);
    }
    if (!state.codeHash || !state.salt) {
      throw new SendSafeguardError('No operator send code is configured.', 'code_not_configured', jobId);
    }
    const matches = await operatorSendCodeMatches(code, state.codeHash, state.salt);
    if (!matches) {
      state.failedAttempts += 1;
      if (state.failedAttempts >= SEND_CODE_MAX_FAILURES) {
        state.locked = true;
        state.lockedAt = this.iso();
        await this.store.saveCode(state);
        await this.audit(jobId, 'code_failed', { attempts: state.failedAttempts });
        await this.audit(null, 'locked', { attempts: state.failedAttempts });
        emitStatus(null, 'locked', 'locked');
        throw new SendSafeguardError('Outbound sending is locked after repeated incorrect codes.', 'locked', jobId);
      }
      await this.store.saveCode(state);
      await this.audit(jobId, 'code_failed', { attempts: state.failedAttempts });
      throw new SendSafeguardError('The safeguard code was not accepted.', 'code_failed', jobId);
    }
    state.failedAttempts = 0;
    await this.store.saveCode(state);
    const job = await this.requireJob(jobId);
    if (!job.confirm1At || !job.confirm2At) {
      throw new SendSafeguardError('Both confirmations are required before the code.', 'awaiting_confirm', jobId);
    }
    job.codeVerifiedAt = this.iso();
    job.updatedAt = job.codeVerifiedAt;
    await this.audit(jobId, 'code_ok', { jobOnly: true });
    await this.advanceAfterClearance(job);
    return (await this.store.getJob(jobId)) ?? job;
  }

  async setCode(caller: SendCaller, code: string, passwordOk: boolean): Promise<void> {
    this.requireOperator(caller);
    if (!passwordOk) {
      throw new SendSafeguardError('Re-enter the operator password to set the send code.', 'password_required');
    }
    if (!/^\d{4}$/.test(code)) {
      throw new SendSafeguardError('The send code must be four digits.', 'invalid_code_format');
    }
    const hashed = await hashOperatorSendCode(code);
    const current = await this.readCode();
    await this.store.saveCode({
      codeHash: hashed.hash,
      salt: hashed.salt,
      failedAttempts: current.failedAttempts,
      locked: current.locked,
      lockedAt: current.lockedAt,
    });
    await this.audit(null, 'code_set', { changed: true });
  }

  async unlock(caller: SendCaller, passwordOk: boolean): Promise<void> {
    this.requireOperator(caller);
    if (!passwordOk) {
      throw new SendSafeguardError('Re-enter the operator password to unlock sending.', 'password_required');
    }
    await this.store.saveCode({
      ...(await this.readCode()),
      failedAttempts: 0,
      locked: false,
      lockedAt: null,
    });
    await this.audit(null, 'unlocked', {});
  }

  async release(jobId: string, caller: SendCaller, recipientId: string): Promise<SendRecipientRecord> {
    this.requireOperator(caller);
    if (await this.isLocked()) throw new SendSafeguardError('Outbound sending is locked.', 'locked', jobId);
    const job = await this.requireJob(jobId);
    if (job.fullAuto) {
      throw new SendSafeguardError('This job is full auto. Individual release is not required.', 'full_auto', jobId);
    }
    if (!job.confirm1At || !job.confirm2At) {
      throw new SendSafeguardError('Both confirmations are required before a recipient can be released.', 'awaiting_confirm', jobId);
    }
    if ((await this.requiresCode(job)) && !job.codeVerifiedAt) {
      throw new SendSafeguardError('The four-digit code is required before this recipient can be released.', 'awaiting_code', jobId);
    }
    const recipient = await this.store.getRecipient(recipientId);
    if (!recipient || recipient.jobId !== jobId) {
      throw new SendSafeguardError('Recipient not found on this send job.', 'recipient_not_found', jobId);
    }
    recipient.released = true;
    recipient.status = 'released';
    recipient.updatedAt = this.iso();
    await this.store.saveRecipient(recipient);
    if (job.status === 'waiting_release') {
      job.status = 'sending';
      job.updatedAt = recipient.updatedAt;
      await this.store.saveJob(job);
      emitStatus(jobId, job.status, 'code entered, sending');
    }
    return recipient;
  }

  async stop(jobId: string, caller: SendCaller): Promise<SendJobRecord> {
    this.requireOperator(caller);
    return this.stopInternal(jobId, 'operator_stop');
  }

  async stopCampaign(campaignKey: string): Promise<number> {
    const jobs = await this.store.listJobs();
    let stopped = 0;
    for (const job of jobs) {
      if (job.campaignKey !== campaignKey) continue;
      if (job.status === 'stopped' || job.status === 'completed' || job.status === 'voided') continue;
      await this.stopInternal(job.id, 'campaign_cancelled');
      stopped += 1;
    }
    return stopped;
  }

  private async stopInternal(jobId: string, reason: string): Promise<SendJobRecord> {
    const job = await this.requireJob(jobId);
    const now = this.iso();
    const recipients = await this.store.listRecipients(jobId);
    for (const recipient of recipients) {
      if (recipient.status === 'queued' || recipient.status === 'released' || recipient.status === 'blocked') {
        recipient.status = 'cancelled';
        recipient.updatedAt = now;
        await this.store.saveRecipient(recipient);
      }
    }
    job.status = 'stopped';
    job.updatedAt = now;
    await this.store.saveJob(job);
    await this.audit(jobId, 'stop', { reason });
    emitStatus(jobId, job.status, 'stopped');
    return job;
  }

  async assertSendAllowed(jobId: string, recipient: string, channel: SendChannel): Promise<SendRecipientRecord> {
    try {
      return await this.assertInner(jobId, recipient, channel);
    } catch (error) {
      const wrapped = error instanceof SendSafeguardError
        ? error
        : new SendSafeguardError('Send safeguard failed closed.', 'safeguard_error', jobId, channel);
      try {
        await this.audit(wrapped.jobId ?? jobId, 'send_attempt', {
          result: 'blocked',
          reason: wrapped.reason,
          channel,
        });
      } catch (auditError) {
        console.error(
          `[send-safeguard] blocked job=${jobId} channel=${channel} reason=${wrapped.reason} audit=failed`,
        );
        throw new SendSafeguardError('Send safeguard failed closed.', 'safeguard_error', jobId, channel);
      }
      console.error(`[send-safeguard] blocked job=${wrapped.jobId ?? jobId} channel=${channel} reason=${wrapped.reason}`);
      throw wrapped;
    }
  }

  private async assertInner(jobId: string, recipient: string, channel: SendChannel): Promise<SendRecipientRecord> {
    // The send-code lockout is never bypassed, not even for a rehearsal.
    if (await this.isLocked()) {
      throw new SendSafeguardError('Outbound sending is locked.', 'locked', jobId, channel);
    }
    const killSwitchOn = await this.killSwitchOn();
    const job = await this.store.getJob(jobId).catch(() => null);
    const destination = normalizeDestination(channel, recipient);
    const recipients = job ? await this.store.listRecipients(jobId) : [];
    const match = recipients.find((row) => row.channel === channel && row.destination === destination && row.status !== 'voided' && row.status !== 'sent' && row.status !== 'failed' && row.status !== 'cancelled');
    const rehearsal = job && match && recipients.length === 1
      ? await this.rehearsalQualifies(match, { checkCap: true })
      : { ok: false as const };
    if (killSwitchOn && !rehearsal.ok) {
      throw new SendSafeguardError('The outbound kill switch is on.', 'kill_switch', jobId, channel);
    }
    if (!job) throw new SendSafeguardError('No send job is cleared for this recipient.', 'job_not_found', jobId, channel);
    if (job.status === 'stopped') throw new SendSafeguardError('This send job was stopped.', 'stopped', jobId, channel);
    if (job.status === 'voided') throw new SendSafeguardError('This send job was voided.', 'voided', jobId, channel);
    if (!match) {
      throw new SendSafeguardError('Recipient is not queued on a cleared send job.', 'recipient_not_found', jobId, channel);
    }
    if (match.status === 'blocked') {
      throw new SendSafeguardError('Recipient is blocked.', 'blocked', jobId, channel);
    }
    const alertKind = match.payload?.[OPERATOR_ALERT_PAYLOAD_KEY];
    if (alertKind !== undefined) {
      if (
        !isOperatorAlertKind(alertKind)
        || job.createdBy !== OPERATOR_ALERT_CREATED_BY
        || recipients.length !== 1
        || match.messageText !== operatorAlertText(alertKind, channel)
        || !operatorAlertDestinationAllowed(channel, destination)
      ) {
        throw new SendSafeguardError('This operator alert no longer matches the alert allowlist.', 'operator_alert_rejected', jobId, channel);
      }
    }
    if (match.status === 'sending') {
      throw new SendSafeguardError('This recipient is already sending and will not be retried automatically.', 'already_sending', jobId, channel);
    }
    let suppressed = true;
    try {
      suppressed = await this.store.isSuppressed(channel, destination);
    } catch {
      suppressed = true;
    }
    const bypassed: RehearsalBypassKind[] = [];
    if (rehearsal.ok) {
      if (killSwitchOn) bypassed.push('kill switch');
      if (suppressed) bypassed.push('suppression');
    }
    if (bypassed.length > 0) {
      // Audit before anything goes out. If the audit cannot be written the
      // bypass does not happen and the normal checks apply.
      try {
        await this.store.recordRehearsalBypass!({
          jobId,
          channel,
          maskedDestination: maskRehearsalDestination(channel, destination),
          bypassed,
          detail: rehearsalBypassDetail(bypassed),
        });
        await this.audit(jobId, 'send_attempt', {
          result: 'allowed',
          reason: 'operator_rehearsal_bypass',
          bypassed,
          channel,
        });
        console.log(`[send-safeguard] ${rehearsalBypassDetail(bypassed)} job=${jobId} channel=${channel} to=${maskRehearsalDestination(channel, destination)}`);
        suppressed = false;
      } catch {
        if (killSwitchOn) throw new SendSafeguardError('The outbound kill switch is on.', 'kill_switch', jobId, channel);
        bypassed.length = 0;
      }
    }
    if (suppressed) {
      match.status = 'blocked';
      match.updatedAt = this.iso();
      await this.store.saveRecipient(match);
      throw new SendSafeguardError('Recipient is on a do-not-contact list.', 'suppressed', jobId, channel);
    }
    if (channel === 'phone' && !rehearsal.ok) {
      if (match.payload?.[NEWSROOM_CALL_PAYLOAD_KEY] !== undefined) await this.assertNewsroomOk(jobId, match);
      else await this.assertAiCallConsent(jobId, match);
    }
    if (!job.confirm1At || !job.confirm2At) {
      throw new SendSafeguardError('Both operator confirmations are required before sending.', 'awaiting_confirm', jobId, channel);
    }
    if ((await this.requiresCode(job)) && !job.codeVerifiedAt) {
      if (job.status !== 'waiting_code') {
        job.status = 'waiting_code';
        job.updatedAt = this.iso();
        await this.store.saveJob(job);
        emitStatus(jobId, job.status, 'waiting for code');
      }
      throw new SendSafeguardError('This send needs the four-digit operator code.', 'awaiting_code', jobId, channel);
    }
    if (!job.fullAuto && !match.released) {
      throw new SendSafeguardError('The operator has not released this recipient.', 'awaiting_release', jobId, channel);
    }
    match.status = 'sending';
    match.updatedAt = this.iso();
    await this.store.saveRecipient(match);
    if (job.status !== 'sending') {
      job.status = 'sending';
      job.updatedAt = match.updatedAt;
      await this.store.saveJob(job);
      emitStatus(jobId, job.status, 'code entered, sending');
    }
    return bypassed.length > 0 ? { ...match, rehearsalBypass: [...bypassed] } : match;
  }

  /**
   * No signed agreement, no AI call. Applies to every phone send that is not
   * marked as operator-led or internal when its job was created, whoever
   * queued it and however it was confirmed. A lookup that fails is a no.
   */
  private async assertAiCallConsent(jobId: string, match: SendRecipientRecord): Promise<void> {
    if (!needsAiCallConsent(match.payload)) return;
    if (isOwnerPhone(match.destination)) return;
    let record: AiCallConsentRecord | null;
    try {
      const saved = await this.store.rehearsalDestinations?.();
      if (saved?.phone && normalizeDestination('phone', saved.phone) === match.destination) return;
      record = (await this.store.aiCallConsent?.(match.destination)) ?? null;
    } catch {
      throw new SendSafeguardError('The agreement to AI calls could not be checked. Nothing was dialed.', 'no_ai_call_consent', jobId, 'phone');
    }
    const decision = decideAiCallConsent(match.destination, record, this.store.now());
    if (decision.ok) return;
    if (decision.reason === 'outside_calling_hours') {
      throw new SendSafeguardError(decision.message, 'outside_calling_hours', jobId, 'phone');
    }
    match.status = 'blocked';
    match.updatedAt = this.iso();
    await this.store.saveRecipient(match);
    throw new SendSafeguardError(decision.message, 'no_ai_call_consent', jobId, 'phone');
  }

  /** Every condition in "Newsroom calls". Throws when any one fails. */
  private assertNewsroomCallJob(input: CreateSendJobInput): void {
    const reject = (why: string): never => {
      throw new SendSafeguardError(`Newsroom call refused: ${why}.`, 'newsroom_call_rejected');
    };
    if (input.caller !== 'operator-dashboard') reject('only the signed-in operator can line one up');
    if (!isNewsroomCallType(input.newsroomCall?.callType)) reject('unknown kind of call');
    if (input.callLeg || input.operatorRehearsal || input.operatorAlert) reject('it cannot be another kind of send as well');
    for (const recipient of input.recipients) {
      if (recipient.channel !== 'phone' || recipient.payload?.kind !== NEWSROOM_CALL_KIND) reject('it can only be a phone call');
      if (!recipient.newsroomOkId) reject('a person on it is not marked as OK to call');
    }
  }

  /** The person's own OK, read again right before dialing. A lookup that fails is a no. */
  private async assertNewsroomOk(jobId: string, match: SendRecipientRecord): Promise<void> {
    const marker = match.payload[NEWSROOM_CALL_PAYLOAD_KEY] as { callType?: unknown; okId?: unknown } | null;
    const now = this.store.now();
    let ok: NewsroomCallOk | null = null;
    let recentCalls = Number.POSITIVE_INFINITY;
    try {
      if (typeof marker?.okId === 'string') ok = (await this.store.newsroomCallOk?.(marker.okId)) ?? null;
      const since = new Date(now.getTime() - NEWSROOM_CALL_COUNT_DAYS * 24 * 60 * 60 * 1000);
      recentCalls = (await this.store.countNewsroomCallsSince?.(match.destination, since)) ?? Number.POSITIVE_INFINITY;
    } catch {
      throw new SendSafeguardError('The OK for this person could not be checked. Nothing was dialed.', 'newsroom_ok_unavailable', jobId, 'phone');
    }
    const decision = decideNewsroomCall({ destination: match.destination, callType: marker?.callType, ok, recentCalls, now });
    if (decision.ok) return;
    if (decision.reason === 'outside_calling_hours') {
      throw new SendSafeguardError(decision.message, 'outside_calling_hours', jobId, 'phone');
    }
    match.status = 'blocked';
    match.updatedAt = this.iso();
    await this.store.saveRecipient(match);
    throw new SendSafeguardError(decision.message, 'no_newsroom_ok', jobId, 'phone');
  }

  /** Every condition in "Operator alerts". Throws when any one fails. */
  private async assertOperatorAlertJob(input: CreateSendJobInput): Promise<void> {
    const reject = (why: string): never => {
      throw new SendSafeguardError(`Operator alert refused: ${why}.`, 'operator_alert_rejected');
    };
    if (!isOperatorAlertKind(input.operatorAlert)) reject('unknown alert kind');
    if (input.caller !== 'background-job') reject('alerts come only from a background job');
    if (input.operatorDirect || input.operatorRehearsal) reject('an alert is not a rehearsal');
    if (input.recipients.length !== 1) reject('an alert has exactly one recipient');
    const recipient = input.recipients[0]!;
    if (recipient.channel !== 'sms' && recipient.channel !== 'email') reject('alerts go by text or email only');
    if (recipient.messageText !== operatorAlertText(input.operatorAlert!, recipient.channel)) reject('alert wording is fixed');
    if (!operatorAlertDestinationAllowed(recipient.channel, recipient.destination)) reject('destination is not on the operator alert allowlist');
    const cap = operatorAlertDailyCap();
    const since = this.store.now().getTime() - OPERATOR_ALERT_WINDOW_MS;
    let used = 0;
    for (const job of await this.store.listJobs()) {
      if (job.createdBy === OPERATOR_ALERT_CREATED_BY && Date.parse(job.createdAt) >= since) used += 1;
    }
    if (used >= cap) {
      await this.audit(null, 'send_attempt', { result: 'blocked', reason: 'operator_alert_daily_cap', used, cap });
      reject(`daily cap of ${cap} reached`);
    }
  }

  /** Every condition in "Operator rehearsal bypass" except the job shape,
   *  which the callers check. Any error means no bypass. */
  private async rehearsalQualifies(
    recipient: { channel: SendChannel; destination: string; payload: Record<string, unknown> },
    options: { checkCap: boolean },
  ): Promise<{ ok: boolean; reason?: string }> {
    try {
      const { channel, destination } = recipient;
      if (channel !== 'phone' && channel !== 'email') return { ok: false, reason: 'channel' };
      if (recipient.payload?.[OPERATOR_REHEARSAL_PAYLOAD_KEY] !== true) return { ok: false, reason: 'not_rehearsal' };
      if (currentSendCaller() !== 'operator-dashboard') return { ok: false, reason: 'not_operator' };
      if (!this.store.rehearsalDestinations || !this.store.recordRehearsalBypass || !this.store.countRehearsalBypassesSince) {
        return { ok: false, reason: 'store_unsupported' };
      }
      const saved = await this.store.rehearsalDestinations();
      const savedValue = channel === 'phone' ? saved.phone : saved.email;
      if (!savedValue || normalizeDestination(channel, savedValue) !== destination) return { ok: false, reason: 'not_saved_destination' };
      if (!operatorRehearsalDestinationAllowlisted(channel, destination)) return { ok: false, reason: 'not_allowlisted' };
      if (options.checkCap) {
        const cap = operatorRehearsalDailyCap();
        const used = await this.store.countRehearsalBypassesSince(new Date(this.store.now().getTime() - REHEARSAL_BYPASS_WINDOW_MS));
        if (used >= cap) {
          console.warn(`[send-safeguard] rehearsal bypass daily cap reached (${used}/${cap}); normal checks apply`);
          return { ok: false, reason: 'daily_cap' };
        }
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: 'error' };
    }
  }

  async recordSendResult(
    jobId: string,
    recipientId: string,
    result: 'sent' | 'failed',
    externalId?: string | null,
  ): Promise<void> {
    const recipient = await this.store.getRecipient(recipientId);
    if (!recipient || recipient.jobId !== jobId) return;
    recipient.status = result;
    recipient.externalId = externalId ?? recipient.externalId;
    recipient.updatedAt = this.iso();
    await this.store.saveRecipient(recipient);
    await this.audit(jobId, 'send_attempt', {
      result,
      channel: recipient.channel,
      recipientId,
    });
    const rows = await this.store.listRecipients(jobId);
    const open = rows.some((row) => row.status === 'queued' || row.status === 'released' || row.status === 'sending');
    if (!open) {
      const job = await this.store.getJob(jobId);
      if (job && job.status === 'sending') {
        job.status = 'completed';
        job.updatedAt = this.iso();
        await this.store.saveJob(job);
      }
    }
  }

  private async requireJob(jobId: string): Promise<SendJobRecord> {
    const job = await this.store.getJob(jobId);
    if (!job) throw new SendSafeguardError('Send job not found.', 'job_not_found', jobId);
    return job;
  }
}

let testOverride: SendSafeguard | null | undefined;
let persistent: Promise<SendSafeguard> | null = null;

export function installSendSafeguardForTests(engine: SendSafeguard | null): void {
  testOverride = engine;
  persistent = null;
}

export async function getSendSafeguard(): Promise<SendSafeguard> {
  if (testOverride) return testOverride;
  if (testOverride === null) {
    throw new SendSafeguardError('Send safeguard is unavailable.', 'safeguard_error');
  }
  if (!persistent) {
    persistent = import('./send-safeguard-store.js')
      .then((mod) => mod.createPersistentSendSafeguard())
      .catch(() => {
        persistent = null;
        throw new SendSafeguardError(
          'Send safeguard store is unavailable.',
          'safeguard_error',
          null,
          null,
        );
      });
  }
  return persistent;
}

export async function assertSendAllowed(
  jobId: string,
  recipient: string,
  channel: SendChannel,
): Promise<SendRecipientRecord> {
  const engine = await getSendSafeguard();
  return engine.assertSendAllowed(jobId, recipient, channel);
}

export async function openOutboundSendJob(
  input: CreateSendJobInput,
): Promise<{ jobId: string; recipientIds: string[] }> {
  const engine = await getSendSafeguard();
  const created = await engine.createJob(input);
  return { jobId: created.job.id, recipientIds: created.recipients.map((row) => row.id) };
}

export async function recordOutboundSendResult(
  jobId: string,
  recipientId: string,
  result: 'sent' | 'failed',
  externalId?: string | null,
): Promise<void> {
  const engine = await getSendSafeguard();
  await engine.recordSendResult(jobId, recipientId, result, externalId);
}

export async function cascadeCampaignCancellation(campaignKey: string): Promise<number> {
  const engine = await getSendSafeguard();
  return engine.stopCampaign(campaignKey);
}
