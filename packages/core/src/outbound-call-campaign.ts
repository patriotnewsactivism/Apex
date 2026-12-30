// Outbound AI call campaigns for Don Matthews' web-design sales list.
// Pure rules: CSV mapping, calling windows, retry cadence, TCPA landline/consent
// gates, allowed states, AI-disclosure by state, and live-call stage/sentiment.
// Storage and dialing live outside this file. See docs/OUTBOUND_CALL_CAMPAIGNS.md.

import { normalizeNanpPhone } from './ai-call-consent.js';
import {
  declinesEmail,
  extractSpokenEmail,
  followUpEmailAsk,
  followUpEmailConfirm,
} from './campaign-followup-email.js';
import { timezonesForPhone } from './newsroom-calls.js';
import {
  DEFAULT_VOICEMAIL_CALLBACK_NUMBER,
  DEFAULT_VOICEMAIL_EMAIL,
  cleanContactName,
  classifyMachineTranscript,
  extractCallbackDay,
  resolveCallbackTimestamp,
  isHoldRequest,
  isUnintelligibleTranscript,
  plainEnglishWebsiteProblem,
  possessiveName,
  proposeAppointmentSlots,
  referencesOurOutreach,
  spokenEmailAddress,
} from './outbound-call-campaign-helpers.js';

export const OUTBOUND_CAMPAIGN_KIND = 'web_design_outbound';

export const LEAD_CSV_FIELDS = [
  'business_name',
  'industry',
  'what_they_do',
  'city',
  'state',
  'website_url',
  'website_problem',
  'problem_verified_on',
  'main_phone',
  'phone_line_type',
  'business_email',
  'decision_maker_name',
  'decision_maker_title',
  'decision_maker_direct_contact',
  'years_in_business',
  'google_rating',
  'google_reviews',
  'call_opener',
  'sources',
  'notes',
  'consent_recorded',
] as const;

export type LeadCsvField = (typeof LEAD_CSV_FIELDS)[number];

export const US_STATES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
  'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM',
  'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA',
  'WV', 'WI', 'WY',
] as const;

/** All-party / two-party recording-consent states. Default allowed-states list excludes these. */
export const ALL_PARTY_CONSENT_STATES = [
  'CA', 'CT', 'DE', 'FL', 'IL', 'MD', 'MA', 'MI', 'MT', 'NV', 'NH', 'OR', 'PA', 'WA',
] as const;

/** Maine and Colorado require an up-front AI disclosure. This campaign does not volunteer that, so those states are skipped by default. */
export const AI_DISCLOSURE_BLOCKED_STATES = ['ME', 'CO'] as const;

export const PREVIOUS_DEFAULT_ALLOWED_STATES: readonly string[] = US_STATES.filter(
  (state) => !(ALL_PARTY_CONSENT_STATES as readonly string[]).includes(state),
);

export const DEFAULT_ALLOWED_STATES: readonly string[] = PREVIOUS_DEFAULT_ALLOWED_STATES.filter(
  (state) => !(AI_DISCLOSURE_BLOCKED_STATES as readonly string[]).includes(state),
);

export const COLORADO_AI_DISCLOSURE_EFFECTIVE = '2027-01-01';

/** Cartesia voice IDs read from Cartesia's public voice library and Sonic docs
 *  on 2026-12-30. GET https://api.cartesia.ai/voices returned 401 here because
 *  CARTESIA_API_KEY is unset, so the library listing is the source of record. */
export const CARTESIA_ARCHIE_VOICE_ID = 'ef191366-f52f-447a-a398-ed8c0f2943a1';
export const CARTESIA_ARCHIE_VOICE_NAME = 'Archie';
export const CARTESIA_DANIEL_VOICE_ID = '47c38ca4-5f35-497b-b1a3-415245fb35e1';
export const CARTESIA_DANIEL_VOICE_NAME = 'Daniel';
export const CARTESIA_SONIC_MODEL = 'sonic-3.6';

export const CARTESIA_VOICE_PRESETS = [
  { key: 'daniel', name: 'Daniel', tagline: 'Modern Assistant', voiceId: CARTESIA_DANIEL_VOICE_ID, recommended: true },
  { key: 'archie', name: 'Archie', tagline: 'Approachable Mate', voiceId: CARTESIA_ARCHIE_VOICE_ID, recommended: true },
  { key: 'parker', name: 'Parker', tagline: 'Supportive Pal', voiceId: '30894953-bcce-41fe-892c-15ce19c843ff', recommended: true },
  { key: 'jameson', name: 'Jameson', tagline: 'Easygoing Support', voiceId: 'a5136bf9-224c-4d76-b823-52bd5efcffcc', recommended: true },
  { key: 'corey', name: 'Corey', tagline: 'Supportive Buddy', voiceId: '630ed21c-2c5c-41cf-9d82-10a7fd668370', recommended: true },
] as const;

export const CARTESIA_DEFAULT_EMOTION = 'happy';

export const CARTESIA_EMOTIONS = [
  'neutral', 'calm', 'content', 'happy', 'enthusiastic', 'confident', 'curious', 'sympathetic', 'grateful',
] as const;

export const DEFAULT_OFFER_TEXT =
  "Year-end 2026 special, ends midnight Dec 31, 2026: we'll fix or rebuild your site (one-page site $500, small business site $1,500) and waive the $150/month care plan for the first 3 months (a $450 value), covering hosting, updates, security and small edits.";

export const DEFAULT_OFFER_EXPIRES_AT = '2026-12-31T23:59:59-06:00';

export const DEFAULT_SELLER_NAME = 'Don Matthews Design';
export const DEFAULT_CALLBACK_NUMBER = '';
export const PREVIOUS_CALLBACK_NUMBER = '(346) 646-0065';
export const PREVIOUS_SELLER_NAME = 'Don Matthews Web Design';

export const PREVIOUS_SCRIPT_TEMPLATE = [
  '{{opening}}',
  'Hi, is {{decision_maker_name}} available?',
  'I noticed {{website_problem}} on the {{business_name}} website.',
  '{{call_opener}}',
  '{{offer}}',
  'I can book a quick callback with Don, or note a $250 deposit if you want us to start.',
].join(' ');

export const PREVIOUS_VOICEMAIL_TEMPLATE =
  'Hi, this is {{caller_name}} with {{seller_name}} calling for {{decision_maker_name}} at {{business_name}}. We can fix {{website_problem}}. Please call us back. Thank you.';

/** Spoken form of donmatthews.live. Cartesia phonemes force "live" to rhyme with "five". */
export const PORTFOLIO_SPEECH = 'Don Matthews dot <<ˈ|l|aɪ|v>>';

export const DEFAULT_PITCH =
  "I noticed {{website_problem}} on your website. When someone looks you up on their phone and hits that, they bounce, and you lose the trust of a customer who was ready to call. We'd fix it with a clean site that works on a phone and makes it easy to reach you.";

export const DEFAULT_SCRIPT_TEMPLATE = [
  '{{opening}}',
  DEFAULT_PITCH,
  `You can see the work at ${PORTFOLIO_SPEECH}.`,
  '{{offer}}',
  'Would a quick call with Don work, or would a free mockup be more useful?',
].join(' ');

export const PREVIOUS_VOICEMAIL_TEMPLATE_V2 =
  "Hey, it's {{caller_name}} with {{seller_name}}. I was taking a look at {{business_name}}'s website and noticed {{website_problem}}. Give me a call back when you get a sec at {{callback_number}}. Thanks!";

export const DEFAULT_VOICEMAIL_TEMPLATE =
  "Hey, it's {{caller_name}} with {{seller_name}}. I was taking a look at {{business_possessive}} website and noticed {{website_problem}}. Give me a call back at {{callback_number}}, or email me at {{voicemail_email_spoken}}. Thanks!";

export type CallLiveStatus = 'queued' | 'dialing' | 'ringing' | 'connected' | 'voicemail' | 'ended' | 'failed';
export type CallStage =
  | 'opening'
  | 'gatekeeper'
  | 'decision_maker'
  | 'objection'
  | 'interested'
  | 'booking'
  | 'voicemail'
  | 'not_interested'
  | 'callback'
  | 'dnc'
  | 'ended';
export type CallSentiment = 'positive' | 'neutral' | 'negative' | 'unknown';
export type LeadCallStatus =
  | 'pending'
  | 'queued'
  | 'dialing'
  | 'ringing'
  | 'connected'
  | 'voicemail'
  | 'completed'
  | 'retry'
  | 'skipped'
  | 'dnc'
  | 'blocked';

export const DANIEL_FROM_NUMBER = '+18323071234';
export const BLOCKED_CAMPAIGN_FROM_NUMBERS = ['+18329757665', '+13466461352', '+12813065750', '+13466460065'];

export interface SalesRepAgent {
  id: string;
  spokenName: string;
  voiceProvider: 'cartesia' | 'telnyx';
  voiceId: string;
  voiceName: string;
  fromNumber: string;
}

export const DEFAULT_SALES_REPS: SalesRepAgent[] = [
  {
    id: 'RT01',
    spokenName: 'Daniel',
    voiceProvider: 'cartesia',
    voiceId: CARTESIA_DANIEL_VOICE_ID,
    voiceName: CARTESIA_DANIEL_VOICE_NAME,
    fromNumber: DANIEL_FROM_NUMBER,
  },
];

export function formatUsCallerId(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  const local = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (local.length !== 10) return e164;
  return `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}`;
}

export function resolveCampaignFromNumber(config: Pick<CampaignAgentConfig, 'fromNumber' | 'agentId' | 'reps'>): string | null {
  const rep = config.reps?.find((row) => row.id === config.agentId);
  const envNumber = process.env.OUTBOUND_CAMPAIGN_FROM_NUMBER?.trim();
  const raw = (config.fromNumber || rep?.fromNumber || envNumber || DANIEL_FROM_NUMBER).trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  const e164 = digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits.startsWith('1') ? `+${digits}` : raw.startsWith('+') ? raw : null;
  if (!e164 || BLOCKED_CAMPAIGN_FROM_NUMBERS.includes(e164)) return null;
  return e164;
}

export interface CampaignOfferConfig {
  text: string;
  expiresAt: string;
  depositUsd: number;
  callbackWith: string;
  voicemailCallbackNumber?: string;
  voicemailEmail?: string;
}

export interface CampaignAgentConfig {
  agentId: string;
  spokenName: string;
  reps: SalesRepAgent[];
  voiceProvider: 'cartesia' | 'telnyx';
  voiceId: string;
  voiceName: string;
  modelId: string;
  speakingRate: number;
  emotion: string;
  volume: number;
  pauseMs: number;
  interruptionHandling: 'barge_in' | 'wait';
  waitForHello: boolean;
  helloTimeoutMs: number;
  silenceEndpointMs: number;
  bargeInSensitivity: number;
  scriptTemplate: string;
  voicemailTemplate: string;
  callerName: string;
  sellerName: string;
  callbackNumber: string;
  fromNumber: string;
}

export interface CampaignCadenceConfig {
  concurrency: number;
  callsPerHour: number;
  maxAttempts: number;
  retryDifferentDays: boolean;
  retryDifferentTimes: boolean;
  windowStartHour: number;
  windowEndHour: number;
  weekdaysOnly: boolean;
  ringTimeoutSecs: number;
  maxCallSeconds: number;
  endpointSilenceMs: number;
  replyDelayMs: number;
  minSilenceMs: number;
  speakingRate: number;
}

export interface CampaignComplianceConfig {
  guardrailsOn: boolean;
  landlineOnlyUnlessConsent: boolean;
  checkDnc: boolean;
  respectCallingWindows: boolean;
  recordingEnabled: boolean;
  recordingDisclosure: boolean;
  allowedStates: string[];
  /** Per-state override. Missing keys use the statutory default for the call date. */
  aiDisclosureByState: Record<string, boolean>;
}

export interface CampaignFollowUpConfig {
  enabled: boolean;
  postalAddress: string;
  signaturePhone: string;
  emailToCallDelayHours: number;
  emailWindowStartHour: number;
  emailWindowEndHour: number;
  emailPreferredDays: string[];
}

