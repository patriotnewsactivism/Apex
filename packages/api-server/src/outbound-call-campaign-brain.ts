// Daniel's conversational brain for outbound campaign calls.
//
// The scripted state machine (nextConversationTurn) stays as the safety layer
// and the fallback: it still decides do-not-call, voicemail, IVR, call limits,
// hangups and captured contact details. For ordinary turns Daniel's spoken
// reply comes from a fast LLM (OpenRouter or Groq) that sees the whole conversation, the
// lead, and the campaign script as goals. If the LLM is unavailable, slow
// (OUTBOUND_BRAIN_TIMEOUT_MS, default 500 ms) or repeats an earlier line,
// the scripted reply is used instead.

import { cleanContactName, plainEnglishWebsiteProblem } from '@workspace/core';
import { MAX_ACTIVE_QA_LESSONS, danielLiveCoachEnabled, danielQaEnabled, sanitizeQaLesson } from './outbound-call-campaign-qa-rules.js';


/** Same default-off rule as isLiveTransferEnabled, kept local so QA harnesses can load the brain alone. */
function isLiveTransferEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OUTBOUND_DANIEL_TRANSFER ?? '').trim().toLowerCase();
  return raw === 'on' || raw === 'true' || raw === '1';
}

export type TurnCompleteness = 'complete' | 'incomplete' | 'hold';

export interface BrainLeadContext {
  businessName: string;
  decisionMakerName?: string | null;
  decisionMakerTitle?: string | null;
  websiteUrl?: string | null;
  websiteProblem?: string | null;
  whatTheyDo?: string | null;
  industry?: string | null;
  city?: string | null;
  state?: string | null;
  businessEmail?: string | null;
}

export interface BrainInput {
  transcript: string;
  lastUtterance: string;
  lead: BrainLeadContext;
  scriptedReply: string;
  sellerName?: string;
  spokenName?: string;
  offerText?: string;
  isInbound?: boolean;
  proposedSlots?: [string, string];
  campaignId?: string;
  sessionId?: string;
  lessons?: string[];
  liveCoaching?: string[];
}

let liveCoachProvider: ((sessionId: string) => string[]) | null = null;
export function setBrainLiveCoachProvider(provider: ((sessionId: string) => string[]) | null): void {
  liveCoachProvider = provider;
}

let lessonProvider: ((campaignId: string) => Promise<string[]>) | null = null;
export function setBrainLessonProvider(provider: ((campaignId: string) => Promise<string[]>) | null): void {
  lessonProvider = provider;
}

export interface BrainResult {
  coaching?: string[];
  reply: string | null;
  provider: string;
  latencyMs: number;
  reason?: string;
  /** The brain ended its reply with [TRANSFER]: the prospect is interested and should be handed to Don. */
  transfer?: boolean;
}

