// Automatic live transfer for Daniel's outbound sales calls.
//
// When a live prospect is interested (says yes to getting the site fixed, wants
// pricing or details, asks for Don or a person, or is ready to sign up), Daniel
// says a short handoff line in his own voice and Matthew's phone is rung into
// the call's Telnyx conference. The pure decision helpers live here so they can
// be unit tested without the database or Telnyx; the dialer owns the call flow.

import { isLiveTransferEnabled } from './outbound-call-campaign-appointment.js';

export const TRANSFER_TOKEN = '[TRANSFER]';
const TRANSFER_TOKEN_RE = /\[\s*transfer\s*\]/i;

/** Opt-in: automatic transfers are OFF unless OUTBOUND_DANIEL_TRANSFER is on, true or 1. */
export function transferEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isLiveTransferEnabled(env);
}

/** How long Matthew's phone rings before Daniel takes the call back. */
export function transferRingTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.OUTBOUND_DANIEL_TRANSFER_RING_MS);
  return Number.isFinite(n) && n >= 5_000 && n <= 60_000 ? n : 25_000;
}

export const TRANSFER_HANDOFF_LINE = 'Perfect, let me grab Don real quick, he can get you set up. One sec.';
export const TRANSFER_NO_ANSWER_LINE = "Sorry about that, Don just stepped away. What's the best email to send you the details, and when's a good time for him to call you back?";
export const TRANSFER_BUSY_LINE = "Don's on another call right this second. What's the best email to send you the details, and when's a good time for him to call you back?";

/** True when the brain marked its reply for a live transfer. */
export function hasTransferToken(raw: string | null | undefined): boolean {
  return Boolean(raw && TRANSFER_TOKEN_RE.test(raw));
}

export function stripTransferToken(raw: string): string {
  return raw.replace(new RegExp(TRANSFER_TOKEN_RE.source, 'gi'), ' ').replace(/\s+/g, ' ').trim();
}