export interface OutboundCampaignConfig {
  agent: CampaignAgentConfig;
  cadence: CampaignCadenceConfig;
  compliance: CampaignComplianceConfig;
  offer: CampaignOfferConfig;
  followUp: CampaignFollowUpConfig;
}

export interface ParsedLeadRow {
  businessName: string;
  industry: string;
  whatTheyDo: string;
  city: string;
  state: string;
  websiteUrl: string;
  websiteProblem: string;
  problemVerifiedOn: string;
  mainPhone: string;
  phoneE164: string | null;
  phoneLineType: string;
  businessEmail: string;
  decisionMakerName: string;
  decisionMakerTitle: string;
  decisionMakerDirectContact: string;
  yearsInBusiness: string;
  googleRating: string;
  googleReviews: string;
  callOpener: string;
  sources: string;
  notes: string;
  consentRecorded: boolean;
}

export interface DialDecision {
  ok: boolean;
  reason: string | null;
  skipStatus: LeadCallStatus | null;
  timezone: string | null;
  aiDisclosure: boolean;
  opening: string;
}

const STATE_TZ: Record<string, string> = {
  AL: 'America/Chicago', AK: 'America/Anchorage', AZ: 'America/Phoenix', AR: 'America/Chicago',
  CA: 'America/Los_Angeles', CO: 'America/Denver', CT: 'America/New_York', DE: 'America/New_York',
  DC: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York', HI: 'Pacific/Honolulu',
  ID: 'America/Boise', IL: 'America/Chicago', IN: 'America/Indiana/Indianapolis', IA: 'America/Chicago',
  KS: 'America/Chicago', KY: 'America/New_York', LA: 'America/Chicago', ME: 'America/New_York',
  MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', MN: 'America/Chicago',
  MS: 'America/Chicago', MO: 'America/Chicago', MT: 'America/Denver', NE: 'America/Chicago',
  NV: 'America/Los_Angeles', NH: 'America/New_York', NJ: 'America/New_York', NM: 'America/Denver',
  NY: 'America/New_York', NC: 'America/New_York', ND: 'America/Chicago', OH: 'America/New_York',
  OK: 'America/Chicago', OR: 'America/Los_Angeles', PA: 'America/New_York', RI: 'America/New_York',
  SC: 'America/New_York', SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago',
  UT: 'America/Denver', VT: 'America/New_York', VA: 'America/New_York', WA: 'America/Los_Angeles',
  WV: 'America/New_York', WI: 'America/Chicago', WY: 'America/Denver',
};

const STATE_NAMES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
  connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY',
  louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN',
  mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV',
  'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
  'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR',
  pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD',
  tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA',
  'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};

export function defaultCampaignConfig(env: NodeJS.ProcessEnv = process.env): OutboundCampaignConfig {
  const seller = env.APEX_SELLER_BRAND?.trim() || env.OUTBOUND_CAMPAIGN_SELLER_NAME?.trim() || DEFAULT_SELLER_NAME;
  return {
    agent: {
      agentId: 'RT01',
      spokenName: 'Daniel',
      reps: DEFAULT_SALES_REPS.map((rep) => ({ ...rep })),
      voiceProvider: 'cartesia',
      voiceId: env.OUTBOUND_CAMPAIGN_VOICE_ID?.trim() || CARTESIA_DANIEL_VOICE_ID,
      voiceName: CARTESIA_DANIEL_VOICE_NAME,
      modelId: env.OUTBOUND_CAMPAIGN_TTS_MODEL?.trim() || CARTESIA_SONIC_MODEL,
      speakingRate: 0.9,
      emotion: CARTESIA_DEFAULT_EMOTION,
      volume: 1,
      pauseMs: 600,
      interruptionHandling: 'barge_in',
      waitForHello: true,
      helloTimeoutMs: 4000,
      silenceEndpointMs: 800,
      bargeInSensitivity: 0.6,
      scriptTemplate: DEFAULT_SCRIPT_TEMPLATE,
      voicemailTemplate: DEFAULT_VOICEMAIL_TEMPLATE,
      callerName: env.OUTBOUND_CAMPAIGN_CALLER_NAME?.trim() || 'Daniel',
      sellerName: seller === PREVIOUS_SELLER_NAME ? DEFAULT_SELLER_NAME : seller,
      callbackNumber: spokenCallbackNumber(env.OUTBOUND_CAMPAIGN_CALLBACK_NUMBER),
      fromNumber: process.env.OUTBOUND_CAMPAIGN_FROM_NUMBER?.trim() || DANIEL_FROM_NUMBER,
    },
    offer: {
      text: DEFAULT_OFFER_TEXT,
      expiresAt: DEFAULT_OFFER_EXPIRES_AT,
      depositUsd: 250,
      callbackWith: 'Don',
      voicemailCallbackNumber: env.OUTBOUND_VOICEMAIL_CALLBACK_NUMBER?.trim() || DEFAULT_VOICEMAIL_CALLBACK_NUMBER,
      voicemailEmail: env.OUTBOUND_VOICEMAIL_EMAIL?.trim() || DEFAULT_VOICEMAIL_EMAIL,
    },
    cadence: {
      concurrency: 1,
      callsPerHour: 20,
      maxAttempts: 3,
      retryDifferentDays: true,
      retryDifferentTimes: true,
      windowStartHour: 9,
      windowEndHour: 17,
      weekdaysOnly: true,
      ringTimeoutSecs: 40,
      maxCallSeconds: 240,
      endpointSilenceMs: 800,
      replyDelayMs: 400,
      minSilenceMs: 2000,
      speakingRate: 0.9,
    },
    compliance: {
      guardrailsOn: true,
      landlineOnlyUnlessConsent: true,
      checkDnc: true,
      respectCallingWindows: true,
      recordingEnabled: true,
      recordingDisclosure: false,
      allowedStates: [...DEFAULT_ALLOWED_STATES],
      aiDisclosureByState: {},
    },
    followUp: {
      enabled: true,
      postalAddress: (env.FOLLOWUP_POSTAL_ADDRESS ?? '').trim(),
      signaturePhone: (env.FOLLOWUP_SIGNATURE_PHONE ?? '(832) 307-1234').trim(),
      emailToCallDelayHours: Number(env.EMAIL_TO_CALL_DELAY_HOURS || 3) || 3,
      emailWindowStartHour: 8,
      emailWindowEndHour: 11,
      emailPreferredDays: ['Tue', 'Wed', 'Thu'],
    },
  };
}

export function spokenWebsiteProblem(problem: string | null | undefined): string {
  return plainEnglishWebsiteProblem(problem);
}

export function spokenCallbackNumber(value: string | null | undefined, fromNumber = DANIEL_FROM_NUMBER): string {
  const raw = (value ?? '').trim();
  if (!raw || raw === PREVIOUS_CALLBACK_NUMBER || raw.replace(/\D/g, '') === '3466460065') {
    return formatUsCallerId(fromNumber || DANIEL_FROM_NUMBER);
  }
  return raw;
}

export function normalizeState(value: string | null | undefined): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if ((US_STATES as readonly string[]).includes(upper)) return upper;
  return STATE_NAMES[raw.toLowerCase()] ?? null;
}

export function timezoneForLead(state: string | null | undefined, phoneE164: string | null | undefined): string | null {
  const code = normalizeState(state ?? '');
  if (code && STATE_TZ[code]) return STATE_TZ[code];
  if (phoneE164) {
    const zones = timezonesForPhone(phoneE164);
    if (zones) return zones.split(',')[0] ?? null;
  }
  return null;
}

export function localClock(at: Date, timeZone: string): { hour: number; weekday: string; day: string } | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(at);
    const hour = Number(parts.find((part) => part.type === 'hour')?.value);
    const weekday = parts.find((part) => part.type === 'weekday')?.value ?? '';
    const year = parts.find((part) => part.type === 'year')?.value ?? '';
    const month = parts.find((part) => part.type === 'month')?.value ?? '';
    const day = parts.find((part) => part.type === 'day')?.value ?? '';
    if (!Number.isInteger(hour) || !weekday || !year) return null;
    return { hour, weekday, day: `${year}-${month}-${day}` };
  } catch {
    return null;
  }
}

export function isWithinCallingWindow(
  at: Date,
  timeZone: string,
  cadence: Pick<CampaignCadenceConfig, 'windowStartHour' | 'windowEndHour' | 'weekdaysOnly'>,
): boolean {
  const clock = localClock(at, timeZone);
  if (!clock) return false;
  if (cadence.weekdaysOnly && (clock.weekday === 'Sat' || clock.weekday === 'Sun')) return false;
  return clock.hour >= cadence.windowStartHour && clock.hour < cadence.windowEndHour;
}

export function callDateInZone(at: Date, timeZone: string): string {
  return localClock(at, timeZone)?.day ?? at.toISOString().slice(0, 10);
}

/** Default AI self-identification: Maine always; Colorado on/after 2027-01-01 in the lead's zone. */
export function defaultAiDisclosureRequired(state: string | null, at: Date, timeZone: string | null): boolean {
  const code = normalizeState(state ?? '');
  if (code === 'ME') return true;
  if (code === 'CO') {
    const day = callDateInZone(at, timeZone || 'America/Denver');
    return day >= COLORADO_AI_DISCLOSURE_EFFECTIVE;
  }
  return false;
}

export function aiDisclosureRequired(
  state: string | null,
  at: Date,
  timeZone: string | null,
  overrides: Record<string, boolean> | undefined,
): boolean {
  const code = normalizeState(state ?? '');
  if (code && overrides && Object.prototype.hasOwnProperty.call(overrides, code)) {
    return Boolean(overrides[code]);
  }
  return defaultAiDisclosureRequired(state, at, timeZone);
}

export function spokenSellerName(config: Pick<CampaignAgentConfig, 'sellerName'>): string {
  const seller = config.sellerName.trim();
  if (!seller || seller === PREVIOUS_SELLER_NAME) return DEFAULT_SELLER_NAME;
  return seller;
}

export function callerOpening(config: CampaignAgentConfig, _discloseAi = false): string {
  const who = config.spokenName?.trim() || config.callerName.trim() || 'Daniel';
  const seller = spokenSellerName(config);
  return `Hey, this is ${who} with ${seller}.`;
}

const HONORIFIC_RE = /^(?:dr|mr|mrs|ms|miss|prof|rev|fr|sr|br|hon|capt|sgt|sir|madam)$/i;
const FULL_TITLE_RE = /^(?:bishop|pastor|reverend|elder|deacon|father|rabbi|imam|minister|apostle|prophet|archbishop|cardinal|monsignor|chaplain|sister|brother|mother|professor|coach|chef|judge|honorable|sheriff|chief|captain|officer)$/i;

function lettersOnly(value: string): string {
  return value.toLowerCase().replace(/[^a-z]/g, '');
}

function editDistance(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i]![0] = i;
  for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length]![b.length]!;
}

/** True when a stored "contact name" is really a fragment of the business name (e.g. "Ang-Ray" from "Art+Ray"). */
export function isBusinessNameFragment(contactName: string | null | undefined, businessName: string | null | undefined): boolean {
  const contact = lettersOnly(contactName ?? '');
  const business = lettersOnly(businessName ?? '');
  if (contact.length < 4 || !business) return false;
  if (!/[-+]/.test(contactName ?? '') && !/[+&]/.test(businessName ?? '')) return false;
  if (business.includes(contact) && /[+&]/.test(businessName ?? '') && /[-+]/.test(contactName ?? '')) return true;
  if (!/[-+]/.test(contactName ?? '')) return false;
  for (let len = Math.max(4, contact.length - 1); len <= contact.length + 1; len++) {
    for (let i = 0; i + len <= business.length; i++) {
      if (editDistance(contact, business.slice(i, i + len)) <= 2) return true;
    }
  }
  return false;
}

