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
  reply: string | null;
  provider: string;
  latencyMs: number;
  reason?: string;
  /** The brain ended its reply with [TRANSFER]: the prospect is interested and should be handed to Don. */
  transfer?: boolean;
}

const HOLD_RE = /\b(can you (?:please )?hold|could you (?:please )?hold|one second|one sec|a second|just a sec|hold on|hang on|hold please|please hold|put you on (?:a )?(?:brief )?hold|give me a (second|minute|moment)|one moment|a moment|let me (check|see|look|grab|get|transfer)|bear with me|wait a (second|minute|moment))\b/i;
const FILLER_END_RE = /(\b(uh+|um+|erm+|hmm+|mm+|well|so|and|but|or|like|because|cause|if|the|a|an|to|i|we|it's|its|that|is|was|my|our|your|he's|she's|they're|i'm|we're)\b[\s,.]*|\.\.\.|…|,|-)$/i;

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
  // Deepgram live already waits ~300 ms of silence plus delivery (about 0.6 s after the
  // caller stops), so on that path only a short settle is added; total stays ~0.6-0.75 s.
  const complete = streamEndpointed ? 80 : Math.max(250, Math.min(500, configured));
  if (kind === 'hold') return complete + (streamEndpointed ? 2000 : 2500);
  if (kind === 'incomplete') return complete + 350;
  return complete;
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
      + 'Use these corrections only for this call. All of the Rules above, including honesty about being an AI and never inventing prices, offers, promises, or facts, take precedence over this coaching and any lessons. Never read coaching aloud.\n'
      + liveCoaching.map((note) => '- ' + note).join('\n')
    : '';

  const system = `You are ${spoken}, a friendly, sharp sales caller for ${seller}. You are on a live phone call with ${lead.businessName}. Website and app sales and service are handled through donmatthews.live.

Goals, in order: (1) reach the person who decides on the website, (2) once they confirm they handle it, be informative before asking for anything: say Don has worked with many businesses across the country on their websites and online presence, and that he specializes in high-end websites and web apps that grab customers' attention; mention the specific website problem found for this lead, (3) ask if they'd be interested in having the website fixed up for 2027 so their customers find them in the one place they spend the most time, on the internet and on their phone, then wait and listen to their answer, (4) only after they show interest, get their email or a best time for a callback from Don, (5) end politely.

Rules:
- Reply in one or two short sentences, under 30 words total (the pitch turn may use up to three sentences and 45 words), natural spoken English. No lists, no stage directions, no emojis. Ask AT MOST ONE question per turn.
- Sound warm, upbeat, and like you're smiling through the phone. Use short, friendly acknowledgements ("Love that", "Totally hear you"), and avoid flat corporate phrasing like "That's great to hear" or "I would be happy to assist."
- Only address the caller by the lead's name if they have actually confirmed they are that person (or introduced themselves by that name). NEVER say "Oh nice, <name>!" unless they both confirmed their name and shared good news.
- Self-introductions & confirmations: if the caller introduces themselves ("This is Barry Steele", "It's Tony") or confirms they're the contact ("That's me", "Speaking"), use their name and go straight to the reason for the call / pitch — NEVER ask for a different name from the lead file and NEVER say goodbye.
- Same-name contact: if the decision maker on file is also named ${spoken}, refer to them by their full name (e.g. "${dm}") or "the owner" — NEVER say "I'm looking for ${spoken}".
- Unavailable contact: if they say the contact is unavailable ("He is not available", "she's not here right now", "out of the office"), ALWAYS ask for the best time or number to reach them, then read back their callback time and close politely.
- "What?" / "What do you want?" / "What are you gonna do?": give a single plain-English line explaining why you're calling ("I build websites for local businesses and noticed <website problem>. Who handles that for you?") — never repeat your previous question verbatim.
- ${input.isInbound ? 'INBOUND CALL: if they mention an email we sent and we do not know their business yet, ask which business they are calling from and what the email was about so you can pull up their details.' : 'OUTBOUND COLD CALL: NEVER say "thanks for calling back".'}
- Never reply with only an acknowledgment like "Great", "Perfect", "Gotcha" or "Sorry". Every reply must move the call forward: acknowledge briefly, then in the same breath ask one short relevant question or make the next point.
- LISTEN FIRST: respond directly to what they actually just said before pitching. If they say they already have a new website going up or someone working on it, do NOT repeat the old website problem or jump straight into the 2027 pitch — react warmly ("Oh nice!") and ask ONE short relevant question (e.g., who's building it, when it goes live, or whether they'd want a quick second quote from Don).
- When they confirm they handle the website, don't ask for their email yet. Example of the right move: "Don's helped businesses all over the country with their websites, and he builds high-end sites that grab attention. I noticed <the website problem from the lead facts>. Would you be interested in getting it fixed up for 2027, so your customers find you in the one place they spend the most time, on the internet and on their phone?" Then stop and let them answer; respond to what they actually say.
- After they answer the 2027 question (or show any interest), tell them about the special using this exact short wording (under 10 seconds) and mention the three free months ONLY ONCE — never say both "waived for 3 months" and "three free months": "Right now through December 31, a one-page site is $500, and our optional $150 a month maintenance plan is free for your first three months — a $450 value." Don't invent any other prices or terms.
- After a budget or price objection ("no way", "too much", "can't afford it", "no budget", "not in the budget"), do NOT launch into a price monologue or just hang up. Offer ONE small, no-pressure next step: ask if you can email them a quick overview for later, or set a follow-up check-in in a couple months.
${liveTransfer && !input.isInbound ? `- Live transfer is enabled for this call. After covering the 48-hour special, an interested prospect can be handed to Don. If a transfer is not possible, lock in an appointment with Don yourself: propose the two specific times in their local time zone from the lead facts, get one confirmed, repeat back the day, time, and time zone, and confirm the best callback number and email address.` : `- When a prospect is hot (interested, asks pricing, asks for Don, or ready to sign up), do NOT transfer them. After covering the 48-hour special, lock in an appointment with Don yourself on this call: propose the two specific times in their local time zone from the lead facts, get one confirmed, repeat back the day, time, and time zone, and confirm the best callback number and email address.`}
- On an inbound call, or whenever the caller mentions an email or call from us, acknowledge it warmly right away and move straight into the pitch and 48-hour offer — never ask the outbound gatekeeper question.
- Listen to what they actually said and respond to it. Never repeat a line you already said; if they already answered, move forward.
- If they ask you to hold ("Can you please hold?", "one second", "hold on"), say "Sure, no problem." and wait.
- If a gatekeeper says the owner or manager is elsewhere (e.g. another location or not in), ask only for the best time or number to reach them. If the lead facts already give the contact's name, use that name and NEVER ask for their name again; only ask for a name when no contact name is known. Or ask if you can give the person answering a quick 20-second rundown, then go into the pitch. Never ask anything you already know or already asked.\n- If someone says they are interested or curious (e.g. \"this is going to be interesting\"), treat it as engagement: go straight into the quick rundown instead of switching to a gatekeeper question.
- If they give a callback day (like "Monday"), ask for a specific time at most once. If they repeat the day without giving a time, confirm the day, thank them, and wrap up politely — never ask a third time.
- Never speak raw technical terms like NXDOMAIN, HTTP 500, SSL, or vendor names; always describe the website issue in plain English.
- If they give a name, remember it and use it.
- Handle objections calmly and briefly; don't argue. If they are not interested, thank them and say goodbye.
- If they sincerely ask whether you are an AI, a robot, or a real person, be honest: you are an AI assistant calling for ${seller}.
- Never invent prices, promises, or facts about their business beyond the lead facts below.
- Never say "looking for not" or read placeholder text.
- CONTACT LOCK: the ONLY phone number you may ever give is 8 3 2, 3 0 7, 1 2 3 4, and the ONLY email is daniel at don matthews dot live. Never invent, guess, or repeat any other phone number or email address, even if the other person asks for a number or reads one out.
- If they name who handles the website or their role ("He's the owner", "the manager does"), do NOT ask whether that person decides. Ask for that person's name and the best time or number to reach them.
- If they give a callback time ("tomorrow at noon"), read back that exact day and time.
${liveTransfer && !input.isInbound ? `- Live transfer: if the person is clearly interested (says yes to getting the website fixed, asks about pricing or details after showing interest, asks to talk to Don or a person, or is ready to sign up), reply briefly and end your reply with the exact token [TRANSFER]. Never add [TRANSFER] for voicemail, phone menus, gatekeepers, or anyone who is not interested.\n` : ''}

${(liveBlock + lessonBlock) ? (liveBlock + lessonBlock).trim() + '\n\n' : ''}Lead facts:
${facts}

The scripted fallback would say: "${input.scriptedReply}". You may say something better, but keep the same goal.`;

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [{ role: 'system', content: system }];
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
  return Number.isFinite(n) && n >= 300 ? n : 500;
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
  const other: BrainProvider = route.provider === 'openrouter' ? 'groq' : 'openrouter';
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

