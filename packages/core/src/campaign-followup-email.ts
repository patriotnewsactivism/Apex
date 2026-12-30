// Plain-text follow-up after a campaign call. The body is a personal note:
// no offer and no tracking. The only phone is FOLLOWUP_SIGNATURE_PHONE,
// defaulting to Daniel's caller ID (832) 307-1234.

export const FOLLOWUP_SUBJECT = 'Following up on our call';
export const FOLLOWUP_FROM = 'Daniel <daniel@donmatthews.live>';
export const FOLLOWUP_REPLY_TO = 'wtpjournalism@gmail.com';
export const FOLLOWUP_PORTFOLIO_URL = 'https://donmatthews.live';
export const EMAIL_DECLINED_NOTE = 'email declined';
export const DEFAULT_FOLLOWUP_SIGNATURE_PHONE = '(832) 307-1234';

const PHONE_PATTERN = /(?:\+?1[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3}[\s.-]?\d{4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|\b\d{10,11}\b/;

export interface FollowUpEmailSettings {
  postalAddress: string;
  signaturePhone: string;
}

export function followUpSettings(env: NodeJS.ProcessEnv = process.env, campaign?: { postalAddress?: string; signaturePhone?: string }): FollowUpEmailSettings {
  return {
    postalAddress: (campaign?.postalAddress ?? env.FOLLOWUP_POSTAL_ADDRESS ?? '').trim(),
    signaturePhone: (campaign?.signaturePhone ?? env.FOLLOWUP_SIGNATURE_PHONE ?? DEFAULT_FOLLOWUP_SIGNATURE_PHONE).trim(),
  };
}

export function followUpFirstName(name: string | null | undefined): string {
  const first = name?.trim().split(/\s+/)[0] ?? '';
  return first || 'there';
}

export function followUpSiteLabel(websiteUrl: string | null | undefined, businessName: string): string {
  const raw = (websiteUrl ?? '').trim();
  if (!raw) return businessName || 'your site';
  try {
    const host = new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.replace(/^www\./, '');
    return host || businessName || 'your site';
  } catch {
    return businessName || 'your site';
  }
}

export function renderFollowUpEmail(input: {
  firstName?: string | null;
  websiteUrl?: string | null;
  businessName: string;
  websiteProblem?: string | null;
  settings?: FollowUpEmailSettings;
}): { subject: string; text: string; from: string; replyTo: string } {
  const settings = input.settings ?? followUpSettings();
  const first = followUpFirstName(input.firstName);
  const site = followUpSiteLabel(input.websiteUrl, input.businessName);
  const problem = (input.websiteProblem ?? '').trim() || 'the site is hard to use';
  const signature = ['Thanks,', 'Daniel'];
  if (settings.signaturePhone) signature.push(settings.signaturePhone);
  if (settings.postalAddress) signature.push(settings.postalAddress);
  const text = [
    `Hey ${first},`,
    '',
    `Thanks for taking a minute to talk with me today. Like I mentioned, when someone pulls up ${site} right now ${problem}, so folks searching for you are hitting a dead end.`,
    '',
    `That's an easy fix for us. Here's some of our work so you can see what I mean: ${FOLLOWUP_PORTFOLIO_URL}`,
    '',
    'If you want to get it handled, just reply here.',
    '',
    signature.join('\n'),
    '',
    "If you'd rather not hear from me again, just reply and let me know.",
  ].join('\n');
  return { subject: FOLLOWUP_SUBJECT, text, from: FOLLOWUP_FROM, replyTo: FOLLOWUP_REPLY_TO };
}

export const INTRO_SUBJECT = 'Your website';

export function renderIntroEmail(input: {
  firstName?: string | null;
  businessName: string;
  websiteUrl?: string | null;
  websiteProblem?: string | null;
  settings?: FollowUpEmailSettings;
}): { subject: string; text: string; from: string; replyTo: string } {
  const settings = input.settings ?? followUpSettings();
  const first = followUpFirstName(input.firstName);
  const site = followUpSiteLabel(input.websiteUrl, input.businessName);
  const problem = (input.websiteProblem ?? '').trim() || 'is hard to use';
  const signature = ['Thanks,', 'Daniel'];
  if (settings.signaturePhone) signature.push(settings.signaturePhone);
  if (settings.postalAddress) signature.push(settings.postalAddress);
  const text = [
    `Hey ${first},`,
    '',
    `I was looking up ${input.businessName} and noticed ${site} ${problem}. Anyone searching for you online is hitting a dead end right now.`,
    '',
    `That's an easy fix for us. Here's some of our work: ${FOLLOWUP_PORTFOLIO_URL}`,
    '',
    "I'll give you a quick call a little later today, or just reply here if that's easier.",
    '',
    signature.join('\n'),
    '',
    "If you'd rather not hear from me again, just reply and let me know.",
  ].join('\n');
  return { subject: INTRO_SUBJECT, text, from: FOLLOWUP_FROM, replyTo: FOLLOWUP_REPLY_TO };
}

export function isPreferredEmailDay(weekday: string, preferred: string[]): boolean {
  if (preferred.length === 0) return weekday !== 'Sat' && weekday !== 'Sun';
  return preferred.includes(weekday);
}

export function followUpSubjectIsPersonal(subject: string): boolean {
  return !/[\$]|offer|deal|free|limited|\d/i.test(subject);
}

export function phoneNumbersIn(text: string): string[] {
  return text.match(new RegExp(PHONE_PATTERN, 'g')) ?? [];
}

export function extractSpokenEmail(text: string): string | null {
  // If this is a multi-line call transcript, inspect ONLY the prospect's (Them:) lines
  // so Daniel's own spoken email (e.g. daniel@donmatthews.live in voicemail) is never captured.
  const lines = text.split('\n');
  const hasSpeakerTags = lines.some((l) => /^(Agent|Them):/i.test(l.trim()));
  const scoped = hasSpeakerTags
    ? lines.filter((l) => /^Them:/i.test(l.trim())).map((l) => l.replace(/^Them:\s*/i, '')).join(' ')
    : text;
  text = scoped;
  const direct = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (direct && !/@donmatthews\.live$/i.test(direct[0])) { const found = direct[0].toLowerCase(); return /@donmatthews\.live$/i.test(found) ? null : found; }
  const spoken = text.toLowerCase()
    .replace(/\s+at\s+/g, '@')
    .replace(/\s+dot\s+/g, '.')
    .replace(/\s+/g, '');
  const match = spoken.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
  return match?.[0] && !/@donmatthews\.live$/i.test(match[0]) ? match[0] : null;
}

export function spellEmailForSpeech(email: string): string {
  return email
    .toLowerCase()
    .split('')
    .map((ch) => (ch === '@' ? 'at' : ch === '.' ? 'dot' : ch))
    .join(', ');
}

export function declinesEmail(text: string): boolean {
  return /\b(no email|don'?t have (an )?email|rather not|don'?t want to (give|share)|no thanks|not giving)\b/i.test(text);
}

export function followUpEmailAsk(): string {
  return "What's the best email to send you some examples of our work?";
}

export function followUpEmailConfirm(email: string): string {
  return `Let me read that back: ${spellEmailForSpeech(email)}. Did I get that right?`;
}