export function decisionMakerFirstName(decisionMakerName: string | null | undefined, businessName?: string | null): string {
  if (businessName && isBusinessNameFragment(decisionMakerName, businessName)) return '';
  const name = cleanContactName(decisionMakerName);
  if (!name || /^(?:not\b|unknown\b|none\b|n\/?a$|the owner$)/i.test(name)) return '';
  const parts = name.split(/\s+/).map((p) => cleanContactName(p)).filter(Boolean);
  if (!parts.length) return '';
  const first = parts[0]!;
  // Skip full titles like "Bishop", "Pastor", "Reverend" so Daniel never says "I'm looking for Bishop."
  if (FULL_TITLE_RE.test(first)) {
    const next = parts.slice(1).find((p) => p.length >= 2 && !HONORIFIC_RE.test(p) && !FULL_TITLE_RE.test(p));
    return next ?? '';
  }
  if (HONORIFIC_RE.test(first)) {
    const second = parts[1] ?? '';
    if (second.length < 2 || HONORIFIC_RE.test(second) || FULL_TITLE_RE.test(second)) return '';
    return `${first}. ${second}`;
  }
  if (first.length < 2) return '';
  return first;
}

export const WEBSITE_HANDLER_ASK = "Who up there handles everything in regards to y'all's website?";

const SELF_INTRO_STOP = new Set([
  'hello', 'hi', 'hey', 'yes', 'yeah', 'yep', 'no', 'nope', 'not', 'the', 'our', 'my', 'your',
  'speaking', 'here', 'office', 'service', 'services', 'desk', 'front', 'salon', 'bar', 'pizza',
  'auto', 'body', 'law', 'church', 'flowers', 'bridal', 'motor', 'lock', 'grill', 'cafe', 'shop',
  'store', 'company', 'inc', 'llc', 'pc', 'cooperate', 'corporate', 'good', 'morning', 'afternoon',
  'evening', 'thanks', 'thank', 'calling', 'help', 'you', 'me', 'him', 'her', 'she', 'he', 'they',
  'who', 'what', 'how', 'please', 'hold', 'one', 'second', 'minute', 'moment', 'voicemail',
]);

/**
 * Full "First Last" name for a decision maker (skipping titles/honorifics and single-letter
 * middle initials, e.g. "Daniel J. Dasovick" -> "Daniel Dasovick").
 */
export function decisionMakerFullName(decisionMakerName: string | null | undefined, businessName?: string | null): string {
  if (businessName && isBusinessNameFragment(decisionMakerName, businessName)) return '';
  const name = cleanContactName(decisionMakerName);
  if (!name || /^(?:not\b|unknown\b|none\b|n\/?a$|the owner$)/i.test(name)) return '';
  const parts = name
    .split(/\s+/)
    .map((p) => cleanContactName(p))
    .filter((p) => p.length >= 2 && !HONORIFIC_RE.test(p) && !FULL_TITLE_RE.test(p));
  if (parts.length >= 2) return `${parts[0]} ${parts[parts.length - 1]}`;
  return parts[0] ?? '';
}

/**
 * Extract a person's first name when they introduce themselves in their pickup greeting
 * (e.g. "This is Barry Steele.", "Brent, it's Tony.", "Cooperate, Tony.", "Sarah speaking.").
 */