const MACHINE_RE = /\b(press (one|two|three|1|2|3|0|star)|for (sales|english|spanish)|para espa[nñ]ol|your call is important|main menu|leave (a|your) message|after the (tone|beep)|at the tone|voicemail|mailbox|not available to take your call|please record|automated (system|attendant|assistant)|dial by name|if you know your party)\b/i;
const NEGATIVE_RE = /\b(not interested|no thanks|no thank you|don'?t call|do not call|stop calling|remove me|take me off|not right now|don'?t need|do not need|already have (a|someone|a guy)|nope|no,? we'?re (good|fine|all set))\b|^\s*no\b/i;
const GATEKEEPER_RE = /\b(not here|isn'?t here|is not here|not in\b|isn'?t in\b|not available|in a meeting|stepped out|out of the office|he'?s not|she'?s not|they'?re not|wrong (person|number)|front desk|take a message)\b/i;

const ASK_FOR_PERSON_RE = /\b((talk|speak|chat) (to|with) (don|someone|somebody|a person|a real person|a human|him|the owner|your boss|a manager)|put (don|someone|him) on|get (me )?(don|someone|a person|a manager)|can i (talk|speak) (to|with) (don|someone|somebody|a person|him)|is don (there|available)|let me (talk|speak) (to|with) (don|someone|a person)|transfer me|connect me)\b/i;
const SIGNUP_RE = /\b(sign me up|sign us up|let'?s do it|lets do it|let'?s go ahead|i'?m ready|we'?re ready|ready to (sign|start|go|move forward)|where do i sign|send (me )?(the|a) (deposit|link|contract|invoice)|i'?ll take it|we'?ll take it|let'?s get (started|it done)|count me in|i want to (sign up|go ahead|move forward|get started)|how do (i|we) (sign up|get started|pay))\b/i;
const PRICING_RE = /\b(how much|what(?:'s| is| would| does) (it|that|this)? ?(cost|price|run)|what'?s the (price|cost)|pricing|price|cost|what do you charge|rates?|details|tell me more|more info(rmation)?)\b/i;
const INTEREST_RE = /\b(interested|sounds good|sounds great|that sounds|tell me more|sure|yes|yeah|yep|yup|okay|ok|absolutely|definitely|why not|go ahead|love to|i'?d like|we'?d like|let'?s do it|sign me up)\b/i;
const YES_RE = /^\s*(yes|yeah|yep|yup|sure|okay|ok|absolutely|definitely|of course|why not|i guess so|that'?d be great|sounds good)\b|\b(yes|yeah|sure|i'?d be interested|we'?d be interested|i am interested|we are interested|sounds good)\b/i;
const AGENT_INTEREST_ASK_RE = /\b(interested|fixed up|fix(ing)? (it|the site|your (web)?site)|2027|special|free months|maintenance)\b/i;
const AGENT_INTEREST_CONTEXT_RE = /\b(interested|fixed up|2027|special|free months|maintenance|\$\s?500|five hundred|four fifty|\$\s?450|deposit)\b/i;

export type TransferReason =
  | 'brain_signal'
  | 'asked_for_person'
  | 'ready_to_sign_up'
  | 'yes_to_fix'
  | 'pricing_after_interest';

export interface TransferIntentInput {
  utterance: string;
  transcript: string;
  stage: string;
  /** True when the brain reply carried [TRANSFER]. */
  brainTransfer?: boolean;
  /** Scripted turn wants to hang up or is a compliance/ending turn. */
  scriptedLocked?: boolean;
  voicemail?: boolean;
  testCall?: boolean;
}

export interface TransferIntent {
  transfer: boolean;
  reason: TransferReason | 'blocked' | 'none';
  blockedBy?: string;
}

function agentLines(transcript: string): string[] {
  return transcript.split('\n').map((l) => l.trim()).filter((l) => /^Agent:/i.test(l)).map((l) => l.replace(/^Agent:\s*/i, ''));
}

function prospectLines(transcript: string): string[] {
  return transcript.split('\n').map((l) => l.trim()).filter((l) => /^Them:/i.test(l)).map((l) => l.replace(/^Them:\s*/i, ''));
}

/** Earlier prospect turns (excluding the current utterance) showed interest. */
export function priorInterestShown(transcript: string, stage: string): boolean {
  if (['interested', 'booking'].includes(stage)) return true;
  const theirs = prospectLines(transcript);
  // The current utterance is already appended to the transcript by the dialer.
  const earlier = theirs.slice(0, -1);
  if (earlier.some((line) => INTEREST_RE.test(line) && !NEGATIVE_RE.test(line))) return true;
  return agentLines(transcript).some((line) => AGENT_INTEREST_CONTEXT_RE.test(line)) && earlier.length > 0
    && earlier.some((line) => /\b(yes|yeah|sure|okay|ok|interested|sounds good)\b/i.test(line));
}

function lastAgentAskedInterest(transcript: string): boolean {
  const lines = agentLines(transcript);
  return lines.length > 0 && AGENT_INTEREST_ASK_RE.test(lines[lines.length - 1] ?? '');
}

/**
 * Decide whether this prospect turn should trigger a live transfer to Don.
 * Never on voicemail, IVR, test calls, negative replies, or gatekeeper turns.
 */
export function detectTransferIntent(input: TransferIntentInput): TransferIntent {
  const said = input.utterance.trim();
  if (!said) return { transfer: false, reason: 'none' };
  if (input.testCall) return { transfer: false, reason: 'blocked', blockedBy: 'test_call' };
  if (input.voicemail || input.stage === 'voicemail') return { transfer: false, reason: 'blocked', blockedBy: 'voicemail' };
  if (MACHINE_RE.test(said)) return { transfer: false, reason: 'blocked', blockedBy: 'machine_or_ivr' };
  if (NEGATIVE_RE.test(said) || ['not_interested', 'dnc', 'ended'].includes(input.stage)) return { transfer: false, reason: 'blocked', blockedBy: 'negative' };
  if (input.scriptedLocked) return { transfer: false, reason: 'blocked', blockedBy: 'scripted_locked' };
  const gatekeeper = input.stage === 'gatekeeper' || GATEKEEPER_RE.test(said);

  if (ASK_FOR_PERSON_RE.test(said) && !gatekeeper) return { transfer: true, reason: 'asked_for_person' };
  if (SIGNUP_RE.test(said)) return { transfer: true, reason: 'ready_to_sign_up' };
  if (gatekeeper) return { transfer: false, reason: 'blocked', blockedBy: 'gatekeeper' };

  const decisionMaker = ['decision_maker', 'interested', 'booking', 'objection', 'callback'].includes(input.stage);
  if (YES_RE.test(said) && lastAgentAskedInterest(input.transcript) && said.split(/\s+/).length <= 14) {
    return { transfer: true, reason: 'yes_to_fix' };
  }
  if (PRICING_RE.test(said) && (priorInterestShown(input.transcript, input.stage) || decisionMaker && INTEREST_RE.test(said))) {
    return { transfer: true, reason: 'pricing_after_interest' };
  }
  // The brain saw interest the keywords missed. Trust it only once the call is past the opener
  // with a decision maker or interest already on the table.
  if (input.brainTransfer && (decisionMaker || priorInterestShown(input.transcript, input.stage))) {
    return { transfer: true, reason: 'brain_signal' };
  }
  return { transfer: false, reason: 'none' };
}

// ── Matthew's phone occupancy (single process) ──────────────────────────────
// Matthew has one phone, so only one live call may ring or hold him at a time.

type OperatorPresence = 'ringing' | 'joined';
const operatorPresence = new Map<string, OperatorPresence>();
let operatorClaim: string | null = null;

/** Reserve Matthew for this session. False when he is ringing or joined on another live call. */
export function claimOperator(sessionId: string): boolean {
  if (operatorClaim && operatorClaim !== sessionId) return false;
  for (const [sid] of operatorPresence) if (sid !== sessionId) return false;
  operatorClaim = sessionId;
  return true;
}

export function noteOperatorRinging(sessionId: string): void {
  operatorPresence.set(sessionId, 'ringing');
  operatorClaim = sessionId;
}

export function noteOperatorJoined(sessionId: string): void {
  operatorPresence.set(sessionId, 'joined');
  operatorClaim = sessionId;
}

export function releaseOperator(sessionId: string): void {
  operatorPresence.delete(sessionId);
  if (operatorClaim === sessionId) operatorClaim = null;
}

export function operatorBusyElsewhere(sessionId: string): boolean {
  if (operatorClaim && operatorClaim !== sessionId) return true;
  for (const [sid] of operatorPresence) if (sid !== sessionId) return true;
  return false;
}

export function resetOperatorPresenceForTests(): void {
  operatorPresence.clear();
  operatorClaim = null;
}
