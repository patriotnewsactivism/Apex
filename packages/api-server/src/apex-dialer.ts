// ─── APEX AI Dialer — AI-takeover phone calls ──────────────────────────────
//
// Spec (Matthew, by voice, Dec 9, 2026): the selected AI participant (Marcus,
// Hank or Jason, by name; more voices can be added later) calls Matthew first
// from APEX's own line, +1 832-307-1234 (0065 is We the People News's number and
// 7665 is the buildmybot.app main line). It announces it is on the line and staying quiet, then
// asks whether he is ready for it to call the target, giving him a moment for
// last-second adjustments. When he says go, it dials the target itself. When
// the target answers, Matthew can cue the AI to take over, keep it quiet while
// he supervises, or have it jump in as co-host. Control can be handed back.
// Quick directions at any time, continuous notes, natural cadence, recording on.
//
// This module is pure: participant registry, prompt text, the "go" detector
// and the session-metadata codec. It makes no network calls. The Telnyx Call
// Control wiring lives in routes/call-bridge.ts and reuses the existing
// conference bridge (operator leg, muted AI leg, takeover/hand-back mutes).
//
// Cadence is a writing/voice-model property: the lines below are written with
// natural pauses (commas, short sentences). Nothing here changes pitch or tempo.

export const APEX_DIALER_MODE = 'apex_dialer';
export const APEX_DIALER_CALLER_ID = '+18323071234';

export type DialerTone = 'compassionate' | 'professional';

export interface DialerParticipant {
  /** Lower-case key Matthew selects by name. */
  id: string;
  displayName: string;
  /** Voice status. Jason's clone is planned only; nothing is cloned here. */
  voice: 'existing' | 'planned_clone_of_atlas';
}

/** Selectable AI participants. Add a voice by adding an entry here. */
export const DIALER_PARTICIPANTS: readonly DialerParticipant[] = [
  { id: 'marcus', displayName: 'Marcus', voice: 'existing' },
  { id: 'hank', displayName: 'Hank', voice: 'existing' },
  { id: 'jason', displayName: 'Jason', voice: 'planned_clone_of_atlas' },
];

export function resolveDialerParticipant(raw: unknown): DialerParticipant | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return DIALER_PARTICIPANTS.find((p) => p.id === key || p.displayName.toLowerCase() === key) ?? null;
}

export function resolveDialerTone(raw: unknown): DialerTone {
  return raw === 'compassionate' ? 'compassionate' : 'professional';
}

/** What the selected AI says to Matthew once he answers, before it dials the target. */
export function readyPromptText(participant: DialerParticipant, tone: DialerTone): string {
  const name = participant.displayName;
  if (tone === 'compassionate') {
    return `Hi Matthew, it's ${name}. I'm on the line, and I'll stay quiet. Take a moment if you need it. Are you ready for me to place the call?`;
  }
  return `Matthew, it's ${name}. I'm on the line, and staying quiet. Are you ready for me to place the call?`;
}

/** The operator's spoken "go". Conservative on purpose: a clear go, yes, or ready. */
export function isGoUtterance(transcript: string): boolean {
  const t = transcript.toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (/\b(not|don't|dont|no|wait|hold)\b/.test(t)) return false;
  return /\bgo ahead\b|\bgo\b|\byes\b|\bready\b|\bplace the call\b|\bdial\b/.test(t);
}

export interface DialerMeta {
  participant: string;
  tone: DialerTone;
  /** Free-text directions Matthew gives during the call, newest last. */
  directions: string[];
  /** True once the go was given and the target leg was requested. */
  goGiven: boolean;
}

const META_PREFIX = '[apex-dialer] ';

/** Session metadata rides in the existing assistant_topic column (no migration). */
export function encodeDialerMeta(meta: DialerMeta, topic: string | null): string {
  return META_PREFIX + JSON.stringify(meta) + (topic && topic.trim() ? `\n${topic.trim()}` : '');
}

export function decodeDialerMeta(assistantTopic: string | null | undefined): { meta: DialerMeta; topic: string | null } | null {
  if (typeof assistantTopic !== 'string' || !assistantTopic.startsWith(META_PREFIX)) return null;
  const rest = assistantTopic.slice(META_PREFIX.length);
  const nl = rest.indexOf('\n');
  const json = nl === -1 ? rest : rest.slice(0, nl);
  const topic = nl === -1 ? null : rest.slice(nl + 1).trim() || null;
  try {
    const parsed = JSON.parse(json) as Partial<DialerMeta>;
    if (typeof parsed.participant !== 'string') return null;
    return {
      meta: {
        participant: parsed.participant,
        tone: resolveDialerTone(parsed.tone),
        directions: Array.isArray(parsed.directions) ? parsed.directions.filter((d): d is string => typeof d === 'string') : [],
        goGiven: parsed.goGiven === true,
      },
      topic,
    };
  } catch {
    return null;
  }
}

/** Brief for the selected participant on the bridge: silent until cued. */
export function dialerParticipantBriefing(meta: DialerMeta, topic: string | null): string {
  const p = resolveDialerParticipant(meta.participant);
  const name = p?.displayName ?? meta.participant;
  const toneLine =
    meta.tone === 'compassionate'
      ? 'Tone: warm, compassionate and unhurried. Natural human pacing, gentle pauses, never rushed.'
      : 'Tone: professional, calm and courteous. Natural human pacing and pauses, never rushed.';
  return [
    'APEX AI DIALER BRIEFING',
    `You are ${name}, a silent participant on a live call with Matthew (our operator) and the other party.`,
    'You joined MUTED. Listen to the whole call and keep track of what is said; you are the note-taker.',
    'Do not greet anyone, do not speak, and do not use the Hangup tool until Matthew cues you (for example "' +
      name +
      ', your take" or "take over").',
    'When Matthew cues you, give your take, ask the right questions, and act as a co-host or co-anchor. If he says stand down or takes it back, go quiet immediately and keep listening.',
    'If the call opens at a front desk, and Matthew cues you, politely ask for the person he wants.',
    toneLine,
    meta.directions.length ? `Directions from Matthew so far:\n- ${meta.directions.join('\n- ')}` : '',
    topic ? `What this call is about, in Matthew's words: ${topic}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