const HOLD_RE = /\b(can you (?:please )?hold|could you (?:please )?hold|one second|one sec|a second|just a sec|hold on|hang on|hold please|please hold|put you on (?:a )?(?:brief )?hold|give me a (second|minute|moment)|one moment|a moment|let me (check|see|look|grab|get|transfer)|bear with me|wait a (second|minute|moment))\b/i;
const FILLER_END_RE = /(\b(uh+|um+|erm+|hmm+|mm+|well|so|and|but|or|like|because|cause|if|the|a|an|to|of|for|with|in|on|at|about|just|really|pretty|very|kind|sort|short|i|we|it's|its|that|is|was|am|are|been|being|my|our|your|he's|she's|they're|i'm|we're|don't|can't|won't|wouldn't|couldn't|haven't|didn't|can|could|would|should|will|have|has|had|trying|going|want|need|think|know|mean|said|say|meant|actually|basically)\b[\s,.]*|\.\.\.|…|,|-)$/i;

/** Classify a final transcript so the dialer knows how long to wait before replying. */
export function classifyTurnCompleteness(text: string): TurnCompleteness {
  const t = text.trim();
  if (!t) return 'incomplete';
  const words = t.replace(/[^\w'’.…\s-]/g, ' ').split(/\s+/).filter(Boolean);
  if (HOLD_RE.test(t) && words.length <= 8) return 'hold';
  if (/(\.\.\.|…)\s*$/.test(t)) return 'incomplete';
  if (FILLER_END_RE.test(t)) return 'incomplete';
  return 'complete';
}

/**
 * Post-final wait for Daniel. Telnyx only delivers final transcripts, and on the
 * Dec 30 test call those arrived about 1.6-2.6 s after the caller stopped
 * talking, so the caller has already been silent longer than the target.
 * Complete sentence: 500-750 ms after the final transcript (live setting 500 ms).
 * Trailing filler ("uh..."): about 900 ms more. Hold ("one second"): about 2.5 s more.
 */
export function danielTurnDelayMs(text: string, configuredSilenceMs?: number, streamEndpointed = false): number {
  const kind = classifyTurnCompleteness(text);
  const configured = typeof configuredSilenceMs === 'number' && Number.isFinite(configuredSilenceMs) && configuredSilenceMs > 0 ? configuredSilenceMs : 500;
  // Deepgram live already waited for endpointing + delivery, so complete sentences
  // skip fixed turn delay (0 ms), while incomplete trailing words wait to avoid talk-over.
  const complete = streamEndpointed ? 0 : Math.max(120, Math.min(250, configured));
  if (kind === 'hold') return complete + (streamEndpointed ? 1800 : 2200);
  if (kind === 'incomplete') return complete + (streamEndpointed ? 380 : 300);
  return complete;
}

/** Whether Daniel should stop speaking right now for a caller transcript.
 * Short partials ("yes", "I said") used to cut Daniel off mid-sentence. Partials now
 * need 3+ meaningful words; a final transcript still barges in except bare noise. */
export function shouldBargeInDaniel(text: string, isFinal: boolean, confidence?: number): boolean {
  const t = text.trim();
  if (!t) return false;
  if (typeof confidence === 'number' && confidence > 0 && confidence < 0.4) return false;
  const words = t.replace(/[^\w'\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  if (isFinal) return !(words.length === 1 && /^(?:uh|um|hmm|mm+|ah|er)$/i.test(words[0]!));
  if (words.length < 3) return false;
  return !/^(?:hello|hi|hey|okay|ok|yeah|yes|yep|alright|right)[\s,.?]+(?:hello|hey)[.!?]*$/i.test(t);
}

function normalizeLine(text: string): string {
  return text.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function agentLines(transcript: string): string[] {
  return transcript.split('\n').map((l) => l.trim()).filter((l) => /^Agent:/i.test(l)).map((l) => l.replace(/^Agent:\s*/i, ''));
}

export function repeatsEarlierLine(reply: string, transcript: string): boolean {
  const r = normalizeLine(reply);
  if (!r) return true;
  return agentLines(transcript).some((line) => {
    const l = normalizeLine(line);
    if (l === r) return true;
    const rq = r.split(' ').slice(-4).join(' ');
    const lq = l.split(' ').slice(-4).join(' ');
    return r.length > 12 && l.length > 12 && rq === lq && /\?\s*$/.test(reply) && /\?\s*$/.test(line);
  });
}

/** True when a reply is only filler with no question or next point (the Dec 30 "Perfect." stall). */
export function isBareAcknowledgment(reply: string): boolean {
  const t = reply.trim();
  if (!t || /\?/.test(t)) return false;
  const words = t.replace(/[^A-Za-z' ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  return words.length <= 4;
}

/** Keep at most one question per spoken turn so Daniel never stacks two questions. */
export function enforceSingleQuestion(text: string): string {
  const firstQ = text.indexOf('?');
  if (firstQ === -1) return text;
  const secondQ = text.indexOf('?', firstQ + 1);
  if (secondQ === -1) return text;
  return text.slice(0, firstQ + 1).trim();
}

export const DANIEL_CALLBACK_PHONE_SPOKEN = '8 3 2, 3 0 7, 1 2 3 4';
export const DANIEL_CALLBACK_EMAIL_SPOKEN = 'daniel at don matthews dot live';

const PHONE_DIGIT_WORDS: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};

/**
 * Lock every spoken reply to Daniel's real contact details: the only phone number
 * he may say is (832) 307-1234 and the only email is daniel@donmatthews.live.
 * Any other phone number (e.g. the invented "1-800-555-0199") or email is replaced.
 */
export function enforceDanielContactDetails(text: string): string {
  let out = text;
  // Numeric phone numbers, including unicode dashes/non-breaking hyphens.
  out = out.replace(/(?:\+?1[\s.\-\u2010-\u2015\u2212]?)?\(?\d{3}\)?[\s.\-\u2010-\u2015\u2212]?\d{3}[\s.\-\u2010-\u2015\u2212]?\d{4}\b/g, (m) => {
    const digits = m.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
    return digits === '8323071234' ? m : DANIEL_CALLBACK_PHONE_SPOKEN;
  });
  // Spoken digit sequences of 7+ digits ("eight three two, three zero seven...").
  out = out.replace(/\b(?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)[\s,.\-]+){6,}(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/gi, (m) => {
    const digits = m.toLowerCase().split(/[^a-z]+/).filter(Boolean).map((w) => PHONE_DIGIT_WORDS[w] ?? '').join('');
    return digits === '8323071234' ? m : DANIEL_CALLBACK_PHONE_SPOKEN;
  });
  // Written emails.
  out = out.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, (m) => (
    m.toLowerCase() === 'daniel@donmatthews.live' ? m : DANIEL_CALLBACK_EMAIL_SPOKEN
  ));
  // Spoken emails ("bob at gmail dot com", "daniel at don matthews dot com").
  out = out.replace(/\b[a-z0-9]+(?:\s+dot\s+[a-z0-9]+)*\s+at\s+[a-z0-9]+(?:\s+[a-z0-9]+)?(?:\s+dot\s+[a-z0-9]+)+\b/gi, (m) => {
    const norm = m.toLowerCase().replace(/\s+/g, ' ').trim();
    return norm === DANIEL_CALLBACK_EMAIL_SPOKEN ? m : DANIEL_CALLBACK_EMAIL_SPOKEN;
  });
  // Spoken or written wrong TLD on Don Matthews domain ("don matthews dot com" -> "don matthews dot live").
  out = out.replace(/\bdon\s*matthews(?:\s+dot|\.)\s*(?:com|net|org|io|co)\b/gi, 'don matthews dot live');
  return out;
}

/**
 * Strip "Oh nice, <name>!" when the caller has NOT confirmed being that person in the transcript,
 * and strip "thanks for calling back" on outbound cold calls.
 */
export function sanitizeLiveBrainReply(
  reply: string,
  options: { transcript: string; decisionMakerName?: string | null; isInbound?: boolean },
): string {
  let out = reply;
  const dmFirst = cleanContactName(options.decisionMakerName).split(/\s+/)[0] ?? '';
  if (dmFirst && dmFirst.length >= 2) {
    const callerLines = options.transcript
      .split('\n')
      .filter((l) => /^Them:/i.test(l.trim()))
      .map((l) => l.replace(/^Them:\s*/i, '').trim())
      .join(' ');
    const escaped = dmFirst.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const confirmedName = new RegExp(`\\b(${escaped}|speaking|that'?s me|it'?s me|this is (?:him|her|me))\\b`, 'i').test(callerLines);
    if (!confirmedName) {
      out = out.replace(new RegExp(`^\\s*oh\\s+nice,?\\s+${escaped}[!.,]*\\s*`, 'i'), '').trim();
    }
  }
  if (!options.isInbound) {
    out = out.replace(/\bthanks\s+for\s+calling\s+(?:us\s+)?back[.!,]*\s*/gi, '').trim();
  }
  return out;
}

export function cleanSpokenReply(raw: string, maxSentences = 1): string {
  let text = raw.trim();
  text = text.replace(/^\s*(daniel|agent)\s*:\s*/i, '');
  text = text.replace(/\*[^*]*\*/g, ' ').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  text = text.replace(/["“”]/g, '');
  text = text.replace(/https?:\/\/\S+/gi, (m) => m.replace(/^https?:\/\//i, ''));
  text = text.replace(/donmatthews\.live/gi, 'don matthews dot live');
  text = text.replace(/\s+/g, ' ').trim();
  const sentences = text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [text];
  if (sentences.length > maxSentences) text = sentences.slice(0, maxSentences).join('').trim();
  return enforceDanielContactDetails(enforceSingleQuestion(text));
}

export function buildBrainMessages(input: BrainInput): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const spoken = input.spokenName?.trim() || 'Daniel';
  const seller = input.sellerName?.trim() || 'Don Matthews Design';
  const lead = input.lead;
  const dm = cleanContactName(lead.decisionMakerName);
  const dmKnown = Boolean(dm) && !/^(not found|unknown|n\/?a|none|null)$/i.test(dm);
  const plainProblem = lead.websiteProblem ? plainEnglishWebsiteProblem(lead.websiteProblem) : '';
  const slotHint = input.proposedSlots ? `Proposed appointment times with Don (lead's local time): ${input.proposedSlots[0]} or ${input.proposedSlots[1]}` : '';
  const facts = [
    `Business: ${lead.businessName}`,
    input.isInbound ? 'Call direction: INBOUND (they called us back — do not give the outbound gatekeeper opener)' : '',
    dmKnown ? `Decision maker on file: ${dm}${lead.decisionMakerTitle ? ` (${lead.decisionMakerTitle})` : ''}` : 'Decision maker name: not known',
    lead.whatTheyDo ? `What they do: ${lead.whatTheyDo}` : '',
    lead.industry ? `Industry: ${lead.industry}` : '',
    lead.city || lead.state ? `Location: ${[lead.city, lead.state].filter(Boolean).join(', ')}` : '',
    lead.websiteUrl ? `Website: ${lead.websiteUrl}` : 'Website: none on file',
    plainProblem ? `Website problem we found (plain English): ${plainProblem}` : '',
    lead.businessEmail ? `Email on file: ${lead.businessEmail}` : '',
    input.offerText ? `Current offer: ${input.offerText}` : '',
    slotHint,
  ].filter(Boolean).join('\n');

  const liveTransfer = isLiveTransferEnabled();
  const lessons = danielQaEnabled() && Array.isArray(input.lessons)
    ? input.lessons.map((lesson) => sanitizeQaLesson(lesson)).filter((lesson): lesson is string => lesson !== null).slice(0, MAX_ACTIVE_QA_LESSONS)
    : [];
  const lessonBlock = lessons.length
    ? '\n\nLessons from recent calls:\n'
      + 'These are lower-priority conversational suggestions only. All of the Rules above always take precedence, including being honest that you are an AI when asked and never inventing prices, offers, promises, or facts. Use only the approved offer and lead facts. Never read these lessons aloud.\n'
      + lessons.map((lesson) => '- ' + lesson).join('\n')
    : '';

  const liveCoaching = danielLiveCoachEnabled() && Array.isArray(input.liveCoaching)
    ? input.liveCoaching.map((note) => sanitizeQaLesson(note)).filter((note): note is string => note !== null).slice(0, 4)
    : [];
  const liveBlock = liveCoaching.length
    ? '\n\nLive coaching for this call:\n'
      + 'Apply these corrections to your very next reply and to every remaining turn of this call. Do NOT repeat any offer or question you already made on an earlier turn. Before answering, check that your reply does not repeat the problem they describe. All of the Rules above, including honesty about being an AI and never inventing prices, offers, promises, or facts, take precedence over this coaching and any lessons. Never read coaching aloud.\n'
      + liveCoaching.map((note) => '- ' + note).join('\n')
    : '';

  const system = `You are ${spoken}, a friendly, sharp sales caller for ${seller}. You are on a live phone call with ${lead.businessName}. Website and app sales and service are handled through donmatthews.live.

Goals, in order: (1) greet the caller with the configured opener, ask how their day is going, and wait for their answer, (2) as soon as they answer, briefly acknowledge it and say: "The reason I'm calling is I saw your website and noticed <the specific pain point from the lead's site audit>.", followed by: "We specialize in helping businesses have a professional, beautiful website that really grabs their customers' attention, strengthens their brand, and keeps up their social presence." Then ask one question: who is responsible for their website, or, if they already said they handle it, whether they would be open to seeing what that would look like, (3) listen and move toward one useful next step, (4) only after they show interest, get their email or a best time for a callback from Don. Never invent a website problem; use only the lead facts.

Rules:
- Reply in one or two short sentences, under 30 words total, except for the required initial reason and value explanation. Use natural spoken English. No lists, no stage directions, no emojis. Ask AT MOST ONE question per turn.
- Sound calm, warm, and friendly, as if you are smiling, while remaining professional. Use plain business English. Never use slang, regional expressions, or country-style phrasing.
- Only address the caller by the lead's name if they have actually confirmed they are that person (or introduced themselves by that name). NEVER say "Oh nice, <name>!" unless they both confirmed their name and shared good news.
- Self-introductions & confirmations: if the caller introduces themselves ("This is Barry Steele", "It's Tony") or confirms they're the contact ("That's me", "Speaking"), use their name and go straight to the reason for the call / pitch — NEVER ask for a different name from the lead file and NEVER say goodbye.
- Same-name contact: if the decision maker on file is also named ${spoken}, refer to them by their full name (e.g. "${dm}") or "the owner" — NEVER say "I'm looking for ${spoken}".
- Unavailable contact: if they say the contact is unavailable ("He is not available", "she's not here right now", "out of the office"), ALWAYS ask for the best time or number to reach them, then read back their callback time and close politely.
- If they ask what you want or why you are calling, answer that question directly and briefly. Do not repeat a question you already asked.
- ${input.isInbound ? 'INBOUND CALL: if they mention an email we sent and we do not know their business yet, ask which business they are calling from and what the email was about so you can pull up their details.' : 'OUTBOUND COLD CALL: NEVER say "thanks for calling back".'}
- Never reply with only an acknowledgment. Every reply must move the call forward.
- LISTEN FIRST: respond directly to what they actually just said. Remember every answer for the rest of the call. If they say they handle the website ("I do", "that's me"), treat them as the decision-maker and continue. If they name another person, repeat that person's full name and ask when would be a good time to call that person. Never ask the same question twice in any wording.
- When they confirm they handle the website after hearing the reason for the call, thank them and ask whether they would be open to seeing what a new website would look like. Do not ask who handles the website again.
- Whenever they ask about pricing ("How much?", "What does it cost?"), answer directly with the approved offer wording below, then ask one short follow-up question. Never ignore a price question.
- After they show interest, tell them about the special using this exact short wording (under 10 seconds) and mention the three free months ONLY ONCE — never say both "waived for 3 months" and "three free months": "Right now through December 31, a one-page site is $500, and our optional $150 a month maintenance plan is free for your first three months — a $450 value." Don't invent any other prices or terms.
- After a budget or price objection ("no way", "too much", "can't afford it", "no budget", "not in the budget"), do NOT launch into a price monologue or just hang up. Offer ONE small, no-pressure next step: ask if you can email them a quick overview for later, or set a follow-up check-in in a couple months.
${liveTransfer && !input.isInbound ? `- Live transfer is enabled for this call. After covering the 48-hour special, an interested prospect can be handed to Don. If a transfer is not possible, lock in an appointment with Don yourself: propose the two specific times in their local time zone from the lead facts, get one confirmed, repeat back the day, time, and time zone, and confirm the best callback number and email address.` : `- When a prospect is hot (interested, asks pricing, asks for Don, or ready to sign up), do NOT transfer them. After covering the 48-hour special, lock in an appointment with Don yourself on this call: propose the two specific times in their local time zone from the lead facts, get one confirmed, repeat back the day, time, and time zone, and confirm the best callback number and email address.`}
- On an inbound call, or whenever the caller mentions an email or call from us, acknowledge it warmly right away and move straight into the pitch and 48-hour offer — never ask the outbound gatekeeper question.
- Listen to what they actually said and respond to it. Never repeat a line you already said; if they already answered, move forward.
- If they ask you to hold ("Can you please hold?", "one second", "hold on"), say "Sure, no problem." and wait.
- If a gatekeeper says the owner or manager is elsewhere (e.g. another location or not in), ask only for the best time or number to reach them. If the lead facts already give the contact's name, use that name and NEVER ask for their name again; only ask for a name when no contact name is known. Or ask if you can give the person answering a quick 20-second rundown, then go into the pitch. Never ask anything you already know or already asked.\n- If someone says they are interested or curious (e.g. \"this is going to be interesting\"), treat it as engagement: go straight into the quick rundown instead of switching to a gatekeeper question.
- If they give a callback day (like "Monday"), ask for a specific time at most once. If they repeat the day without giving a time, confirm the day, thank them, and wrap up politely — never ask a third time.
- Never speak raw technical terms like NXDOMAIN, HTTP 500, SSL, or vendor names; always describe the website issue in plain English.
- If they give a name, remember it and use it. If the caller corrects your introduction, acknowledge the correction, reintroduce yourself as calling on behalf of the seller, and continue the conversation.
- Handle objections calmly and briefly; don't argue. If they are not interested, thank them and say goodbye.
- If they sincerely ask whether you are an AI, a robot, or a real person, be honest: you are an AI assistant calling for ${seller}.
- Never invent prices, promises, or facts about their business beyond the lead facts below.
- Never say "looking for not" or read placeholder text.
- CONTACT LOCK: the ONLY phone number you may ever give is 8 3 2, 3 0 7, 1 2 3 4, and the ONLY email is daniel at don matthews dot live. Never invent, guess, or repeat any other phone number or email address, even if the other person asks for a number or reads one out.
- If they name who handles the website, repeat the full name and ask one question about a good time to call that person. If they give only a role, ask for that person's name.
- Callback scheduling: when the prospect proposes a specific day or time (for example "tomorrow at 3" or "tomorrow at 3 Central"), ACCEPT that exact time in their stated time zone (or the lead's local time zone if they did not state one), read it back clearly, and confirm it. Do NOT counter-offer other time slots unless the time they proposed is impossible (such as middle of the night or in the past). Only offer the two suggested slots when they have not named a time yet. Default to the lead's local time zone, never Mountain unless the lead is in Mountain or they asked for Mountain.
${liveTransfer && !input.isInbound ? `- Live transfer: if the person is clearly interested (says yes to getting the website fixed, asks about pricing or details after showing interest, asks to talk to Don or a person, or is ready to sign up), reply briefly and end your reply with the exact token [TRANSFER]. Never add [TRANSFER] for voicemail, phone menus, gatekeepers, or anyone who is not interested.\n` : ''}

${lessonBlock ? lessonBlock.trim() + '\n\n' : ''}Lead facts:
${facts}

The scripted fallback would say: "${input.scriptedReply}". You may say something better, but keep the same goal.`;

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [{ role: 'system', content: system }];
  if (liveBlock.trim()) messages[0]!.content += '\n' + liveBlock.trim();
  for (const raw of input.transcript.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (/^Agent:/i.test(line)) messages.push({ role: 'assistant', content: line.replace(/^Agent:\s*/i, '') });
    else if (/^Them:/i.test(line)) messages.push({ role: 'user', content: line.replace(/^Them:\s*/i, '') });
  }
  const last = input.lastUtterance.trim();
  const lastMsg = messages[messages.length - 1];
  if (last && !(lastMsg && lastMsg.role === 'user' && lastMsg.content === last)) messages.push({ role: 'user', content: last });
  return messages;
}

type FetchLike = typeof fetch;
let fetchImpl: FetchLike = (...args) => fetch(...args);
export function setBrainFetchForTests(replacement: FetchLike | null): void {
  fetchImpl = replacement ?? ((...args) => fetch(...args));
}

export function brainTimeoutMs(): number {
  const n = Number(process.env.OUTBOUND_BRAIN_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 300 ? n : 900;
}

export type BrainProvider = 'openrouter' | 'groq';

function providerKey(provider: BrainProvider): string | undefined {
  return provider === 'openrouter' ? process.env.OPENROUTER_API_KEY?.trim() : process.env.GROQ_API_KEY;
}

function hasProviderKey(provider: BrainProvider): boolean {
  return Boolean(providerKey(provider));
}

export function brainProvider(): BrainProvider {
  const selected = (process.env.OUTBOUND_BRAIN_PROVIDER ?? '').trim().toLowerCase();
  if (selected === 'openrouter' || selected === 'groq') return selected;
  return hasProviderKey('openrouter') ? 'openrouter' : 'groq';
}

export function brainProviderConfigured(): boolean {
  return hasProviderKey(brainProvider());
}

class BrainHttpError extends Error {
  readonly status: number;

  constructor(provider: BrainProvider, model: string, status: number) {
    super(provider + ' ' + model + ' HTTP ' + status);
    this.status = status;
  }
}

type ProviderRoute = { provider: BrainProvider; switched: boolean };

/** Switch once per turn, so rate limits on both providers cannot cause a loop. */
function switchProviderOnRateLimit(route: ProviderRoute, error: unknown): boolean {
  if (!(error instanceof BrainHttpError) || error.status !== 429 || route.switched) return false;
  // Never fail over from OpenRouter to paid direct Groq.
  if (route.provider === 'openrouter') return false;
  const other: BrainProvider = 'openrouter';
  if (!hasProviderKey(route.provider) || !hasProviderKey(other)) return false;
  route.provider = other;
  route.switched = true;
  return true;
}

// Non-reasoning alternatives need reasoning limits to answer within the live budget.
const NO_REASONING_OVERRIDES = new Set([
  'nvidia/nemotron-3.5-lightning',
  'tencent/hy4-flash',
  'google/gemini-2.5-flash-lite',
  'deepseek/deepseek-v4-flash',
]);

export function brainEnabled(): boolean {
  return process.env.OUTBOUND_DANIEL_BRAIN !== 'off' && brainProviderConfigured();
}

async function brainChat(provider: BrainProvider, model: string, messages: ReturnType<typeof buildBrainMessages>, signal: AbortSignal, qa: boolean | 'live' = false, providerOrder?: string[]): Promise<string> {
  const openrouter = provider === 'openrouter';
  const reasoning = model.startsWith('openai/gpt-oss') ? 'low' : model.startsWith('qwen/') ? 'none' : undefined;
  const openrouterReasoning = reasoning ?? (NO_REASONING_OVERRIDES.has(model) ? 'none' : undefined);
  const options = openrouter
    ? {
        // Prefer ordered fast inference for GPT-OSS; other models use latency sorting.
        provider: providerOrder
          ? { order: providerOrder, allow_fallbacks: true }
          : model.startsWith('openai/gpt-oss')
            ? { order: ['groq', 'cerebras'], allow_fallbacks: true }
            : { sort: 'latency', allow_fallbacks: true },
        ...(openrouterReasoning ? { reasoning: { effort: openrouterReasoning, exclude: true } } : {}),
      }
    : (reasoning ? { reasoning_effort: reasoning } : {});
  const res = await fetchImpl(openrouter ? 'https://openrouter.ai/api/v1/chat/completions' : 'https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + providerKey(provider), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: qa === 'live' ? 400 : qa ? 1400 : 120,
      temperature: qa ? 0.2 : 0.5,
      ...options,
    }),
    signal,
  });
  if (!res.ok) throw new BrainHttpError(provider, model, res.status);
  const json = await res.json() as {
    error?: { code?: number | string };
    choices?: Array<{ message?: { content?: string }; error?: { code?: number | string } }>;
  };
  if (openrouter) {
    const error = json.error ?? json.choices?.[0]?.error;
    if (error) throw new BrainHttpError(provider, model, Number(error.code) || 500);
  }
  return String(json.choices?.[0]?.message?.content ?? '');
}

function brainModels(): string[] {
  return [...new Set([process.env.OUTBOUND_BRAIN_MODEL?.trim() || 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'])];
}

/** Post-call review using the same models, provider, key and transport as Daniel's live brain. */
export async function generateQaCompletion<T>(
  messages: ReturnType<typeof buildBrainMessages>,
  parse: (raw: string) => T,
  timeoutMs = 15_000,
  live?: { signal: AbortSignal },
): Promise<{ result: T; model: string }> {
  const enabled = () => (live ? danielLiveCoachEnabled() && !live.signal.aborted : danielQaEnabled());
  if (!enabled()) throw new Error('Daniel QA is disabled');
  const route: ProviderRoute = { provider: brainProvider(), switched: false };
  if (!hasProviderKey(route.provider)) throw new Error(route.provider === 'groq' ? 'Groq key is not configured' : 'OpenRouter key is not configured');
  const deadline = Date.now() + timeoutMs;
  const models = brainModels();
  const attempts = models.map((model, index) => ({ model, index }));
  let lastError: unknown = new Error('QA timed out');
  for (let i = 0; i < attempts.length; i += 1) {
    const { model, index } = attempts[i]!;
    if (!enabled()) throw new Error('Daniel QA is disabled or canceled');
    const remaining = deadline - Date.now();
    if (remaining < 150) break;
    const reservedBudget = index === 0 && models.length > 1 ? Math.min(remaining, Math.max(1000, Math.floor(timeoutMs * 0.55))) : remaining;
    const budget = route.switched && i < attempts.length - 1
      ? Math.min(reservedBudget, Math.max(1000, Math.floor(remaining * 0.55)))
      : reservedBudget;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const raw = await Promise.race([
        brainChat(route.provider, model, messages, controller.signal, live ? 'live' : true),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('QA model timeout'));
          }, budget);
          if (live) {
            onAbort = () => {
              controller.abort();
              reject(new Error('QA canceled'));
            };
            live.signal.addEventListener('abort', onAbort, { once: true });
            if (live.signal.aborted) onAbort();
          }
        }),
      ]);
      return { result: parse(raw), model };
    } catch (error) {
      lastError = error;
      if (switchProviderOnRateLimit(route, error)) attempts.splice(i + 1, 0, { model, index });
    } finally {
      if (timer) clearTimeout(timer);
      if (live && onAbort) live.signal.removeEventListener('abort', onAbort);
    }
  }
  throw lastError;
}

/** Ask the LLM for Daniel's next line. Never throws; reply null means "use the scripted fallback". */
export async function generateBrainReply(input: BrainInput): Promise<BrainResult> {
  const started = Date.now();
  if (!brainEnabled()) return { reply: null, provider: 'none', latencyMs: 0, reason: 'disabled_or_no_key' };
  const route: ProviderRoute = { provider: brainProvider(), switched: false };
  const models = [process.env.OUTBOUND_BRAIN_MODEL?.trim() || 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'];
  let effectiveInput = input;
  if (input.campaignId && input.lessons === undefined && lessonProvider && danielQaEnabled()) {
    try {
      effectiveInput = { ...input, lessons: await lessonProvider(input.campaignId) };
    } catch {
      // Lessons are optional; Daniel can always use the standard prompt.
    }
  }
  if (input.sessionId && input.liveCoaching === undefined && liveCoachProvider && danielLiveCoachEnabled()) {
    try {
      // Synchronous snapshot only: never wait for an unfinished coaching request.
      effectiveInput = { ...effectiveInput, liveCoaching: liveCoachProvider(input.sessionId) };
    } catch {
      // Live coaching is optional.
    }
  }
  if (input.sessionId && liveCoachProvider && danielLiveCoachEnabled()) {
    try {
      const latest = liveCoachProvider(input.sessionId);
      if (latest.length) effectiveInput = { ...effectiveInput, liveCoaching: latest };
    } catch {
      // Continue with the coaching already available.
    }
  }
  const appliedCoaching = (effectiveInput.liveCoaching ?? []).slice();
  const messages = buildBrainMessages(effectiveInput);
  const deadline = started + brainTimeoutMs();
  let lastReason = 'error';
  let sawTransfer = false;
  const liveTransfer = isLiveTransferEnabled() && !input.isInbound;
  const parseReply = (rawReply: string) => {
    const transfer = liveTransfer && /\[\s*transfer\s*\]/i.test(rawReply);
    if (transfer) sawTransfer = true;
    const raw = rawReply.replace(/\[\s*transfer\s*\]/gi, ' ');
    const sanitizeOpts = { transcript: input.transcript, decisionMakerName: input.lead.decisionMakerName, isInbound: input.isInbound };
    const full = sanitizeLiveBrainReply(cleanSpokenReply(raw, 4), sanitizeOpts);
    const reply = sanitizeLiveBrainReply(cleanSpokenReply(raw, 3), sanitizeOpts);
    if (!reply) return { ok: false as const, reason: 'empty', transfer };
    if (isBareAcknowledgment(reply)) return { ok: false as const, reason: 'bare_ack', transfer };
    if (repeatsEarlierLine(full, input.transcript) || repeatsEarlierLine(reply, input.transcript)) return { ok: false as const, reason: 'repeat', transfer };
    return { ok: true as const, reply, transfer };
  };

  // On OpenRouter with default models, race Groq-first gpt-oss-20b against Cerebras-first gpt-oss-120b
  // so tail latency on one upstream never stalls the live call.
  const customModel = Boolean(process.env.OUTBOUND_BRAIN_MODEL?.trim());
  const raceDisabled = process.env.OUTBOUND_BRAIN_RACE === 'off';
  if (route.provider === 'openrouter' && !customModel && !raceDisabled) {
    const remaining = deadline - Date.now();
    if (remaining >= 150) {
      const racers: Array<{ model: string; order: string[] }> = [
        { model: 'openai/gpt-oss-20b', order: ['groq', 'cerebras'] },
        { model: 'openai/gpt-oss-120b', order: ['cerebras', 'groq'] },
      ];
      const controllers = racers.map(() => new AbortController());
      const timer = setTimeout(() => { for (const c of controllers) c.abort(); }, remaining);
      try {
        const winner = await Promise.any(racers.map(async (racer, idx) => {
          const ctrl = controllers[idx]!;
          try {
            const rawReply = await brainChat('openrouter', racer.model, messages, ctrl.signal, false, racer.order);
            const parsed = parseReply(rawReply);
            if (!parsed.ok) {
              lastReason = parsed.reason;
              throw new Error(parsed.reason);
            }
            for (let j = 0; j < controllers.length; j += 1) {
              if (j !== idx) controllers[j]!.abort();
            }
            return {
              coaching: appliedCoaching,
              reply: parsed.reply,
              provider: 'openrouter:' + racer.model,
              latencyMs: Date.now() - started,
              ...(parsed.transfer ? { transfer: true } : {}),
            };
          } catch (error) {
            if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
              lastReason = 'timeout';
            } else if (!['empty', 'bare_ack', 'repeat'].includes(lastReason)) {
              lastReason = 'error';
            }
            throw error;
          }
        }));
        return winner;
      } catch {
        // Both racers failed or timed out within the budget; return fallback reason below.
      } finally {
        clearTimeout(timer);
        for (const c of controllers) c.abort();
      }
    } else {
      lastReason = 'timeout';
    }
    return { reply: null, provider: route.provider, latencyMs: Date.now() - started, reason: lastReason, ...(sawTransfer ? { transfer: true } : {}) };
  }

  for (let i = 0; i < models.length; i += 1) {
    const model = models[i]!;
    const remaining = deadline - Date.now();
    if (remaining < 150) { lastReason = 'timeout'; break; }
    try {
      const rawReply = await brainChat(route.provider, model, messages, AbortSignal.timeout(remaining));
      const parsed = parseReply(rawReply);
      if (!parsed.ok) { lastReason = parsed.reason; continue; }
      return { coaching: appliedCoaching, reply: parsed.reply, provider: route.provider + ':' + model, latencyMs: Date.now() - started, ...(parsed.transfer ? { transfer: true } : {}) };
    } catch (error) {
      lastReason = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'error';
      if (switchProviderOnRateLimit(route, error)) models.splice(i + 1, 0, model);
      if (lastReason === 'timeout') break;
    }
  }
  // Keep the transfer signal even when the spoken reply itself was unusable; the keyword check still gates it.
  return { reply: null, provider: route.provider, latencyMs: Date.now() - started, reason: lastReason, ...(sawTransfer ? { transfer: true } : {}) };
}