export function extractSelfIntroName(callerHello: string | null | undefined, businessName?: string | null): string {
  const raw = (callerHello ?? '').trim();
  if (!raw || raw.startsWith('(')) return '';
  const bizTokens = new Set(
    (businessName ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2),
  );
  const patterns: Array<{ re: RegExp; explicit: boolean }> = [
    { re: /\b(?:this\s+is|it['’]s|its|my\s+name\s+is|i['’]m|i\s+am)\s+([A-Z]?[a-z][a-z'’-]{1,})\b/i, explicit: true },
    { re: /\b([A-Z]?[a-z][a-z'’-]{1,})\s+(?:speaking|here)\b/i, explicit: true },
    { re: /^[^,.!?]{2,30},\s*([A-Z][a-z'’-]{1,})[.!?\s]*$/, explicit: false },
  ];
  for (const { re, explicit } of patterns) {
    const m = raw.match(re);
    const candidate = cleanContactName(m?.[1]);
    if (!candidate || candidate.length < 2) continue;
    const lower = candidate.toLowerCase().replace(/[^a-z]/g, '');
    if (!lower || SELF_INTRO_STOP.has(lower)) continue;
    if (!explicit && bizTokens.has(lower)) continue;
    return candidate.charAt(0).toUpperCase() + candidate.slice(1);
  }
  return '';
}

/** Choose the safe contact label to ask for: use full name when the contact shares the caller's first name. */
function contactAskName(decisionMakerName: string | null | undefined, businessName?: string | null, spokenName = 'Daniel'): string {
  const first = decisionMakerFirstName(decisionMakerName, businessName);
  if (!first) return '';
  if (first.toLowerCase() === spokenName.trim().toLowerCase()) {
    const full = decisionMakerFullName(decisionMakerName, businessName);
    if (full.includes(' ')) return full;
    return '';
  }
  return first;
}

export function lookingForLine(decisionMakerName: string | null | undefined, businessName?: string | null, spokenName = 'Daniel'): string {
  const askName = contactAskName(decisionMakerName, businessName, spokenName);
  if (askName) return `Is ${askName} available?`;
  return 'Who handles your website?';
}

export function callerAlreadyNamedSelf(
  callerHello: string | null | undefined,
  decisionMakerName: string | null | undefined,
): boolean {
  const first = decisionMakerFirstName(decisionMakerName);
  if (!first || !callerHello?.trim()) return false;
  const escaped = first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\b`, 'i').test(callerHello);
}

/**
 * Short ~2-second live opener: introduce Daniel and ask for the contact (or who handles
 * the website). The website reason is given only after the person answers, so prospects
 * do not hang up during an 8-9 second monologue.
 */
export function callGreeting(
  config: CampaignAgentConfig,
  discloseAi: boolean,
  decisionMakerName: string | null | undefined,
  websiteProblem?: string | null,
  callerHello?: string | null,
  businessName?: string | null,
): string {
  const who = config.spokenName?.trim() || config.callerName.trim() || 'Daniel';
  const seller = spokenSellerName(config);
  void discloseAi;
  void websiteProblem;
  const first = decisionMakerFirstName(decisionMakerName, businessName);
  if (first && callerAlreadyNamedSelf(callerHello, decisionMakerName)) {
    return `Hi ${first}, this is ${who} with ${seller}. Are you the one who handles the website?`;
  }
  const introName = extractSelfIntroName(callerHello, businessName);
  if (introName) {
    return `Hi ${introName}, this is ${who} with ${seller}. Are you the one who handles the website?`;
  }
  const askName = contactAskName(decisionMakerName, businessName, who);
  if (askName) return `Hi, this is ${who} with ${seller}. Is ${askName} available?`;
  return `Hi, this is ${who} with ${seller}. Who handles your website?`;
}

const FORBIDDEN_OPENER = /\b(is the owner there|is the owner available|i'?m looking for the owner)\b/i;

export function spokenLineIsForbidden(text: string): boolean {
  return FORBIDDEN_OPENER.test(text);
}

export function stripStageDirections(text: string): string {
  return text.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function truthfulAiAnswer(config: CampaignAgentConfig): string {
  return `Yes, I'm an AI assistant with ${spokenSellerName(config)}.`;
}

export function asksIfHumanOrAi(text: string): boolean {
  return /\b(are you (a )?(real )?(person|human|robot|bot|ai)|is this (a )?(real )?(person|human|ai|robot)|am i talking to (a )?(human|person|ai|robot)|are you an? ai)\b/i.test(text);
}

export function isLandlineType(value: string | null | undefined): boolean {
  const raw = (value ?? '').trim().toLowerCase();
  return raw === 'landline' || raw === 'business landline' || raw === 'business_landline' || raw === 'fixed' || raw === 'fixed line';
}

export function isMobileType(value: string | null | undefined): boolean {
  const raw = (value ?? '').trim().toLowerCase();
  return raw === 'mobile' || raw === 'cell' || raw === 'cellphone' || raw === 'wireless' || raw === 'voip mobile';
}

export function truthyFlag(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  const raw = String(value ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'y' || raw === 'consented';
}

export function parseCampaignCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ',') {
      row.push(cell.trim());
      cell = '';
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      row.push(cell.trim());
      cell = '';
      if (row.some((value) => value.length > 0)) rows.push(row);
      row = [];
      continue;
    }
    cell += ch;
  }
  row.push(cell.trim());
  if (row.some((value) => value.length > 0)) rows.push(row);
  return rows;
}

export function suggestColumnMapping(headers: string[]): Record<LeadCsvField, string | null> {
  const normalized = headers.map((header) => header.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const mapping = {} as Record<LeadCsvField, string | null>;
  for (const field of LEAD_CSV_FIELDS) {
    const index = normalized.indexOf(field);
    mapping[field] = index >= 0 ? headers[index]! : null;
  }
  if (!mapping.main_phone) {
    const phoneIndex = normalized.findIndex((header) => header === 'phone' || header === 'phone_number' || header === 'business_phone');
    if (phoneIndex >= 0) mapping.main_phone = headers[phoneIndex]!;
  }
  return mapping;
}

function cell(row: Record<string, string>, mapping: Record<string, string | null | undefined>, field: LeadCsvField): string {
  const header = mapping[field];
  if (!header) return '';
  return (row[header] ?? '').trim();
}

export function mapLeadRow(row: Record<string, string>, mapping: Record<string, string | null | undefined>): ParsedLeadRow {
  const mainPhone = cell(row, mapping, 'main_phone');
  return {
    businessName: cell(row, mapping, 'business_name'),
    industry: cell(row, mapping, 'industry'),
    whatTheyDo: cell(row, mapping, 'what_they_do'),
    city: cell(row, mapping, 'city'),
    state: normalizeState(cell(row, mapping, 'state')) ?? cell(row, mapping, 'state'),
    websiteUrl: cell(row, mapping, 'website_url'),
    websiteProblem: cell(row, mapping, 'website_problem'),
    problemVerifiedOn: cell(row, mapping, 'problem_verified_on'),
    mainPhone,
    phoneE164: normalizeNanpPhone(mainPhone),
    phoneLineType: cell(row, mapping, 'phone_line_type'),
    businessEmail: cell(row, mapping, 'business_email'),
    decisionMakerName: cell(row, mapping, 'decision_maker_name'),
    decisionMakerTitle: cell(row, mapping, 'decision_maker_title'),
    decisionMakerDirectContact: cell(row, mapping, 'decision_maker_direct_contact'),
    yearsInBusiness: cell(row, mapping, 'years_in_business'),
    googleRating: cell(row, mapping, 'google_rating'),
    googleReviews: cell(row, mapping, 'google_reviews'),
    callOpener: cell(row, mapping, 'call_opener'),
    sources: cell(row, mapping, 'sources'),
    notes: cell(row, mapping, 'notes'),
    consentRecorded: truthyFlag(cell(row, mapping, 'consent_recorded')),
  };
}

export function csvRowsToObjects(rows: string[][]): { headers: string[]; records: Record<string, string>[] } {
  if (rows.length === 0) return { headers: [], records: [] };
  const headers = rows[0]!.map((header) => header.trim());
  const records = rows.slice(1).map((values) => {
    const record: Record<string, string> = {};
    headers.forEach((header, index) => {
      record[header] = values[index] ?? '';
    });
    return record;
  });
  return { headers, records };
}

export function dedupeLeadsByPhone(leads: ParsedLeadRow[]): { kept: ParsedLeadRow[]; duplicates: ParsedLeadRow[]; invalid: ParsedLeadRow[] } {
  const seen = new Set<string>();
  const kept: ParsedLeadRow[] = [];
  const duplicates: ParsedLeadRow[] = [];
  const invalid: ParsedLeadRow[] = [];
  for (const lead of leads) {
    if (!lead.phoneE164 || !lead.businessName) {
      invalid.push(lead);
      continue;
    }
    if (seen.has(lead.phoneE164)) {
      duplicates.push(lead);
      continue;
    }
    seen.add(lead.phoneE164);
    kept.push(lead);
  }
  return { kept, duplicates, invalid };
}

export function renderCampaignTemplate(template: string, vars: Record<string, string>): string {
  const rendered = template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key: string) => vars[key] ?? '');
  return rendered.replace(/([A-Za-z0-9]s)'s\b/g, "$1'");
}

export function leadTemplateVars(
  lead: Pick<ParsedLeadRow, 'decisionMakerName' | 'businessName' | 'websiteProblem' | 'callOpener' | 'decisionMakerTitle' | 'city' | 'state' | 'whatTheyDo'>,
  config: CampaignAgentConfig,
  opening: string,
  offer?: CampaignOfferConfig,
): Record<string, string> {
  const vmEmail = (offer?.voicemailEmail ?? DEFAULT_VOICEMAIL_EMAIL).trim() || DEFAULT_VOICEMAIL_EMAIL;
  const vmCallback = spokenCallbackNumber(
    offer?.voicemailCallbackNumber || config.callbackNumber || DEFAULT_VOICEMAIL_CALLBACK_NUMBER,
    config.fromNumber || DANIEL_FROM_NUMBER,
  );
  return {
    opening,
    decision_maker_name: cleanContactName(lead.decisionMakerName),
    decision_maker_title: lead.decisionMakerTitle || '',
    business_name: lead.businessName,
    business_possessive: possessiveName(lead.businessName),
    website_problem: spokenWebsiteProblem(lead.websiteProblem),
    call_opener: stripStageDirections(lead.callOpener || ''),
    city: lead.city || '',
    state: lead.state || '',
    what_they_do: lead.whatTheyDo || '',
    caller_name: config.spokenName || config.callerName,
    seller_name: spokenSellerName(config),
    callback_number: vmCallback,
    voicemail_email: vmEmail,
    voicemail_email_spoken: spokenEmailAddress(vmEmail),
    offer: '',
  };
}

export function offerIsActive(offer: CampaignOfferConfig | undefined, at: Date): boolean {
  if (!offer?.text?.trim() || !offer.expiresAt) return false;
  const expires = Date.parse(offer.expiresAt);
  return Number.isFinite(expires) && at.getTime() <= expires;
}

export function offerUrgencyLine(offer: CampaignOfferConfig, at: Date): string {
  const expires = Date.parse(offer.expiresAt);
  const hoursLeft = (expires - at.getTime()) / 3_600_000;
  if (hoursLeft <= 48) return 'These are the last two days of the year, so this special ends at midnight on December 31.';
  if (hoursLeft <= 24 * 7) return 'This year-end special ends at midnight on December 31.';
  return '';
}

export const FIXED_YEAR_END_SPECIAL_SPEECH =
  'Right now through December 31, a one-page site is $500, and our optional $150 a month maintenance plan is free for your first three months — a $450 value.';

export function activeOfferSpeech(config: OutboundCampaignConfig, at: Date): string {
  if (!offerIsActive(config.offer, at)) return '';
  if (config.offer.text.trim() === DEFAULT_OFFER_TEXT) {
    return FIXED_YEAR_END_SPECIAL_SPEECH;
  }
  return config.offer.text.trim();
}

export function buildCallScript(lead: ParsedLeadRow, config: OutboundCampaignConfig, at: Date, callerHello?: string | null): { opening: string; script: string; aiDisclosure: boolean; timezone: string | null } {
  const timezone = timezoneForLead(lead.state, lead.phoneE164);
  const opening = stripStageDirections(callGreeting(config.agent, false, lead.decisionMakerName, lead.websiteProblem, callerHello, lead.businessName));
  const vars = leadTemplateVars(lead, config.agent, opening, config.offer);
  vars.offer = activeOfferSpeech(config, at);
  const script = renderCampaignTemplate(config.agent.scriptTemplate, vars).replace(/\s+/g, ' ').trim();
  return { opening, script, aiDisclosure: false, timezone };
}

export function stateAllowed(state: string | null | undefined, allowedStates: string[]): boolean {
  const code = normalizeState(state ?? '');
  if (!code) return false;
  return allowedStates.map((value) => normalizeState(value) ?? value.toUpperCase()).includes(code);
}

export function decideDial(input: {
  lead: ParsedLeadRow & { consentRecorded?: boolean; phoneLineType: string; state: string };
  config: OutboundCampaignConfig;
  at: Date;
  dncHit: boolean;
  attempts: number;
  lastAttemptAt: Date | null;
  lastAttemptLocalDay: string | null;
  lastAttemptLocalHour: number | null;
}): DialDecision {
  const { lead, config, at } = input;
  const timezone = timezoneForLead(lead.state, lead.phoneE164);
  const built = buildCallScript(lead, config, at);
  const fail = (reason: string, skipStatus: LeadCallStatus): DialDecision => ({
    ok: false, reason, skipStatus, timezone, aiDisclosure: built.aiDisclosure, opening: built.opening,
  });

  if (!lead.phoneE164) return fail('Lead has no usable US phone number.', 'blocked');
  if (config.compliance.guardrailsOn && config.compliance.checkDnc && input.dncHit) {
    return fail('Number is on a Do Not Call list.', 'dnc');
  }
  if (config.compliance.guardrailsOn && !stateAllowed(lead.state, config.compliance.allowedStates)) {
    const code = normalizeState(lead.state) ?? lead.state ?? 'unknown';
    if ((AI_DISCLOSURE_BLOCKED_STATES as readonly string[]).includes(code)) {
      return fail('skipped: state AI-disclosure law', 'skipped');
    }
    return fail(`Lead state ${code} is not in the allowed-states list.`, 'skipped');
  }
  if (config.compliance.guardrailsOn && config.compliance.landlineOnlyUnlessConsent) {
    const consented = Boolean(lead.consentRecorded);
    if (!consented && !isLandlineType(lead.phoneLineType)) {
      return fail('AI calls go only to business landlines unless the lead has a recorded consent flag.', 'blocked');
    }
  }
  if (input.attempts >= config.cadence.maxAttempts) {
    return fail(`Already reached ${config.cadence.maxAttempts} attempts.`, 'completed');
  }
  if (config.compliance.guardrailsOn && config.compliance.respectCallingWindows) {
    if (!timezone) return fail('Could not determine the lead local time zone.', 'blocked');
    if (!isWithinCallingWindow(at, timezone, config.cadence)) {
      return fail('Outside the lead local calling window.', 'retry');
    }
  }
  if (input.attempts > 0 && input.lastAttemptAt) {
    const clock = timezone ? localClock(at, timezone) : null;
    if (config.cadence.retryDifferentDays && clock && input.lastAttemptLocalDay === clock.day) {
      return fail('Retry waits for a different local day.', 'retry');
    }
    if (config.cadence.retryDifferentTimes && clock && input.lastAttemptLocalHour === clock.hour) {
      return fail('Retry waits for a different local hour.', 'retry');
    }
  }
  return { ok: true, reason: null, skipStatus: null, timezone, aiDisclosure: built.aiDisclosure, opening: built.opening };
}

export function detectDncPhrase(text: string): boolean {
  return /\b(do not call|don't call|dont call|stop calling|remove me|take me off|unsubscribe|not interested in (any )?calls)\b/i.test(text)
    || /^\s*stop\s*[.!]?\s*$/i.test(text);
}

export function looksLikeWrongContact(text: string): boolean {
  return /\b(not the right (person|contact)|wrong (person|number|contact)|i('m| am) not|this is not|isn't (here|available)|is not (here|available)|not available|no longer (here|works)|doesn'?t work here|don'?t know (him|her|them)|you('ve| have) the wrong|not (him|her|them)|she'?s not|he'?s not|not here|in a meeting|front desk)\b/i.test(text);
}

export function confirmsDecisionMaker(text: string, decisionMakerName: string | null | undefined): boolean {
  if (looksLikeWrongContact(text)) return false;
  const value = text.toLowerCase();
  if (/\b(speaking|that'?s me|it'?s me|this is (she|he|me)|i am (?:the owner|him|her|he|she)|i'?m the owner|yes,? (?:this is|speaking|that'?s me)|(?:yeah|yep),? that'?s me|you('ve| have) got (him|her|me)|you(?:'re| are) talking to (?:him|her|me))\b/.test(value)) return true;
  const name = (decisionMakerName ?? '').trim().toLowerCase();
  if (!name || name === 'the owner') return false;
  const parts = name.split(/\s+/).filter((part) => part.length > 1);
  const first = parts[0];
  if (!first) return false;
  const escaped = first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b(this is|i am|i'm|it's|it is)\\s+${escaped}\\b`).test(value);
}

export function looksLikeIvrOrAi(text: string): boolean {
  const kind = classifyMachineTranscript(text);
  return kind === 'ivr_dtmf' || kind === 'ivr_no_dtmf';
}

export function detectStage(text: string, current: CallStage = 'opening'): CallStage {
  const value = text.toLowerCase();
  if (detectDncPhrase(text)) return 'dnc';
  if (looksLikeIvrOrAi(text) || /\b(voicemail|leave a message|after the tone|mailbox)\b/.test(value)) return 'voicemail';
  if (/\b(not interested|no thanks|don't need|do not need)\b/.test(value)) return 'not_interested';
  if (looksLikeWrongContact(text)) return 'gatekeeper';
  if (/\b(call (me )?back|try (me )?later|another time)\b/.test(value)) return 'callback';
  if (/\b(book|schedule|calendar|tomorrow|quote|send (me )?a quote)\b/.test(value)) return 'booking';
  if (/\b(deposit|two fifty|250|start (the|this) (job|work)|let's do it|lets do it)\b/.test(value)) return 'interested';
  if (/\b(interested|sounds good|tell me more|how much|pricing)\b/.test(value)) return 'interested';
  if (/\b(too expensive|too much|no way|can'?t afford|out of (?:my |our )?budget|no budget|tight budget|don'?t have (?:the )?(?:money|budget)|already have|who is this)\b/.test(value)) return 'objection';
  if (confirmsDecisionMaker(text, null) && current !== 'gatekeeper') return 'decision_maker';
  if (/\b(who('s| is) calling|hold on)\b/.test(value)) return 'gatekeeper';
  return current;
}

const FAREWELL_UTTERANCE_RE = /^\s*(?:ok(?:ay)?[,.]?\s*)?(?:well[,.]?\s*)?(?:all\s+right[,.]?\s*)?(?:thanks?(?:\s+(?:so\s+much|a\s+lot|you(?:\s+(?:so\s+much|very\s+much))?))?|thank\s+you(?:\s+(?:so\s+much|very\s+much))?|bye(?:\s+bye)?|goodbye|good\s+bye|have\s+a\s+(?:good|great|nice)\s+(?:day|one|rest\s+of\s+your\s+day)|take\s+care|see\s+ya|talk\s+to\s+you\s+later)(?:[,\s]+(?:thanks?|thank\s+you|bye|goodbye|have\s+a\s+(?:good|great|nice)\s+(?:day|one)|take\s+care|daniel))?[.!\s]*$/i;

export function isFarewellUtterance(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  if (!t || t.includes('?')) return false;
  return FAREWELL_UTTERANCE_RE.test(t);
}

export function isClosingAgentReply(text: string | null | undefined): boolean {
  const t = (text ?? '').trim();
  if (!t || t.includes('?')) return false;
  return /\b(goodbye|good bye|have a (?:good|great|nice) (?:day|one)|take care|thanks for your time|talk soon)\b/i.test(t);
}

export function detectSentiment(text: string): CallSentiment {
  const value = text.toLowerCase();
  if (!value.trim()) return 'unknown';
  if (/\b(great|interested|sounds good|yes|please|thanks|thank you|perfect)\b/.test(value)) return 'positive';
  if (/\b(no|stop|don't|do not|not interested|annoyed|busy|remove)\b/.test(value)) return 'negative';
  return 'neutral';
}

const WEBSITE_NAME_ASK = "Gotcha. What's their name?";
const CALLBACK_DETAILS_ASK = "What's the best time to call back, and is there a number or email I should use?";
const NEXT_STEP_ASK = 'Would a quick call with Don work, or would a free mockup be more useful?';
const SOCIAL_LATER = 'We also help with your social media and overall online presence.';

function agentTurnCount(transcript: string): number {
  return transcript.split('\n').filter((line) => line.startsWith('Agent:')).length;
}

function pitchAlreadySpoken(transcript: string): boolean {
  return /\b(attractive online presence|i noticed|year-end 2026 special|one-page site is \$500)\b/i.test(transcript);
}

function websiteHandlerAsked(transcript: string): boolean {
  return /handles everything in regards to y'all's website/i.test(transcript);
}

function websiteNameAsked(transcript: string): boolean {
  return /what's their name/i.test(transcript);
}

function websiteRoleAsked(transcript: string): boolean {
  return /role, or a good time/i.test(transcript);
}

function transferAsked(transcript: string): boolean {
  return /role, or a good time/i.test(transcript);
}

function callbackAlreadyAsked(transcript: string): boolean {
  return /best time to call back/i.test(transcript);
}

function handlesOnlinePresence(text: string): boolean {
  return /\b(i do|i handle|that'?s me|that is me|i take care of|i'?m the one|i am the one|i handle the website)\b/i.test(text);
}

const NAME_STOP = new Set([
  'the', 'a', 'an', 'our', 'your', 'my', 'me', 'us', 'him', 'her', 'them', 'website', 'site',
  'owner', 'manager', 'boss', 'sir', 'maam', 'man', 'dude', 'folks', 'guys', 'yall',
  'yes', 'yeah', 'yep', 'yup', 'no', 'nope', 'nah', 'ok', 'okay', 'alright', 'sure', 'right',
  'i', 'we', 'they', 'he', 'she', 'it', 'this', 'that', 'these', 'those',
  'who', 'what', 'where', 'when', 'why', 'how', 'which', 'nobody', 'someone', 'anyone', 'anybody', 'everyone', 'none', 'nothing',
  'so', 'well', 'um', 'uh', 'ah', 'oh', 'hm', 'hmm', 'huh', 'hey', 'hi', 'hello',
  'actually', 'just', 'not', 'only', 'also', 'too', 'very', 'really', 'pretty', 'maybe', 'probably',
  'call', 'over', 'at', 'in', 'on', 'of', 'to', 'for', 'with', 'from', 'by', 'about', 'up', 'down', 'out', 'off',
  'here', 'there', 'please', 'thanks', 'thank', 'sorry', 'hold', 'wait', 'good', 'great', 'fine', 'busy',
  'later', 'today', 'tomorrow', 'now', 'then', 'still', 'already', 'and', 'or', 'but', 'if', 'because', 'cause', 'like',
  'is', 'are', 'was', 'were', 'be', 'been', 'have', 'has', 'had', 'do', 'does', 'did', 'can', 'could', 'would', 'should', 'will',
  'dont', 'cant', 'wont', 'im', 'its', 'thats', 'theres', 'heres', 'were', 'theyre',
  'daniel', 'don',
]);

export function extractWebsiteContact(text: string): { name: string; role: string | null; bestTime: string | null } | null {
  const roleMatch = text.match(/\b(office manager|owner|manager|webmaster|receptionist|assistant|marketing)\b/i);
  const timeMatch = text.match(/\b((?:tomorrow|today|monday|tuesday|wednesday|thursday|friday|morning|afternoon|evening)[^.]{0,40})/i);
  const patterns = [
    /\b(?:name is|this is|that'?s|talk to|ask for|you want|it'?s)\s+([A-Za-z][A-Za-z'’-]{1,}(?:\s+[A-Za-z][A-Za-z'’-]{1,})?)/i,
    /\b([A-Za-z][A-Za-z'’-]{1,})\s+(?:handles|does|takes care of)\b/i,
    /^([A-Za-z][A-Za-z'’-]{1,}(?:\s+[A-Za-z][A-Za-z'’-]{1,})?)(?:\s*[,.]|\s+(?:here|speaking))?$/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    const raw = cleanContactName(match?.[1]);
    if (!raw) continue;
    const words = raw.split(/\s+/).map((w) => cleanContactName(w)).filter(Boolean);
    if (!words.length) continue;
    const firstKey = words[0]!.toLowerCase().replace(/[^a-z]/g, '');
    if (firstKey.length < 2 || NAME_STOP.has(firstKey)) continue;
    if (words.every((w) => NAME_STOP.has(w.toLowerCase().replace(/[^a-z]/g, '')))) continue;
    const name = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    return { name, role: roleMatch?.[1] ?? null, bestTime: timeMatch?.[1]?.trim() ?? null };
  }
  if (roleMatch || timeMatch) return { name: '', role: roleMatch?.[1] ?? null, bestTime: timeMatch?.[1]?.trim() ?? null };
  return null;
}

export function websiteContactNote(name: string, role: string | null | undefined, at: Date): string {
  const day = at.toISOString().slice(0, 10);
  const roleBit = role?.trim() ? ` (${role.trim()})` : '';
  return `Website contact: ${name}${roleBit}, captured on call ${day}`;
}

function saysYes(text: string): boolean {
  return /^\s*(yes|yeah|yep|sure|i can|hold on)\b/i.test(text);
}

function saysNo(text: string): boolean {
  return /\b(no|nope|nobody|no one|not really)\b/i.test(text);
}

function rapportQuestion(lead: ParsedLeadRow): string {
  const what = lead.whatTheyDo?.trim();
  if (what) return `So you're doing ${what}. How are people finding you these days?`;
  return `How are people finding ${lead.businessName} these days?`;
}

function rapportAsked(transcript: string): boolean {
  return /how are people finding you/i.test(transcript);
}

export function portfolioExamples(lead: Pick<ParsedLeadRow, 'industry' | 'whatTheyDo' | 'businessName'>): string {
  const hay = `${lead.industry} ${lead.whatTheyDo} ${lead.businessName}`.toLowerCase();
  if (/\b(news|press|media|publish|journal|newspaper)\b/.test(hay)) {
    return 'One example is Hudson County Truth, a local news site. We gave it a sharper, modern brand and logo. We also built We The People News.';
  }
  if (/\b(nonprofit|non-profit|donat|charity|church|foundation)\b/.test(hay)) {
    return 'One example is Give-A-Gallon, a full donation platform we built.';
  }
  if (/\b(bot|software|saas|automation|technology)\b/.test(hay)) {
    return 'One example is BuildMyBot, where we build AI bots for businesses.';
  }
  return 'One example is Hudson County Truth, a local news site. We gave it a sharper, modern brand and logo.';
}

function pitchReply(input: { lead: ParsedLeadRow; config: OutboundCampaignConfig; at: Date; reaction?: string }): string {
  const problem = input.lead.websiteProblem || 'a problem on the site';
  const pitch = DEFAULT_PITCH.replace('{{website_problem}}', problem);
  const offer = activeOfferSpeech(input.config, input.at);
  const reaction = input.reaction?.trim() ? `${input.reaction.trim()} ` : '';
  return `${reaction}${pitch} ${portfolioExamples(input.lead)} You can see the work at ${PORTFOLIO_SPEECH}. ${offer} ${NEXT_STEP_ASK}`.replace(/\s+/g, ' ').trim();
}

function continueAfterAiAnswer(input: {
  transcript: string;
  stage: CallStage;
  lead: ParsedLeadRow;
  config: OutboundCampaignConfig;
  at: Date;
}): string {
  const answer = truthfulAiAnswer(input.config.agent);
  if (pitchAlreadySpoken(input.transcript)) return `${answer} ${NEXT_STEP_ASK}`;
  if (input.stage === 'decision_maker' || input.stage === 'interested' || input.stage === 'booking' || rapportAsked(input.transcript)) {
    if (!rapportAsked(input.transcript)) return `${answer} ${rapportQuestion(input.lead)}`;
    return `${answer} ${pitchReply({ lead: input.lead, config: input.config, at: input.at })}`;
  }
  if (decisionMakerFirstName(input.lead.decisionMakerName, input.lead.businessName) && !websiteHandlerAsked(input.transcript)) {
    return `${answer} ${lookingForLine(input.lead.decisionMakerName)}`;
  }
  return `${answer} ${WEBSITE_HANDLER_ASK}`;
}

export interface ConversationTurn {
  reply: string;
  stage: CallStage;
  hangup: boolean;
  outcome: string | null;
  websiteContact?: { name: string; role: string | null; bestTime: string | null } | null;
  capturedEmail?: string | null;
  emailDeclined?: boolean;
  callbackAt?: string | null;
}

export function isUnavailableContactUtterance(text: string): boolean {
  return /\b(not available|unavailable|isn'?t available|is not available|not here|isn'?t here|is not here|isnt here|not in(?:\s+(?:today|right now|at the moment))?|isn'?t in|is not in|out of the office|out right now|stepped out|away from|in a meeting|busy right now|on another call|not around|off today|gone for the day|call over|other location|another number|try calling)\b/i.test(text);
}

export function isClarificationOrPurposeQuestion(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return /^\s*what\??\s*$/i.test(t)
    || /\b(what(?:'d| did) you say|what do you want|what are you (?:gonna|going to) do|what are you calling (?:about|for)|what is this (?:about|regarding)|what'?s this (?:about|regarding)|who is this|come again|say that again|pardon\??|excuse me\??)\b/i.test(t);
}

export function nextConversationTurn(input: {
  transcript: string;
  lastUtterance: string;
  stage: CallStage;
  lead: ParsedLeadRow;
  config: OutboundCampaignConfig;
  opening: string;
  at?: Date;
  elapsedMs?: number;
  introEmailSent?: boolean;
  isInbound?: boolean;
}): ConversationTurn {
  const utterance = input.lastUtterance.trim();
  const at = input.at ?? new Date();
  const closeAsk = NEXT_STEP_ASK;
  const name = input.lead.decisionMakerName?.trim() || '';
  const maxMs = (input.config.cadence.maxCallSeconds || 240) * 1000;
  const wrap = (outcome: string, reply = 'Thanks for your time. Have a good day.') => ({
    reply, stage: 'ended' as const, hangup: true, outcome,
  });

  if ((input.elapsedMs ?? 0) >= maxMs) {
    return wrap('max_duration', 'I need to let you go. Thanks for your time. Goodbye.');
  }
  if (agentTurnCount(input.transcript) >= 14) {
    return wrap('loop_ended', 'I do not want to keep you. Thanks for your time. Goodbye.');
  }
  if (isUnintelligibleTranscript(utterance)) {
    return {
      reply: "Sorry, you broke up on me — what was that?",
      stage: input.stage,
      hangup: false,
      outcome: null,
    };
  }
  if (isFarewellUtterance(utterance) && agentTurnCount(input.transcript) >= 2) {
    return wrap(input.stage === 'booking' ? 'appointment_set' : 'no_decision', 'Thanks so much, have a great day. Goodbye.');
  }
  if (/\b(new (?:web)?site|website going up|rebuilding|redesigning|redesign|building a (?:new )?(?:web)?site|working on a (?:new )?(?:web)?site|having (?:a|our) (?:new )?(?:web)?site (?:built|made|done))\b/i.test(utterance) && !/when is the new site going live/i.test(input.transcript)) {
    return {
      reply: "Oh nice! When is the new site going live?",
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  if (asksIfHumanOrAi(utterance)) {
    return {
      reply: continueAfterAiAnswer({ transcript: input.transcript, stage: input.stage, lead: input.lead, config: input.config, at }),
      stage: input.stage,
      hangup: false,
      outcome: null,
    };
  }
  if (detectDncPhrase(utterance)) {
    return {
      reply: `Understood. We will not call ${input.lead.businessName} again. Goodbye.`,
      stage: 'dnc',
      hangup: true,
      outcome: 'dnc',
    };
  }
  if (isHoldRequest(utterance)) {
    return {
      reply: 'Sure, no problem.',
      stage: input.stage,
      hangup: false,
      outcome: null,
    };
  }
  if (looksLikeIvrOrAi(utterance)) {
    return wrap('ivr', 'Sorry to bother you. I will try another time. Goodbye.');
  }
  if (detectStage(utterance, input.stage) === 'voicemail' && isMachineGreeting(utterance) && input.stage === 'voicemail') {
    const vars = leadTemplateVars(input.lead, input.config.agent, input.opening);
    return {
      reply: renderCampaignTemplate(input.config.agent.voicemailTemplate, vars),
      stage: 'voicemail',
      hangup: true,
      outcome: 'voicemail',
    };
  }

  const stage = detectStage(utterance, input.stage);
  const inboundOrOutreachRef = Boolean(input.isInbound) || referencesOurOutreach(utterance);
  const confirmedOwner = inboundOrOutreachRef || confirmsDecisionMaker(utterance, input.lead.decisionMakerName);
  const isUnmatchedInbound = Boolean(input.isInbound) && (!input.lead.businessName?.trim() || /^(inbound caller|unknown caller|unknown)$/i.test(input.lead.businessName.trim()));
  if (isUnmatchedInbound && referencesOurOutreach(utterance) && !/which business|what business|what was it about/i.test(input.transcript)) {
    return {
      reply: "Oh awesome, glad you reached out! Which business are you calling from, and what was the email about so I can pull up your details?",
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  if (inboundOrOutreachRef && !isUnmatchedInbound && !/2027|internet and on their phone|i noticed/i.test(input.transcript)) {
    const problem = spokenWebsiteProblem(input.lead.websiteProblem);
    return {
      reply: `Oh awesome, glad you got that! Don's worked with businesses all over the country on high-end websites and web apps. I noticed ${problem}, and would love to see if you'd be interested in getting that fixed up for 2027 so customers find you on the internet and on their phone?`,
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  const captured = (websiteHandlerAsked(input.transcript) || websiteNameAsked(input.transcript) || websiteRoleAsked(input.transcript))
    ? extractWebsiteContact(utterance)
    : null;
  const onlineHandler = websiteHandlerAsked(input.transcript) && (handlesOnlinePresence(utterance) || Boolean(captured?.name));
  const namedRole = utterance.match(/\b(?:he|she|they)(?:'s|’s| is| are)\s+(?:the\s+)?(owner|manager|boss)\b|\bthe\s+(owner|manager)\b/i);
  if (namedRole && !/best time or number to reach/i.test(input.transcript)) {
    const role = (namedRole[1] || namedRole[2] || 'owner').toLowerCase();
    return {
      reply: `Oh nice! What's the ${role}'s name, and what's the best time or number to reach them?`,
      stage: 'gatekeeper',
      hangup: false,
      outcome: null,
    };
  }
  const mentionedDay = extractCallbackDay(utterance);
  const alreadyAskedCallbackTime = callbackAlreadyAsked(input.transcript)
    || /what time (?:on |suits |would be best)|convenient time to call|(?:good|best) time (?:or number )?to (?:reach|call)|best number or time to reach/i.test(input.transcript);
  if (stage === 'callback' || (mentionedDay && alreadyAskedCallbackTime)) {
    const savedDay = mentionedDay || extractCallbackDay(input.transcript);
    if (alreadyAskedCallbackTime) {
      const tz = timezoneForLead(input.lead.state, input.lead.phoneE164) || 'America/Chicago';
      const resolved = resolveCallbackTimestamp(utterance, at, tz) || resolveCallbackTimestamp(input.transcript, at, tz);
      const spokenWhen = resolved?.spoken || savedDay;
      const closing = spokenWhen
        ? `Got it, I'll give them a call back ${spokenWhen}. Thanks for your time, have a great day!`
        : 'Thanks. I’ll pass that along. Have a good day.';
      return { ...wrap('callback_requested', closing), ...(resolved ? { callbackAt: resolved.iso } : savedDay ? { callbackAt: savedDay } : {}) };
    }
    return {
      reply: savedDay ? `${savedDay} works. What time on ${savedDay} is usually best?` : CALLBACK_DETAILS_ASK,
      stage: 'callback',
      hangup: false,
      outcome: 'callback_requested',
      ...(savedDay ? { callbackAt: savedDay } : {}),
    };
  }
  if (isClarificationOrPurposeQuestion(utterance) && !confirmedOwner) {
    const problem = spokenWebsiteProblem(input.lead.websiteProblem);
    const plainReason = `I build websites for local businesses and noticed ${problem}. Who handles that for you?`;
    if (!/build websites for local businesses/i.test(input.transcript)) {
      return { reply: plainReason, stage: 'gatekeeper', hangup: false, outcome: null };
    }
    return {
      reply: `Sorry about that — I'm calling from ${spokenSellerName(input.config.agent)} because ${problem}. Are you the right person for that, or should I ask for someone else?`,
      stage: 'gatekeeper',
      hangup: false,
      outcome: null,
    };
  }
  if (isUnavailableContactUtterance(utterance) && !alreadyAskedCallbackTime) {
    const relMatch = utterance.match(/\bmy\s+(daughter|son|wife|husband|partner|brother|sister|dad|mom|manager|boss)\b/i);
    if (relMatch) {
      return {
        reply: `Gotcha — what's the best time or number to reach your ${relMatch[1]!.toLowerCase()}?`,
        stage: 'callback',
        hangup: false,
        outcome: 'callback_requested',
      };
    }
    return {
      reply: "Gotcha — what's the best time or number to reach them?",
      stage: 'callback',
      hangup: false,
      outcome: 'callback_requested',
    };
  }
  const wrongContact = !confirmedOwner && !onlineHandler && (looksLikeWrongContact(utterance) || input.stage === 'gatekeeper' || stage === 'gatekeeper');
  if (wrongContact || (websiteHandlerAsked(input.transcript) && !confirmedOwner && input.stage !== 'decision_maker' && !rapportAsked(input.transcript) && !onlineHandler && !websiteNameAsked(input.transcript))) {
    if (callbackAlreadyAsked(input.transcript) || (websiteRoleAsked(input.transcript) && captured?.name)) {
      return { ...wrap('wrong_contact', 'Thanks, that helps. I’ll follow up from there. Have a good day.'), websiteContact: captured?.name ? captured : null };
    }
    if (websiteRoleAsked(input.transcript)) {
      return wrap('wrong_contact', 'Thanks, that helps. I’ll follow up from there. Have a good day.');
    }
    if (websiteNameAsked(input.transcript) || (websiteHandlerAsked(input.transcript) && captured?.name)) {
      if (saysNo(utterance) && !captured?.name) {
        return { reply: CALLBACK_DETAILS_ASK, stage: 'gatekeeper', hangup: false, outcome: null };
      }
      if (captured?.name) {
        return {
          reply: `Gotcha. What's ${captured.name}'s role, or a good time to reach them?`,
          stage: 'gatekeeper',
          hangup: false,
          outcome: null,
          websiteContact: captured,
        };
      }
      return { reply: WEBSITE_NAME_ASK, stage: 'gatekeeper', hangup: false, outcome: null };
    }
    if (/20-second rundown/i.test(input.transcript) && saysYes(utterance)) {
      const problem = spokenWebsiteProblem(input.lead.websiteProblem);
      return {
        reply: `Awesome. Don's helped businesses all over the country with high-end websites and web apps. I noticed ${problem}, and for the next 48 hours we're including three free months of maintenance, a $450 value, with $500 single-page sites. Would they be interested in getting that fixed up for 2027?`,
        stage: 'decision_maker',
        hangup: false,
        outcome: null,
      };
    }
    if (/\b(call over|other location|not here|isn't here|isnt here|out of the office|another number|try calling)\b/i.test(utterance) && !/20-second rundown/i.test(input.transcript)) {
      return {
        reply: "Gotcha — what's their name and the best number or time to reach them, or mind if I give you the quick 20-second rundown first?",
        stage: 'gatekeeper',
        hangup: false,
        outcome: null,
      };
    }
    if (websiteHandlerAsked(input.transcript)) {
      if (saysNo(utterance)) {
        return { reply: CALLBACK_DETAILS_ASK, stage: 'gatekeeper', hangup: false, outcome: null };
      }
      if (handlesOnlinePresence(utterance)) {
        return { reply: WEBSITE_NAME_ASK, stage: 'gatekeeper', hangup: false, outcome: null };
      }
      return { reply: WEBSITE_NAME_ASK, stage: 'gatekeeper', hangup: false, outcome: null };
    }
    return { reply: WEBSITE_HANDLER_ASK, stage: 'gatekeeper', hangup: false, outcome: null };
  }
  if (stage === 'not_interested') {
    return { reply: 'Thanks for your time. Have a good day.', stage, hangup: true, outcome: 'not_interested' };
  }


  const confirmed = confirmedOwner || onlineHandler || input.stage === 'decision_maker' || input.stage === 'interested' || input.stage === 'booking';
  if (!confirmed) {
    if (!decisionMakerFirstName(name, input.lead.businessName) && !websiteHandlerAsked(input.transcript)) {
      return { reply: WEBSITE_HANDLER_ASK, stage: 'opening', hangup: false, outcome: null };
    }
    // After asking for a named contact, treat a short ambiguous reply as a possible confirmation.
    const askName = contactAskName(name, input.lead.businessName, input.config.agent.spokenName || 'Daniel');
    const utteranceWords = utterance.replace(/[^A-Za-z0-9'\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (
      askName
      && /^Agent:.*\b(?:I['’]m looking for|I am looking for|Is [A-Za-z]+(?:\s+[A-Za-z]+)? available)\b/im.test(input.transcript)
      && !/am i speaking with/i.test(input.transcript)
      && utteranceWords.length > 0
      && utteranceWords.length <= 4
    ) {
      return { reply: `Am I speaking with ${askName}?`, stage: 'opening', hangup: false, outcome: null };
    }
    // The named opener is a one-shot question, not a fallback after every acknowledgment.
    if (/^Agent:.*\b(?:I['’]m looking for|I am looking for|Is [A-Za-z]+(?:\s+[A-Za-z]+)? available)\b/im.test(input.transcript) && !websiteHandlerAsked(input.transcript)) {
      return { reply: WEBSITE_HANDLER_ASK, stage: 'gatekeeper', hangup: false, outcome: null };
    }
    if (saysYes(utterance) && decisionMakerFirstName(name, input.lead.businessName) && !websiteHandlerAsked(input.transcript)) {
      return {
        reply: lookingForLine(name),
        stage: 'opening',
        hangup: false,
        outcome: null,
      };
    }
    if (callbackAlreadyAsked(input.transcript) || websiteHandlerAsked(input.transcript)) {
      return wrap('no_decision', 'Thanks for your time. Have a good day.');
    }
    return {
      reply: lookingForLine(name),
      stage: 'opening',
      hangup: false,
      outcome: null,
    };
  }
  if (onlineHandler && captured?.name && !websiteRoleAsked(input.transcript) && !rapportAsked(input.transcript)) {
    return {
      reply: `Gotcha. What's ${captured.name}'s role, or a good time to reach them?`,
      stage: 'gatekeeper',
      hangup: false,
      outcome: null,
      websiteContact: captured,
    };
  }

  if (/\b(deposit|two fifty|\$?250)\b/i.test(utterance)) {
    return {
      reply: `I'll note that you want to put down the $${input.config.offer?.depositUsd ?? 250} deposit. ${input.config.offer?.callbackWith || 'Don'} will confirm the start. What time should we call you back?`,
      stage: 'booking',
      hangup: false,
      outcome: 'deposit_intent',
    };
  }
  if (stage === 'booking' || stage === 'interested') {
    const tz = timezoneForLead(input.lead.state, input.lead.phoneE164) || 'America/Chicago';
    const [slot1, slot2] = proposeAppointmentSlots(at, tz);
    if (!/\b(today at|tomorrow at|monday at)\b/i.test(input.transcript)) {
      return {
        reply: `Awesome — let's lock in a quick call with Don. Would ${slot1.label} or ${slot2.label} work better for you?`,
        stage: 'booking',
        hangup: false,
        outcome: 'interested',
      };
    }
    return {
      reply: "Perfect, I've got that locked in with Don. Is this the best number to reach you, and what's the best email to send your confirmation to?",
      stage: 'booking',
      hangup: false,
      outcome: 'appointment_set',
    };
  }
  if (stage === 'objection') {
    if (/\b(too expensive|too much|no way|can'?t afford|budget|money|cost|price|afford)\b/i.test(utterance)) {
      return {
        reply: "Totally hear you — zero pressure right now. Would you like me to email you a quick overview for later, or check back in a couple months?",
        stage,
        hangup: false,
        outcome: null,
      };
    }
    return { reply: "Understood. I'd be happy to check back later — what's the best email to send a quick overview with zero pressure?", stage, hangup: false, outcome: null };
  }
  if (/best email to send you|Let me read that back|still the best email/i.test(input.transcript)) {
    return emailTurn(input.transcript, utterance, input.lead.businessEmail || '');
  }
  if (input.introEmailSent && !/how's your day going/i.test(input.transcript)) {
    return { reply: "Hey, how's your day going?", stage: 'decision_maker', hangup: false, outcome: null };
  }
  if (input.introEmailSent && !/sent y'all an email earlier/i.test(input.transcript)) {
    const sawIt = /\b(saw|read|got|opened) (it|the email|your email)\b/i.test(utterance);
    return {
      reply: sawIt
        ? "Oh good, glad it came through. I sent y'all an email earlier, not sure if you saw it or not..."
        : "I sent y'all an email earlier, not sure if you saw it or not...",
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  if (confirmedOwner && !/2027|internet and on their phone|i noticed/i.test(input.transcript)) {
    return {
      reply: pitchReply({ lead: input.lead, config: input.config, at }),
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  if (!input.introEmailSent && !rapportAsked(input.transcript) && !/i noticed/i.test(input.transcript)) {
    return { reply: `Gotcha. ${rapportQuestion(input.lead)}`, stage: 'decision_maker', hangup: false, outcome: null };
  }
  if (!/i noticed/i.test(input.transcript)) {
    const problem = input.lead.websiteProblem || 'a problem on the site';
    return {
      reply: `Makes sense. I noticed ${problem}. Has that been turning customers away?`,
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  if (!/works on a phone/i.test(input.transcript)) {
    return {
      reply: "Yeah, totally. We'd fix that with a clean site that works on a phone. Does that sound useful?",
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  if (!/see the work at/i.test(input.transcript)) {
    const social = /\bsocial media\b/i.test(input.transcript) || /see the work at/i.test(input.transcript)
      ? ''
      : ` ${SOCIAL_LATER}`;
    return {
      reply: `Makes sense. ${portfolioExamples(input.lead)}${social} You can see the work at ${PORTFOLIO_SPEECH}. Want me to keep going?`,
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  if (/quick call with Don|best email to send you|Let me read that back|still the best email/i.test(input.transcript)) {
    return emailTurn(input.transcript, utterance, input.lead.businessEmail || '');
  }
  const knownEmail = (input.lead.businessEmail || '').trim();
  if (/quick call with Don/i.test(input.transcript) && knownEmail && !/still the best email/i.test(input.transcript)) {
    return {
      reply: `Is ${knownEmail} still the best email for you?`,
      stage: 'decision_maker',
      hangup: false,
      outcome: null,
    };
  }
  if (knownEmail && /still the best email/i.test(input.transcript) && /\b(yes|yeah|yep|that's fine|that works)\b/i.test(utterance)) {
    return {
      reply: 'Gotcha. Thanks for your time.',
      stage: 'ended',
      hangup: true,
      outcome: 'interested',
      capturedEmail: knownEmail.toLowerCase(),
    };
  }
  const offer = activeOfferSpeech(input.config, at);
  return {
    reply: offer ? `Gotcha. ${offer} ${closeAsk}` : closeAsk,
    stage: 'decision_maker',
    hangup: false,
    outcome: null,
  };
}

function emailTurn(transcript: string, utterance: string, knownEmail = ''): ConversationTurn {
  if (knownEmail && !/still the best email/i.test(transcript) && !/best email to send you/i.test(transcript) && !/Let me read that back/i.test(transcript)) {
    return { reply: `Is ${knownEmail} still the best email for you?`, stage: 'decision_maker', hangup: false, outcome: null };
  }
  if (knownEmail && /still the best email/i.test(transcript) && !/best email to send you/i.test(transcript)) {
    if (declinesEmail(utterance)) {
      return { reply: 'No problem. Thanks for your time.', stage: 'ended', hangup: true, outcome: 'interested', emailDeclined: true };
    }
    const corrected = extractSpokenEmail(utterance);
    if (corrected) return { reply: followUpEmailConfirm(corrected), stage: 'decision_maker', hangup: false, outcome: null, capturedEmail: corrected };
  }
  const pending = transcript.match(/Let me read that back: ([^\n]+)\. Did I get that right\?/i);
  if (pending) {
    if (/\b(yes|yeah|yep|correct|that's right|thats right)\b/i.test(utterance)) {
      const spelled = pending[1]!.toLowerCase().replace(/,\s*/g, '').replace(/\bat\b/g, '@').replace(/\bdot\b/g, '.');
      const email = extractSpokenEmail(spelled) ?? extractSpokenEmail(transcript);
      return {
        reply: 'Gotcha. I’ll send those examples over. Thanks for your time.',
        stage: 'ended',
        hangup: true,
        outcome: 'interested',
        capturedEmail: email,
      };
    }
    const corrected = extractSpokenEmail(utterance);
    if (corrected) {
      return { reply: followUpEmailConfirm(corrected), stage: 'decision_maker', hangup: false, outcome: null };
    }
    return { reply: followUpEmailAsk(), stage: 'decision_maker', hangup: false, outcome: null };
  }
  if (/best email to send you/i.test(transcript)) {
    if (declinesEmail(utterance)) {
      return {
        reply: 'No problem. Thanks for your time.',
        stage: 'ended',
        hangup: true,
        outcome: 'interested',
        emailDeclined: true,
      };
    }
    const email = extractSpokenEmail(utterance);
    if (email) {
      return { reply: followUpEmailConfirm(email), stage: 'decision_maker', hangup: false, outcome: null, capturedEmail: email };
    }
  }
  return { reply: followUpEmailAsk(), stage: 'decision_maker', hangup: false, outcome: null };
}

export function summarizeTranscript(transcript: string, outcome: string | null): string {
  const lines = transcript.split('\n').map((line) => line.trim()).filter(Boolean);
  const tail = lines.slice(-6).join(' ');
  const clipped = tail.length > 400 ? `${tail.slice(0, 397)}...` : tail;
  return [outcome ? `Outcome: ${outcome}.` : 'Call ended.', clipped || 'No transcript was captured.'].join(' ');
}

export interface FunnelCounts {
  dialed: number;
  answered: number;
  pickupHangup: number;
  voicemail: number;
  voicemailLeft: number;
  voicemailNoMessage: number;
  minutesToday: number;
  reachedDecisionMaker: number;
  interested: number;
  quoteSent: number;
  closed: number;
}

export function conversionRates(funnel: FunnelCounts): Record<string, number | null> {
  const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);
  return {
    answerRate: pct(funnel.answered, funnel.dialed),
    voicemailRate: pct(funnel.voicemail, funnel.dialed),
    decisionMakerRate: pct(funnel.reachedDecisionMaker, funnel.answered),
    interestedRate: pct(funnel.interested, funnel.reachedDecisionMaker),
    quoteRate: pct(funnel.quoteSent, funnel.interested),
    closeRate: pct(funnel.closed, funnel.dialed),
    interestedToClose: pct(funnel.closed, funnel.interested),
  };
}

export function mergeConfig(base: OutboundCampaignConfig, patch: Partial<{
  agent: Partial<CampaignAgentConfig>;
  cadence: Partial<CampaignCadenceConfig>;
  compliance: Partial<CampaignComplianceConfig>;
  offer: Partial<CampaignOfferConfig>;
  followUp: Partial<CampaignFollowUpConfig>;
}>): OutboundCampaignConfig {
  const allowed = upgradeAllowedStates(
    patch.compliance?.allowedStates
      ? patch.compliance.allowedStates.map((state) => normalizeState(state)).filter((state): state is string => Boolean(state))
      : base.compliance.allowedStates,
  );
  const reps = (patch.agent?.reps ?? base.agent.reps ?? DEFAULT_SALES_REPS).map((rep) => ({
    id: String(rep.id || '').trim().toUpperCase() || 'RT01',
    spokenName: String(rep.spokenName || 'Daniel').trim() || 'Daniel',
    voiceProvider: rep.voiceProvider === 'telnyx' ? 'telnyx' as const : 'cartesia' as const,
    voiceId: String(rep.voiceId || CARTESIA_DANIEL_VOICE_ID),
    voiceName: String(rep.voiceName || 'Daniel'),
    fromNumber: String(rep.fromNumber || (rep.id === 'RT01' ? DANIEL_FROM_NUMBER : '')).trim(),
  }));
  const agentId = String(patch.agent?.agentId ?? base.agent.agentId ?? 'RT01').trim().toUpperCase() || 'RT01';
  const active = reps.find((rep) => rep.id === agentId) ?? reps[0] ?? DEFAULT_SALES_REPS[0]!;
  return {
    agent: {
      ...base.agent,
      ...(patch.agent ?? {}),
      reps,
      agentId: active.id,
      spokenName: patch.agent?.spokenName?.trim() || active.spokenName,
      callerName: patch.agent?.callerName?.trim() || patch.agent?.spokenName?.trim() || active.spokenName,
      voiceProvider: patch.agent?.voiceProvider ?? active.voiceProvider,
      voiceId: patch.agent?.voiceId ?? active.voiceId,
      voiceName: patch.agent?.voiceName ?? active.voiceName,
      speakingRate: clampFloat(patch.agent?.speakingRate ?? base.agent.speakingRate, 0.6, 1.5),
      volume: clampFloat(patch.agent?.volume ?? base.agent.volume, 0.5, 2),
      pauseMs: clampInt(patch.agent?.pauseMs ?? base.agent.pauseMs, 200, 2500),
      helloTimeoutMs: clampInt(patch.agent?.helloTimeoutMs ?? base.agent.helloTimeoutMs, 1000, 12000),
      silenceEndpointMs: clampInt(patch.agent?.silenceEndpointMs ?? base.agent.silenceEndpointMs, 200, 3000),
      bargeInSensitivity: clampFloat(patch.agent?.bargeInSensitivity ?? base.agent.bargeInSensitivity, 0.1, 1),
      waitForHello: patch.agent?.waitForHello ?? base.agent.waitForHello,
      emotion: (patch.agent?.emotion ?? base.agent.emotion) || CARTESIA_DEFAULT_EMOTION,
      sellerName: spokenSellerName({ sellerName: patch.agent?.sellerName ?? base.agent.sellerName }),
      fromNumber: String(patch.agent?.fromNumber ?? base.agent.fromNumber ?? active.fromNumber ?? '').trim(),
      callbackNumber: spokenCallbackNumber(
        patch.agent?.callbackNumber ?? base.agent.callbackNumber ?? DEFAULT_CALLBACK_NUMBER,
        String(patch.agent?.fromNumber ?? base.agent.fromNumber ?? active.fromNumber ?? DANIEL_FROM_NUMBER),
      ),
      scriptTemplate: upgradeTemplate(patch.agent?.scriptTemplate ?? base.agent.scriptTemplate, PREVIOUS_SCRIPT_TEMPLATE, DEFAULT_SCRIPT_TEMPLATE),
      voicemailTemplate: upgradeTemplate(
        upgradeTemplate(patch.agent?.voicemailTemplate ?? base.agent.voicemailTemplate, PREVIOUS_VOICEMAIL_TEMPLATE, DEFAULT_VOICEMAIL_TEMPLATE),
        PREVIOUS_VOICEMAIL_TEMPLATE_V2,
        DEFAULT_VOICEMAIL_TEMPLATE,
      ),
    },
    cadence: {
      ...base.cadence,
      ...(patch.cadence ?? {}),
      concurrency: clampInt(patch.cadence?.concurrency ?? base.cadence.concurrency, 1, 10),
      callsPerHour: clampInt(patch.cadence?.callsPerHour ?? base.cadence.callsPerHour, 1, 120),
      maxAttempts: clampInt(patch.cadence?.maxAttempts ?? base.cadence.maxAttempts, 1, 8),
      windowStartHour: clampInt(patch.cadence?.windowStartHour ?? base.cadence.windowStartHour, 0, 23),
      windowEndHour: clampInt(patch.cadence?.windowEndHour ?? base.cadence.windowEndHour, 1, 24),
      ringTimeoutSecs: clampInt(patch.cadence?.ringTimeoutSecs ?? base.cadence.ringTimeoutSecs ?? 40, 15, 90),
      maxCallSeconds: clampInt(patch.cadence?.maxCallSeconds ?? base.cadence.maxCallSeconds ?? 240, 60, 600),
      endpointSilenceMs: clampInt(patch.cadence?.endpointSilenceMs ?? base.cadence.endpointSilenceMs ?? 800, 700, 900),
      replyDelayMs: clampInt(patch.cadence?.replyDelayMs ?? base.cadence.replyDelayMs ?? 400, 300, 500),
      minSilenceMs: clampInt(patch.cadence?.minSilenceMs ?? base.cadence.minSilenceMs ?? 2000, 2000, 5000),
      speakingRate: clampFloat(patch.cadence?.speakingRate ?? base.cadence.speakingRate ?? 0.9, 0.6, 1.5),
    },
    offer: {
      text: patch.offer?.text ?? base.offer?.text ?? DEFAULT_OFFER_TEXT,
      expiresAt: patch.offer?.expiresAt ?? base.offer?.expiresAt ?? DEFAULT_OFFER_EXPIRES_AT,
      depositUsd: patch.offer?.depositUsd ?? base.offer?.depositUsd ?? 250,
      callbackWith: patch.offer?.callbackWith ?? base.offer?.callbackWith ?? 'Don',
      voicemailCallbackNumber: (patch.offer?.voicemailCallbackNumber ?? base.offer?.voicemailCallbackNumber ?? DEFAULT_VOICEMAIL_CALLBACK_NUMBER).trim() || DEFAULT_VOICEMAIL_CALLBACK_NUMBER,
      voicemailEmail: (patch.offer?.voicemailEmail ?? base.offer?.voicemailEmail ?? DEFAULT_VOICEMAIL_EMAIL).trim() || DEFAULT_VOICEMAIL_EMAIL,
    },
    compliance: {
      ...base.compliance,
      ...(patch.compliance ?? {}),
      allowedStates: allowed.length > 0 ? allowed : [...DEFAULT_ALLOWED_STATES],
      recordingDisclosure: patch.compliance?.recordingDisclosure ?? base.compliance.recordingDisclosure,
      aiDisclosureByState: {
        ...base.compliance.aiDisclosureByState,
        ...(patch.compliance?.aiDisclosureByState ?? {}),
      },
    },
    followUp: {
      enabled: patch.followUp?.enabled ?? base.followUp?.enabled ?? true,
      postalAddress: (patch.followUp?.postalAddress ?? base.followUp?.postalAddress ?? '').trim(),
      signaturePhone: (patch.followUp?.signaturePhone ?? base.followUp?.signaturePhone ?? '(832) 307-1234').trim(),
      emailToCallDelayHours: Math.min(24, Math.max(1, Number(patch.followUp?.emailToCallDelayHours ?? base.followUp?.emailToCallDelayHours ?? 3) || 3)),
      emailWindowStartHour: Math.min(11, Math.max(0, Number(patch.followUp?.emailWindowStartHour ?? base.followUp?.emailWindowStartHour ?? 8))),
      emailWindowEndHour: Math.min(16, Math.max(1, Number(patch.followUp?.emailWindowEndHour ?? base.followUp?.emailWindowEndHour ?? 11))),
      emailPreferredDays: (patch.followUp?.emailPreferredDays ?? base.followUp?.emailPreferredDays ?? ['Tue', 'Wed', 'Thu']).map(String),
    },
  };
}

function upgradeTemplate(current: string | undefined, previous: string, next: string): string {
  const value = (current ?? '').trim();
  if (!value || value === previous) return next;
  return value;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampFloat(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function looksLikeHello(text: string): boolean {
  return /\b(hello|hi|hey|yes|yeah|speaking|good (morning|afternoon)|this is)\b/i.test(text);
}

export function isMachineGreeting(text: string): boolean {
  return classifyMachineTranscript(text) === 'voicemail';
}

export function inboundGreeting(input: {
  matched: boolean;
  businessName?: string | null;
  websiteProblem?: string | null;
}): string {
  if (input.matched && input.businessName?.trim()) {
    return `Hey, this is Daniel with Don Matthews Design, thanks for calling back about ${input.businessName.trim()}.`;
  }
  return 'Hey, this is Daniel with Don Matthews Design, thanks for calling back.';
}

export function flagLeadForState(state: string | null | undefined, allowedStates: string[]): string | null {
  if (stateAllowed(state, allowedStates)) return null;
  const code = normalizeState(state ?? '') ?? (state || 'unknown');
  if ((AI_DISCLOSURE_BLOCKED_STATES as readonly string[]).includes(code)) return 'skipped: state AI-disclosure law';
  return `Excluded state ${code}: not in the campaign allowed-states list.`;
}

function upgradeAllowedStates(states: string[]): string[] {
  const normalized = states.map((state) => normalizeState(state)).filter((state): state is string => Boolean(state));
  const previous = new Set(PREVIOUS_DEFAULT_ALLOWED_STATES);
  const sameAsPreviousDefault = normalized.length === previous.size && normalized.every((state) => previous.has(state));
  if (sameAsPreviousDefault) return [...DEFAULT_ALLOWED_STATES];
  return normalized.length > 0 ? normalized : [...DEFAULT_ALLOWED_STATES];
}

export const CAMPAIGN_CALL_OUTCOMES = [
  'connected',
  'pickup_hangup',
  'voicemail',
  'voicemail_no_message',
  'appointment_set',
  'no_answer',
  'busy',
  'failed',
  'rejected',
  'hung_up',
] as const;

export type CampaignCallOutcome = (typeof CAMPAIGN_CALL_OUTCOMES)[number];

export function dispositionFromCall(input: {
  hangupCause?: string | null;
  answered?: boolean;
  existingOutcome?: string | null;
  failed?: boolean;
  testCall?: boolean;
}): string {
  if (input.failed) return 'failed';
  const existing = (input.existingOutcome ?? '').trim();
  if (existing && !['dialing', 'ringing', 'connected'].includes(existing)) return existing;
  const cause = (input.hangupCause ?? '').toLowerCase();
  if (/busy/.test(cause)) return 'busy';
  if (/reject|decline|forbidden/.test(cause)) return 'rejected';
  if (/fail|unallocated|invalid|error/.test(cause)) return 'failed';
  if (/no.?answer|timeout|unanswered|originator_cancel|cancel/.test(cause) && !input.answered) return 'no_answer';
  if (!input.answered) return 'no_answer';
  if (existing === 'voicemail') return 'voicemail';
  if (/hangup|caller_hangup/.test(cause) && !/normal/.test(cause)) return 'hung_up';
  return 'connected';
}

export interface CampaignCallLogInput {
  sessionId: string;
  leadId: string | null;
  contactId: string | null;
  campaignId: string;
  rep: string;
  spokenName: string;
  testCall: boolean;
  toNumber: string;
  startedAt: Date;
  answeredAt?: Date | null;
  endedAt?: Date | null;
  outcome?: string | null;
  hangupCause?: string | null;
  transcript?: string | null;
  voicemailText?: string | null;
  recordingUrl?: string | null;
  websiteContactName?: string | null;
  websiteContactRole?: string | null;
  callbackAt?: string | null;
  summary?: string | null;
  failed?: boolean;
}

export interface CampaignCallLogRecord {
  sessionId: string;
  leadId: string | null;
  contactId: string | null;
  campaignId: string;
  rep: string;
  spokenName: string;
  testCall: boolean;
  toNumber: string;
  startedAt: string;
  outcome: string;
  durationMs: number;
  ringMs: number;
  transcript: string;
  recordingUrl: string | null;
  websiteContactName: string | null;
  websiteContactRole: string | null;
  callbackAt: string | null;
  summary: string;
  finalized: boolean;
}

export function buildCampaignCallLog(input: CampaignCallLogInput, finalized: boolean): CampaignCallLogRecord {
  const started = input.startedAt.getTime();
  const answered = input.answeredAt?.getTime() ?? null;
  const ended = input.endedAt?.getTime() ?? null;
  const ringMs = answered != null ? Math.max(0, answered - started) : (ended != null ? Math.max(0, ended - started) : 0);
  const durationMs = answered != null && ended != null ? Math.max(0, ended - answered) : 0;
  const outcome = finalized
    ? dispositionFromCall({
      hangupCause: input.hangupCause,
      answered: Boolean(input.answeredAt),
      existingOutcome: input.outcome,
      failed: input.failed,
      testCall: input.testCall,
    })
    : (input.outcome || 'dialing');
  const transcript = (input.transcript || input.voicemailText || '').trim();
  return {
    sessionId: input.sessionId,
    leadId: input.leadId,
    contactId: input.contactId,
    campaignId: input.campaignId,
    rep: input.rep,
    spokenName: input.spokenName,
    testCall: input.testCall,
    toNumber: input.toNumber,
    startedAt: input.startedAt.toISOString(),
    outcome,
    durationMs,
    ringMs,
    transcript,
    recordingUrl: input.recordingUrl ?? null,
    websiteContactName: input.websiteContactName ?? null,
    websiteContactRole: input.websiteContactRole ?? null,
    callbackAt: input.callbackAt ?? null,
    summary: input.summary || summarizeTranscript(transcript, finalized ? outcome : null),
    finalized,
  };
}

export function campaignCallLogBody(log: CampaignCallLogRecord): string {
  return [
    `${log.testCall ? 'Test call' : 'Call'} ${log.finalized ? 'ended' : 'placed'} by ${log.rep} (${log.spokenName}).`,
    `Lead: ${log.leadId ?? 'none'}. Contact: ${log.contactId ?? 'none'}.`,
    `Outcome: ${log.outcome}. Duration: ${log.durationMs} ms. Ring: ${log.ringMs} ms.`,
    log.websiteContactName ? `Website contact: ${log.websiteContactName}${log.websiteContactRole ? ` (${log.websiteContactRole})` : ''}.` : '',
    log.callbackAt ? `Callback: ${log.callbackAt}.` : '',
    log.recordingUrl ? `Recording: ${log.recordingUrl}.` : '',
    log.summary,
    log.transcript ? `Transcript:\n${log.transcript}` : 'Transcript: none.',
  ].filter(Boolean).join('\n');
}

export function inIntroEmailWindow(
  at: Date,
  timeZone: string,
  followUp: Pick<CampaignFollowUpConfig, 'emailWindowStartHour' | 'emailWindowEndHour' | 'emailPreferredDays'>,
): boolean {
  const clock = localClock(at, timeZone);
  if (!clock) return false;
  const days = followUp.emailPreferredDays?.length ? followUp.emailPreferredDays : ['Tue', 'Wed', 'Thu'];
  if (!days.includes(clock.weekday)) return false;
  return clock.hour >= followUp.emailWindowStartHour && clock.hour < followUp.emailWindowEndHour;
}

export function scheduleCallAfterIntro(sentAt: Date, delayHours: number, timeZone: string): Date {
  const candidate = new Date(sentAt.getTime() + Math.max(1, delayHours) * 3_600_000);
  const clock = localClock(candidate, timeZone);
  const sameDayOk = clock && clock.hour < 16 && clock.weekday !== 'Sat' && clock.weekday !== 'Sun';
  if (sameDayOk) return candidate;
  let cursor = candidate;
  for (let step = 0; step < 24 * 8; step += 1) {
    cursor = new Date(cursor.getTime() + 3_600_000);
    const next = localClock(cursor, timeZone);
    if (!next || next.weekday === 'Sat' || next.weekday === 'Sun') continue;
    if (next.hour === 10 && next.day !== clock?.day) return cursor;
  }
  return candidate;
}
