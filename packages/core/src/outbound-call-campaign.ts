// Outbound AI call campaigns for Don Matthews' web-design sales list.
// Pure rules: CSV mapping, calling windows, retry cadence, TCPA landline/consent
// gates, allowed states, AI-disclosure by state, and live-call stage/sentiment.
// Storage and dialing live outside this file. See docs/OUTBOUND_CALL_CAMPAIGNS.md.

import { normalizeNanpPhone } from './ai-call-consent.js';
import { timezonesForPhone } from './newsroom-calls.js';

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

export const DEFAULT_ALLOWED_STATES: readonly string[] = US_STATES.filter(
  (state) => !(ALL_PARTY_CONSENT_STATES as readonly string[]).includes(state),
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

export const CARTESIA_EMOTIONS = [
  'neutral', 'calm', 'content', 'happy', 'confident', 'curious', 'sympathetic', 'grateful',
] as const;

export const DEFAULT_OFFER_TEXT =
  "Year-end 2026 special, ends midnight Dec 31, 2026: we'll fix or rebuild your site (one-page site $500, small business site $1,500) and waive the $150/month care plan for the first 3 months (a $450 value), covering hosting, updates, security and small edits.";

export const DEFAULT_OFFER_EXPIRES_AT = '2026-12-31T23:59:59-06:00';

export const DEFAULT_SCRIPT_TEMPLATE = [
  '{{opening}}',
  'Hi, is {{decision_maker_name}} available?',
  'I noticed {{website_problem}} on the {{business_name}} website.',
  '{{call_opener}}',
  '{{offer}}',
  'I can book a quick callback with Don, or note a $250 deposit if you want us to start.',
].join(' ');

export const DEFAULT_VOICEMAIL_TEMPLATE =
  'Hi, this is {{caller_name}} with {{seller_name}} calling for {{decision_maker_name}} at {{business_name}}. We can fix {{website_problem}}. Please call us back. Thank you.';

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

export interface SalesRepAgent {
  id: string;
  spokenName: string;
  voiceProvider: 'cartesia' | 'telnyx';
  voiceId: string;
  voiceName: string;
}

export const DEFAULT_SALES_REPS: SalesRepAgent[] = [
  {
    id: 'RT01',
    spokenName: 'Daniel',
    voiceProvider: 'cartesia',
    voiceId: CARTESIA_DANIEL_VOICE_ID,
    voiceName: CARTESIA_DANIEL_VOICE_NAME,
  },
];

export interface CampaignOfferConfig {
  text: string;
  expiresAt: string;
  depositUsd: number;
  callbackWith: string;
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

export interface OutboundCampaignConfig {
  agent: CampaignAgentConfig;
  cadence: CampaignCadenceConfig;
  compliance: CampaignComplianceConfig;
  offer: CampaignOfferConfig;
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
  const seller = env.APEX_SELLER_BRAND?.trim() || env.OUTBOUND_CAMPAIGN_SELLER_NAME?.trim() || 'Don Matthews Web Design';
  return {
    agent: {
      agentId: 'RT01',
      spokenName: 'Daniel',
      reps: DEFAULT_SALES_REPS.map((rep) => ({ ...rep })),
      voiceProvider: 'cartesia',
      voiceId: env.OUTBOUND_CAMPAIGN_VOICE_ID?.trim() || CARTESIA_DANIEL_VOICE_ID,
      voiceName: CARTESIA_DANIEL_VOICE_NAME,
      modelId: env.OUTBOUND_CAMPAIGN_TTS_MODEL?.trim() || CARTESIA_SONIC_MODEL,
      speakingRate: 1,
      emotion: 'calm',
      volume: 1,
      pauseMs: 600,
      interruptionHandling: 'barge_in',
      waitForHello: true,
      helloTimeoutMs: 4000,
      silenceEndpointMs: 700,
      bargeInSensitivity: 0.6,
      scriptTemplate: DEFAULT_SCRIPT_TEMPLATE,
      voicemailTemplate: DEFAULT_VOICEMAIL_TEMPLATE,
      callerName: env.OUTBOUND_CAMPAIGN_CALLER_NAME?.trim() || 'Daniel',
      sellerName: seller,
    },
    offer: {
      text: DEFAULT_OFFER_TEXT,
      expiresAt: DEFAULT_OFFER_EXPIRES_AT,
      depositUsd: 250,
      callbackWith: 'Don',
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
  };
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

export function callerOpening(config: CampaignAgentConfig, discloseAi: boolean): string {
  const who = config.spokenName?.trim() || config.callerName.trim() || 'Daniel';
  const seller = config.sellerName.trim() || 'Don Matthews Web Design';
  if (discloseAi) return `Hi, this is ${who}, an AI assistant with ${seller}.`;
  return `Hi, this is ${who} with ${seller}.`;
}

export function truthfulAiAnswer(config: CampaignAgentConfig): string {
  const seller = config.sellerName.trim() || 'Don Matthews Web Design';
  return `I'm an AI assistant calling on behalf of ${seller}.`;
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
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key: string) => vars[key] ?? '');
}

export function leadTemplateVars(
  lead: Pick<ParsedLeadRow, 'decisionMakerName' | 'businessName' | 'websiteProblem' | 'callOpener' | 'decisionMakerTitle' | 'city' | 'state' | 'whatTheyDo'>,
  config: CampaignAgentConfig,
  opening: string,
): Record<string, string> {
  return {
    opening,
    decision_maker_name: lead.decisionMakerName || 'the owner',
    decision_maker_title: lead.decisionMakerTitle || '',
    business_name: lead.businessName,
    website_problem: lead.websiteProblem || 'a problem on the website',
    call_opener: lead.callOpener || '',
    city: lead.city || '',
    state: lead.state || '',
    what_they_do: lead.whatTheyDo || '',
    caller_name: config.spokenName || config.callerName,
    seller_name: config.sellerName,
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

export function activeOfferSpeech(config: OutboundCampaignConfig, at: Date): string {
  if (!offerIsActive(config.offer, at)) return '';
  const urgency = offerUrgencyLine(config.offer, at);
  return [config.offer.text.trim(), urgency].filter(Boolean).join(' ');
}

export function buildCallScript(lead: ParsedLeadRow, config: OutboundCampaignConfig, at: Date): { opening: string; script: string; aiDisclosure: boolean; timezone: string | null } {
  const timezone = timezoneForLead(lead.state, lead.phoneE164);
  const disclose = aiDisclosureRequired(lead.state, at, timezone, config.compliance.aiDisclosureByState);
  const opening = callerOpening(config.agent, disclose);
  const vars = leadTemplateVars(lead, config.agent, opening);
  vars.offer = activeOfferSpeech(config, at);
  const script = renderCampaignTemplate(config.agent.scriptTemplate, vars).replace(/\s+/g, ' ').trim();
  return { opening, script, aiDisclosure: disclose, timezone };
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
    return fail(`Lead state ${normalizeState(lead.state) ?? lead.state ?? 'unknown'} is not in the allowed-states list.`, 'skipped');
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
  if (/\b(speaking|that'?s me|this is (she|he|me)|i am the owner|i'?m the owner|yes,? (this is|speaking)|you('ve| have) got (him|her|me))\b/.test(value)) return true;
  const name = (decisionMakerName ?? '').trim().toLowerCase();
  if (!name || name === 'the owner') return false;
  const parts = name.split(/\s+/).filter((part) => part.length > 1);
  const first = parts[0];
  if (!first) return false;
  const escaped = first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b(this is|i am|i'm|it's|it is)\\s+${escaped}\\b`).test(value);
}

export function looksLikeIvrOrAi(text: string): boolean {
  return /\b(press (one|two|three|1|2|3|0|star)|for (sales|english|spanish|the operator)|para espa[nñ]ol|your call is important|please hold|main menu|automated (system|attendant|assistant|voice)|virtual assistant|i('m| am) an? (ai|automated)|dial by name|if you know your party|leave a message after)\b/i.test(text);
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
  if (/\b(too expensive|already have|no budget|who is this)\b/.test(value)) return 'objection';
  if (confirmsDecisionMaker(text, null) && current !== 'gatekeeper') return 'decision_maker';
  if (/\b(who('s| is) calling|hold on)\b/.test(value)) return 'gatekeeper';
  return current;
}

export function detectSentiment(text: string): CallSentiment {
  const value = text.toLowerCase();
  if (!value.trim()) return 'unknown';
  if (/\b(great|interested|sounds good|yes|please|thanks|thank you|perfect)\b/.test(value)) return 'positive';
  if (/\b(no|stop|don't|do not|not interested|annoyed|busy|remove)\b/.test(value)) return 'negative';
  return 'neutral';
}

const CALLBACK_ASK = 'Who is the best person to speak with, what time works, and is there a callback number or email I should use?';

function agentTurnCount(transcript: string): number {
  return transcript.split('\n').filter((line) => line.startsWith('Agent:')).length;
}

function pitchAlreadySpoken(transcript: string): boolean {
  return /\b(i noticed|year-end 2026 special|we can fix or rebuild)\b/i.test(transcript);
}

function callbackAlreadyAsked(transcript: string): boolean {
  return /best person to speak with/i.test(transcript);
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
}): { reply: string; stage: CallStage; hangup: boolean; outcome: string | null } {
  const utterance = input.lastUtterance.trim();
  const at = input.at ?? new Date();
  const offerLine = activeOfferSpeech(input.config, at);
  const closeAsk = `I can book a quick callback with ${input.config.offer?.callbackWith || 'Don'}, or note a $${input.config.offer?.depositUsd ?? 250} deposit if you want us to start. Which do you prefer?`;
  const name = input.lead.decisionMakerName || 'the owner';
  const maxMs = (input.config.cadence.maxCallSeconds || 240) * 1000;
  const wrap = (outcome: string, reply = 'Thanks for your time. Have a good day.') => ({
    reply, stage: 'ended' as const, hangup: true, outcome,
  });

  if ((input.elapsedMs ?? 0) >= maxMs) {
    return wrap('max_duration', 'I need to let you go. Thanks for your time. Goodbye.');
  }
  if (agentTurnCount(input.transcript) >= 8) {
    return wrap('loop_ended', 'I do not want to keep you. Thanks for your time. Goodbye.');
  }
  if (asksIfHumanOrAi(utterance)) {
    return { reply: truthfulAiAnswer(input.config.agent), stage: input.stage, hangup: false, outcome: null };
  }
  if (detectDncPhrase(utterance)) {
    return {
      reply: `Understood. We will not call ${input.lead.businessName} again. Goodbye.`,
      stage: 'dnc',
      hangup: true,
      outcome: 'dnc',
    };
  }
  if (looksLikeIvrOrAi(utterance)) {
    return wrap('ivr', 'Sorry to bother you. I will try another time. Goodbye.');
  }
  if (isMachineGreeting(utterance) || detectStage(utterance, input.stage) === 'voicemail') {
    const vars = leadTemplateVars(input.lead, input.config.agent, input.opening);
    return {
      reply: renderCampaignTemplate(input.config.agent.voicemailTemplate, vars),
      stage: 'voicemail',
      hangup: true,
      outcome: 'voicemail',
    };
  }

  const stage = detectStage(utterance, input.stage);
  const wrongContact = looksLikeWrongContact(utterance) || input.stage === 'gatekeeper' || stage === 'gatekeeper';
  if (wrongContact && !confirmsDecisionMaker(utterance, input.lead.decisionMakerName)) {
    if (callbackAlreadyAsked(input.transcript)) {
      return wrap('wrong_contact', 'Thanks, that helps. I will follow up with the right person. Have a good day.');
    }
    return { reply: `Thanks. ${CALLBACK_ASK}`, stage: 'gatekeeper', hangup: false, outcome: null };
  }
  if (stage === 'not_interested') {
    return { reply: 'Thanks for your time. Have a good day.', stage, hangup: true, outcome: 'not_interested' };
  }
  if (stage === 'callback') {
    if (callbackAlreadyAsked(input.transcript)) {
      return wrap('callback_requested', 'Thanks. I will pass that along. Have a good day.');
    }
    return { reply: `Of course. ${CALLBACK_ASK}`, stage: 'callback', hangup: false, outcome: 'callback_requested' };
  }

  const confirmed = confirmsDecisionMaker(utterance, input.lead.decisionMakerName) || input.stage === 'decision_maker' || input.stage === 'interested' || input.stage === 'booking';
  if (!confirmed) {
    if (callbackAlreadyAsked(input.transcript)) {
      return wrap('no_decision', 'Thanks for your time. Have a good day.');
    }
    return {
      reply: `I'm calling for ${name}. Are they available?`,
      stage: 'opening',
      hangup: false,
      outcome: null,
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
    if (pitchAlreadySpoken(input.transcript) && /\b(which do you prefer|callback with)\b/i.test(input.transcript)) {
      return wrap(stage === 'booking' ? 'callback_requested' : 'interested', 'Thanks. I will pass that along. Have a good day.');
    }
    return {
      reply: closeAsk,
      stage: stage === 'booking' ? 'booking' : 'interested',
      hangup: false,
      outcome: stage === 'booking' ? 'callback_requested' : 'interested',
    };
  }
  if (stage === 'objection') {
    return { reply: 'Understood. If it helps later, we can send a short quote with no obligation.', stage, hangup: false, outcome: null };
  }
  if (pitchAlreadySpoken(input.transcript)) {
    return { reply: closeAsk, stage: 'decision_maker', hangup: false, outcome: null };
  }
  const problem = input.lead.websiteProblem || 'an issue on the website';
  return {
    reply: `Thanks. I noticed ${problem}. ${offerLine || 'We can fix or rebuild the site.'} ${closeAsk}`.replace(/\s+/g, ' ').trim(),
    stage: 'decision_maker',
    hangup: false,
    outcome: null,
  };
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
  reachedDecisionMaker: number;
  interested: number;
  quoteSent: number;
  closed: number;
}

export function conversionRates(funnel: FunnelCounts): Record<string, number | null> {
  const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);
  return {
    answerRate: pct(funnel.answered, funnel.dialed),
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
}>): OutboundCampaignConfig {
  const allowed = patch.compliance?.allowedStates
    ? patch.compliance.allowedStates.map((state) => normalizeState(state)).filter((state): state is string => Boolean(state))
    : base.compliance.allowedStates;
  const reps = (patch.agent?.reps ?? base.agent.reps ?? DEFAULT_SALES_REPS).map((rep) => ({
    id: String(rep.id || '').trim().toUpperCase() || 'RT01',
    spokenName: String(rep.spokenName || 'Daniel').trim() || 'Daniel',
    voiceProvider: rep.voiceProvider === 'telnyx' ? 'telnyx' as const : 'cartesia' as const,
    voiceId: String(rep.voiceId || CARTESIA_DANIEL_VOICE_ID),
    voiceName: String(rep.voiceName || 'Daniel'),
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
      emotion: (patch.agent?.emotion ?? base.agent.emotion) || 'calm',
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
    },
    offer: {
      text: patch.offer?.text ?? base.offer?.text ?? DEFAULT_OFFER_TEXT,
      expiresAt: patch.offer?.expiresAt ?? base.offer?.expiresAt ?? DEFAULT_OFFER_EXPIRES_AT,
      depositUsd: patch.offer?.depositUsd ?? base.offer?.depositUsd ?? 250,
      callbackWith: patch.offer?.callbackWith ?? base.offer?.callbackWith ?? 'Don',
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
  };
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
  return /\b(leave a message|after the tone|voicemail|mailbox|please record)\b/i.test(text);
}

export function flagLeadForState(state: string | null | undefined, allowedStates: string[]): string | null {
  if (stateAllowed(state, allowedStates)) return null;
  const code = normalizeState(state ?? '') ?? (state || 'unknown');
  return `Excluded state ${code}: not in the campaign allowed-states list.`;
}