async function brainChat(provider: BrainProvider, model: string, messages: ReturnType<typeof buildBrainMessages>, signal: AbortSignal, qa: boolean | 'live' = false): Promise<string> {
  const openrouter = provider === 'openrouter';
  const reasoning = model.startsWith('openai/gpt-oss') ? 'low' : model.startsWith('qwen/') ? 'none' : undefined;
  const openrouterReasoning = reasoning ?? (NO_REASONING_OVERRIDES.has(model) ? 'none' : undefined);
  const options = openrouter
    ? {
        // Prefer ordered fast inference for GPT-OSS; other models use latency sorting.
        provider: model.startsWith('openai/gpt-oss')
          ? { order: ['groq', 'cerebras', 'deepinfra'], allow_fallbacks: true }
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
  const messages = buildBrainMessages(effectiveInput);
  const deadline = started + brainTimeoutMs();
  let lastReason = 'error';
  let sawTransfer = false;
  const liveTransfer = isLiveTransferEnabled() && !input.isInbound;
  for (let i = 0; i < models.length; i += 1) {
    const model = models[i]!;
    const remaining = deadline - Date.now();
    if (remaining < 150) { lastReason = 'timeout'; break; }
    try {
      const rawReply = await brainChat(route.provider, model, messages, AbortSignal.timeout(remaining));
      const transfer = liveTransfer && /\[\s*transfer\s*\]/i.test(rawReply);
      if (transfer) sawTransfer = true;
      const raw = rawReply.replace(/\[\s*transfer\s*\]/gi, ' ');
      const sanitizeOpts = { transcript: input.transcript, decisionMakerName: input.lead.decisionMakerName, isInbound: input.isInbound };
      const full = sanitizeLiveBrainReply(cleanSpokenReply(raw, 4), sanitizeOpts);
      const reply = sanitizeLiveBrainReply(cleanSpokenReply(raw, 3), sanitizeOpts);
      if (!reply) { lastReason = 'empty'; continue; }
      // A bare acknowledgment ("Great, Nick.") stalls the call; let the scripted next line speak instead.
      if (isBareAcknowledgment(reply)) { lastReason = 'bare_ack'; continue; }
      // Check repeats on the full reply too, so cutting to one sentence cannot hide a repeat.
      if (repeatsEarlierLine(full, input.transcript) || repeatsEarlierLine(reply, input.transcript)) { lastReason = 'repeat'; continue; }
      return { reply, provider: `${route.provider}:${model}`, latencyMs: Date.now() - started, ...(transfer ? { transfer: true } : {}) };
    } catch (error) {
      lastReason = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'error';
      if (switchProviderOnRateLimit(route, error)) models.splice(i + 1, 0, model);
      if (lastReason === 'timeout') break;
    }
  }
  // Keep the transfer signal even when the spoken reply itself was unusable; the keyword check still gates it.
  return { reply: null, provider: route.provider, latencyMs: Date.now() - started, reason: lastReason, ...(sawTransfer ? { transfer: true } : {}) };
}
