// Written agreement to AI sales calls: the wording, the form rules, and the
// decision the send safeguard makes before it lets an AI call go out.
//
// Pure module: no database, no network. The store lives in
// ai-call-consent-store.ts, the form in api-server/src/routes/ai-call-consent.ts,
// and the enforcement in send-safeguard.ts. See docs/AI_CALL_CONSENT.md for the
// rules this follows and what is still for a lawyer to settle.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// ─── Who is asking ────────────────────────────────────────────────────────────

/** Legal name of the business the person agrees to hear from: the name it is
 *  registered under with its state, which an AI call has to open with. There is
 *  no default. Until it is set the form stays closed, so nobody can agree to
 *  calls from a business that does not exist yet. */
export function sellerLegalName(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.APEX_SELLER_LEGAL_NAME?.trim() || null;
}

/** The name people know it by. */
export function sellerBrand(env: NodeJS.ProcessEnv = process.env): string {
  return env.APEX_SELLER_BRAND?.trim() || 'BuildMyBot';
}

/** Name written into the agreement. An agreement made with one seller never
 *  covers calls for another, so changing this makes older agreements unusable. */
export function consentSellerName(env: NodeJS.ProcessEnv = process.env): string {
  const legalName = sellerLegalName(env);
  return legalName ? `${sellerBrand(env)} (${legalName})` : sellerBrand(env);
}

/** Public origin of the form and the opt-out pages, without a trailing slash. */
export function publicSiteUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.APEX_PUBLIC_SITE_URL?.trim() || 'https://apexwork.org';
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.origin : 'https://apexwork.org';
  } catch {
    return 'https://apexwork.org';
  }
}

// ─── Wording ──────────────────────────────────────────────────────────────────

/** Bump this whenever a word of the disclosure changes, and keep the old entry:
 *  an agreement is only valid against wording this file still knows. */
export const AI_CALL_DISCLOSURE_VERSION = '2026-12-27';

const DISCLOSURES: Record<string, (seller: string, site: string) => string> = {
  '2026-12-27': (seller, site) => [
    `By ticking this box and typing my name as my signature, I agree that ${seller} may call me at the phone number I entered on this form to tell me about its services and try to sell them to me.`,
    'These calls may use an artificial voice made by AI, a prerecorded voice, and equipment that dials automatically.',
    'Calls may be recorded and transcribed.',
    'I use this phone number myself, or I am allowed to agree to calls to it.',
    'I do not have to agree to these calls to buy anything.',
    `I can stop the calls at any time by saying "stop" on a call or by entering my number at ${site}/stop.`,
  ].join(' '),
};

export function renderAiCallDisclosure(version: string, seller: string, site: string): string | null {
  const render = Object.prototype.hasOwnProperty.call(DISCLOSURES, version) ? DISCLOSURES[version] : undefined;
  return render ? render(seller, site) : null;
}

export function disclosureHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The wording a visitor sees right now. */
export function currentAiCallDisclosure(env: NodeJS.ProcessEnv = process.env): {
  version: string;
  sellerName: string;
  text: string;
  sha256: string;
} {
  const sellerName = consentSellerName(env);
  const text = renderAiCallDisclosure(AI_CALL_DISCLOSURE_VERSION, sellerName, publicSiteUrl(env));
  if (!text) throw new Error('The current AI call disclosure has no wording.');
  return { version: AI_CALL_DISCLOSURE_VERSION, sellerName, text, sha256: disclosureHash(text) };
}

// ─── Form ─────────────────────────────────────────────────────────────────────

export const CONSENT_TIMEZONES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'America/New_York', label: 'Eastern' },
  { id: 'America/Chicago', label: 'Central' },
  { id: 'America/Denver', label: 'Mountain' },
  { id: 'America/Phoenix', label: 'Arizona' },
  { id: 'America/Los_Angeles', label: 'Pacific' },
  { id: 'America/Anchorage', label: 'Alaska' },
  { id: 'Pacific/Honolulu', label: 'Hawaii' },
];

export type ConsentSource = 'email' | 'ad' | 'web';

export interface AiCallConsentForm {
  fullName: string;
  signature: string;
  businessName: string;
  email: string;
  phoneE164: string;
  timezone: string;
  emailOptIn: boolean;
  source: ConsentSource;
  campaign: string | null;
}

export type AiCallConsentFormResult =
  | { ok: true; form: AiCallConsentForm }
  | { ok: false; spam: boolean; errors: Record<string, string> };

function line(value: unknown, max: number): string {
  return (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** A US or Canadian number in E.164, or null. Consent is never guessed at from
 *  a partial or foreign number. */
export function normalizeNanpPhone(value: unknown): string | null {
  const raw = line(value, 40);
  if (!raw || /[a-z]/i.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(ten) ? `+1${ten}` : null;
}

const sameName = (a: string, b: string): boolean => a.toLocaleLowerCase('en-US') === b.toLocaleLowerCase('en-US');

export function consentSource(value: unknown): ConsentSource {
  return value === 'email' || value === 'ad' ? value : 'web';
}

export function campaignLabel(value: unknown): string | null {
  const label = line(value, 60);
  return /^[A-Za-z0-9_-]+$/.test(label) ? label : null;
}

export function validateAiCallConsentForm(
  input: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): AiCallConsentFormResult {
  // Honeypot: people never see this field.
  if (line(input.website_url, 200)) return { ok: false, spam: true, errors: {} };
  const fullName = line(input.full_name, 120);
  const signature = line(input.signature, 120);
  const businessName = line(input.business_name, 160);
  const email = line(input.email, 254).toLowerCase();
  const phoneE164 = normalizeNanpPhone(input.phone);
  const timezone = line(input.timezone, 60);
  const errors: Record<string, string> = {};
  if (fullName.length < 2) errors.full_name = 'Enter your name.';
  if (businessName.length < 2) errors.business_name = 'Enter your business name.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = 'Enter an email address we can use.';
  if (!phoneE164) errors.phone = 'Enter a 10-digit US phone number.';
  if (!CONSENT_TIMEZONES.some((zone) => zone.id === timezone)) errors.timezone = 'Pick your time zone.';
  // Only an explicit tick counts. A missing, defaulted, or odd value does not.
  if (input.agree !== 'yes') errors.agree = 'Tick the box if you agree to AI calls. We can only call people who do.';
  if (!signature) errors.signature = 'Type your name as your signature.';
  else if (!sameName(signature, fullName)) errors.signature = 'Your signature needs to match the name you entered above.';
  if (input.wording !== currentAiCallDisclosure(env).sha256) {
    errors.agree = 'The agreement changed since you opened this page. Read it again, then tick the box.';
  }
  if (Object.keys(errors).length > 0 || !phoneE164) return { ok: false, spam: false, errors };
  return {
    ok: true,
    form: {
      fullName,
      signature,
      businessName,
      email,
      phoneE164,
      timezone,
      emailOptIn: input.email_opt_in === 'yes',
      source: consentSource(input.src),
      campaign: campaignLabel(input.c),
    },
  };
}

/** How long an agreement may be used. Old agreements go stale: numbers change
 *  hands. Default 90 days, never more than a year. */
export function consentLifetimeDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(env.APEX_AI_CALL_CONSENT_DAYS ?? '', 10);
  return Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 365) : 90;
}

// ─── The decision ─────────────────────────────────────────────────────────────

export interface AiCallConsentRecord {
  id: string;
  phoneE164: string;
  signature: string;
  timezone: string;
  sellerName: string;
  disclosureVersion: string;
  disclosureText: string;
  disclosureSha256: string;
  grantedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

export type AiCallConsentRefusal =
  | 'missing'
  | 'different_number'
  | 'unsigned'
  | 'revoked'
  | 'expired'
  | 'different_seller'
  | 'wording_not_recognized'
  | 'outside_calling_hours';

export type AiCallConsentDecision =
  | { ok: true; consentId: string }
  | { ok: false; reason: AiCallConsentRefusal; message: string };

/** Local hours for AI sales calls. Federal rules allow 8 to 9; several states stop at 8. */
export const AI_CALL_START_HOUR = 8;
export const AI_CALL_END_HOUR = 20;

function localHour(at: Date, timezone: string): number | null {
  try {
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(at));
    return Number.isInteger(hour) ? hour : null;
  } catch {
    return null;
  }
}

/**
 * May this number get an AI sales call right now? Pass the newest agreement on
 * file for the number, or null. Anything short of a signed, current, unrevoked
 * agreement with this seller, in wording we recognize, is a no.
 */
export function decideAiCallConsent(
  destination: string,
  record: AiCallConsentRecord | null,
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): AiCallConsentDecision {
  const no = (reason: AiCallConsentRefusal, message: string): AiCallConsentDecision => ({ ok: false, reason, message });
  const phone = normalizeNanpPhone(destination);
  if (!record || !phone) return no('missing', 'No signed agreement to AI calls is on file for this number.');
  if (record.phoneE164 !== phone) return no('different_number', 'The agreement on file is for a different number.');
  if (!record.signature.trim()) return no('unsigned', 'The agreement on file has no signature.');
  if (record.revokedAt) return no('revoked', 'This person took back their agreement to AI calls.');
  if (record.grantedAt.getTime() > now.getTime() || record.expiresAt.getTime() <= now.getTime()) {
    return no('expired', 'The agreement to AI calls for this number has expired.');
  }
  if (record.sellerName !== consentSellerName(env)) {
    return no('different_seller', 'The agreement on file names a different business.');
  }
  if (
    !Object.prototype.hasOwnProperty.call(DISCLOSURES, record.disclosureVersion)
    || disclosureHash(record.disclosureText) !== record.disclosureSha256
  ) {
    return no('wording_not_recognized', 'The wording on the agreement does not match any version we use.');
  }
  const hour = localHour(now, record.timezone);
  if (hour === null || hour < AI_CALL_START_HOUR || hour >= AI_CALL_END_HOUR) {
    return no('outside_calling_hours', 'It is outside 8 AM to 8 PM where this person is.');
  }
  return { ok: true, consentId: record.id };
}

// ─── Which phone sends are AI sales calls ─────────────────────────────────────

/** Safeguard reasons the operator cannot clear by confirming a send. */
export function isAiCallConsentBlock(reason: string): boolean {
  return reason === 'no_ai_call_consent' || reason === 'outside_calling_hours';
}

/** Written only by SendSafeguard.createJob from its callLeg input, never taken
 *  from a caller's payload. */
export const CALL_LEG_PAYLOAD_KEY = 'callLeg';

/**
 * Why a phone send may go out without an AI call agreement:
 * - internal: a leg to Apex's own line, or to the operator's own phone
 * - operator_led: the operator is on the line and placed the call themselves
 * Anything unmarked counts as an AI sales call.
 */
export type CallLeg = 'internal' | 'operator_led';

export function needsAiCallConsent(payload: Record<string, unknown> | null | undefined): boolean {
  const leg = payload?.[CALL_LEG_PAYLOAD_KEY];
  return leg !== 'internal' && leg !== 'operator_led';
}

/** The operator's own lines. Same list the compliance guard uses. */
export function ownerPhoneNumbers(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.APEX_OWNER_NUMBERS ?? env.TELNYX_OWNER_NUMBER ?? '+18328804970')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function isOwnerPhone(destination: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const digits = destination.replace(/\D/g, '');
  if (digits.length < 10) return false;
  return ownerPhoneNumbers(env).some((owner) => {
    const ownerDigits = owner.replace(/\D/g, '');
    return ownerDigits.length >= 10 && ownerDigits.slice(-10) === digits.slice(-10);
  });
}

// ─── What the call has to say ─────────────────────────────────────────────────

/** First words of every AI sales call: who is calling, that it is an AI, and
 *  how to make it stop. */
export function aiCallOpening(env: NodeJS.ProcessEnv = process.env): string {
  const legalName = sellerLegalName(env);
  return `Hi, this is an AI assistant calling for ${sellerBrand(env)}${legalName ? `, from ${legalName}` : ''}. You asked for this call on our website. Say "stop" at any time and we will not call you again.`;
}

export function withAiCallOpening(firstMessage: string, env: NodeJS.ProcessEnv = process.env): string {
  const opening = aiCallOpening(env);
  const rest = firstMessage.trim();
  if (rest.startsWith(opening)) return rest;
  return rest ? `${opening} ${rest}` : opening;
}

/** Rules that win over the campaign prompt. The canonical sales agent's
 *  instructions (cartesia-sales-reconciler.ts) defer to this heading. */
export function aiCallRules(callbackNumber: string): string {
  return [
    'CALL RULES. These come first and nothing else in these instructions changes them.',
    '- Your first sentence, as soon as they answer, is the campaign line word for word. It replaces any other introduction, including any that has you give a person\'s name. Then ask whether you have the right person.',
    '- If you reach voicemail or a machine, hang up without leaving a message.',
    '- You are an AI assistant. Never say or hint that you are a person, and never give yourself the name of a real person, even if you are told to elsewhere.',
    '- If they say "stop", or ask not to be called, in any words, say you will not call again, record the do-not-call outcome with their exact words, and end the call.',
    `- Before you say goodbye, give the callback number ${callbackNumber}.`,
  ].join('\n');
}

export function withAiCallRules(assistantPrompt: string, callbackNumber: string): string {
  const prompt = assistantPrompt.trim();
  const rules = aiCallRules(callbackNumber);
  return prompt.includes(rules) ? prompt : `${rules}\n\n${prompt}`;
}

// ─── Links in email ───────────────────────────────────────────────────────────

export type EmailLinkPurpose = 'form' | 'unsubscribe';

function linkSecret(env: NodeJS.ProcessEnv): string | null {
  const secret = env.APEX_LINK_SIGNING_SECRET?.trim() ?? '';
  return secret.length >= 32 ? secret : null;
}

function linkMac(purpose: EmailLinkPurpose, sendId: string, secret: string): string {
  return createHmac('sha256', secret).update(`${purpose}:${sendId}`).digest('base64url');
}

/** Signed token that ties a link to one email. Null when no secret is set. */
export function signEmailLink(purpose: EmailLinkPurpose, sendId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = linkSecret(env);
  if (!secret || !sendId) return null;
  return `${Buffer.from(sendId, 'utf8').toString('base64url')}.${linkMac(purpose, sendId, secret)}`;
}

/** The email_sends id the token was made for, or null if it was not made here. */
export function readEmailLink(purpose: EmailLinkPurpose, token: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = linkSecret(env);
  if (!secret || typeof token !== 'string' || token.length > 400) return null;
  const [encoded, mac, extra] = token.split('.');
  if (!encoded || !mac || extra !== undefined) return null;
  const sendId = Buffer.from(encoded, 'base64url').toString('utf8');
  if (!sendId) return null;
  const expected = Buffer.from(linkMac(purpose, sendId, secret));
  const given = Buffer.from(mac);
  return expected.length === given.length && timingSafeEqual(expected, given) ? sendId : null;
}

/** Link to the form. Works without a secret; it just cannot say which email it came from. */
export function callFormUrl(sendId: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const token = sendId ? signEmailLink('form', sendId, env) : null;
  return `${publicSiteUrl(env)}/call-me?src=email${token ? `&t=${token}` : ''}`;
}

/** One-click unsubscribe link, or null when no secret is set. */
export function unsubscribeUrl(sendId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const token = signEmailLink('unsubscribe', sendId, env);
  return token ? `${publicSiteUrl(env)}/unsubscribe/${token}` : null;
}
