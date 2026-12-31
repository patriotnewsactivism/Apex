// Places outbound campaign calls on Telnyx, speaks with Cartesia Sonic, and
// keeps the live monitor current. Campaigns never auto-start: the runner only
// dials a campaign whose status is "running" after the operator presses Start.

import { randomUUID } from 'node:crypto';
import {
  agentMuteEpoch, agentMuteState, controlMuteEpoch, ensureAgentMuteState,
  forgetAgentMute, isAgentMuted, muteInterrupted, mutedControlForHangup,
} from './outbound-call-campaign-mute.js';
import {
  CARTESIA_DANIEL_VOICE_ID,
  CARTESIA_SONIC_MODEL,
  buildCallScript,
  decideDial,
  detectSentiment,
  detectStage,
  detectDncPhrase,
  isMachineGreeting,
  leadTemplateVars,
  looksLikeHello,
  looksLikeIvrOrAi,
  nextConversationTurn,
  normalizeNanpPhone,
  renderCampaignTemplate,
  CARTESIA_VOICE_PRESETS,
  summarizeTranscript,
  stripStageDirections,
  timezoneForLead,
  localClock,
  applyAmdEvent,
  emptyAmdState,
  lockHuman,
  shouldLeaveVoicemail,
  amdDecisionLabel,
  resolveCampaignFromNumber,
  formatUsCallerId,
  inboundGreeting,
  classifyMachineTranscript,
  extractAppointmentConfirmation,
  hasRepeatedAgentQuestion,
  isHoldRequest,
  isClosingAgentReply,
  isFarewellUtterance,
  isPickupHangupSession,
  isRingbackOrToneJunk,
  isAfterHoursNoMailboxGreeting,
  isLiveHumanGreeting,
  isUnintelligibleTranscript,
  isVoicemailReviewOrHoldMenu,
  proposeAppointmentSlots,
  type AmdState,
  type OutboundCampaignConfig,
  type ParsedLeadRow,
} from '@workspace/core';
import {
  holdTimeoutMs,
  notifyOwnerOfAppointment,
  ringbackTimeoutMs,
  silenceCheckMs,
  silenceHangupMs,
  machineMaxDurationMs,
  voicemailSilenceMs,
} from './outbound-call-campaign-appointment.js';
import {
  shouldBargeInDaniel,
  classifyTurnCompleteness,
  danielTurnDelayMs,
  generateBrainReply,
  DANIEL_CALLBACK_EMAIL_SPOKEN,
  DANIEL_CALLBACK_PHONE_SPOKEN,
  enforceDanielContactDetails,
  repeatsEarlierLine,
  type BrainResult,
} from './outbound-call-campaign-brain.js';
import {
  TRANSFER_BUSY_LINE,
  TRANSFER_HANDOFF_LINE,
  TRANSFER_NO_ANSWER_LINE,
  claimOperator,
  detectTransferIntent,
  noteOperatorJoined,
  noteOperatorRinging,
  operatorBusyElsewhere,
  releaseOperator,
  transferEnabled,
  transferRingTimeoutMs,
} from './outbound-call-campaign-transfer.js';
import {
  attachCampaignMediaSocket,
  closeCampaignStream,
  detachCampaignMediaSocket,
  handleCampaignMediaMessage,
  markBidirectional,
  setStreamTranscriptHandlers,
  prewarmCartesiaTts,
  speakViaStream,
  streamIsPlaying,
  stopStreamPlayback,
  streamPlaybackReady,
  streamSttActive,
  streamingConfigured,
} from './outbound-call-campaign-stream.js';
import {
  addListenClient as addSmoothListenClient,
  bindListenControlId,
  clearListenCall,
  forgetListenControlId,
  ingestListenMedia,
  type ListenClientSend,
} from './outbound-call-campaign-listen.js';
import { listUnloggedSessions, logCampaignCallFinal, logCampaignCallStart, saveWebsiteContact } from './outbound-call-campaign-crm.js';
import { coachAfterTurn, queuePostCallQa, recordQaTranscriptTurn, waitForCampaignQa } from './outbound-call-campaign-qa.js';
import { liveCoachNotes, type LiveCoachState } from './outbound-call-campaign-live-coach.js';
import { activeOfferSpeech, enforceProfessionalReply, professionalScriptedTurn, professionalWording } from '@workspace/core';
import { saveCapturedEmail, saveEmailDeclined, sendCampaignFollowUp } from './outbound-call-campaign-followup.js';
import { inIntroEmailWindow } from '@workspace/core';
import {
  activeCallCount,
  addDnc,
  appendEvent,
  callsInLastHour,
  campaignConfig,
  getCampaign,
  getLead,
  getSession,
  findLeadByPhone,
  getSessionByControlId,
  insertSession,
  isDnc,
  listCampaigns,
  listSessions,
  listTodayRedialSessions,
  nextDialableLeads,
  patchLead,
  updateSession,
  type LeadRow,
  type SessionRow,
} from './outbound-call-campaign-store.js';

const TELNYX = 'https://api.telnyx.com/v2';
const CARTESIA = 'https://api.cartesia.ai';
const CARTESIA_VERSION = '2026-08-14';

/** Use Cartesia Sonic-3 'happy' emotion for Daniel's warm/smiling delivery when config is unset or flat ('calm'/'neutral'), without altering speed/pitch/tempo. */
export function resolveDanielEmotion(emotion: string | null | undefined): string {
  const e = (emotion ?? '').trim().toLowerCase();
  if (!e || e === 'calm' || e === 'neutral') return 'happy';
  return e;
}

/** Exact playback duration (ms) of a PCM RIFF/WAVE buffer. */

const MAILBOX_UNAVAILABLE_RE = /\b(mailbox (?:is )?full|voice ?mail (?:box )?(?:is )?full|not accepting (?:messages|voice ?mail)|cannot accept (?:messages|voice ?mail)|can'?t accept (?:messages|voice ?mail)|mailbox (?:has )?not been set up|hasn'?t been set up|is not set up|not activated|has not been activated|hasn'?t been activated|i couldn'?t hear you|did not hear (?:you|a message)|didn'?t hear (?:you|a message)|no message was recorded|mailbox is not available|cannot leave a message|unable to leave a message)\b/i;

export function isMailboxUnavailable(text: string | null | undefined): boolean {
  return MAILBOX_UNAVAILABLE_RE.test(text ?? '');
}

export function wavDurationMs(bytes: Uint8Array | null | undefined): number | null {
  if (!bytes || bytes.length <= 44) return null;
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const byteRate = view.getUint32(28, true);
    if (byteRate > 0) {
      let dataBytes = bytes.length - 44;
      for (let off = 12; off + 8 <= bytes.length; ) {
        const id = String.fromCharCode(bytes[off]!, bytes[off + 1]!, bytes[off + 2]!, bytes[off + 3]!);
        const size = view.getUint32(off + 4, true);
        if (id === 'data') { dataBytes = Math.min(size, bytes.length - (off + 8)); break; }
        off += 8 + size + (size % 2);
      }
      return Math.max(500, Math.round((dataBytes / byteRate) * 1000));
    }
  }
  // Fallback for 24 kHz 16-bit mono PCM (48,000 bytes/sec)
  return Math.max(500, Math.round(((bytes.length - 44) / 48_000) * 1000));
}

/** Fallback hangup cap for voicemail playback when Telnyx omits call.playback.ended (~2 s after exact audio end). */
export function voicemailHangupFallbackMs(wavMs: number | null | undefined, message: string): number {
  const estMs = wavMs && wavMs > 0
    ? wavMs
    : Math.max(5_000, Math.round((message.trim().split(/\s+/).filter(Boolean).length / 2.6) * 1000));
  return Math.max(6_000, Math.min(35_000, estMs + 2_000));
}

type LiveRuntime = {
  speaking: boolean;
  waitingForHello: boolean;
  helloTimer: ReturnType<typeof setTimeout> | null;
  durationTimer: ReturnType<typeof setTimeout> | null;
  answeredAtMs: number | null;
  lastSpeakText: string;
  amd: AmdState;
  openingStarted?: boolean;
  turnVersion?: number;
  pendingFinal?: string;
  turnTimer?: ReturnType<typeof setTimeout>;
  playbackToken?: string;
  playbackEndedAtMs?: number;
  brainPrefetch?: { version: number; text: string; promise: Promise<BrainResult> };
  testCall?: boolean;
  provisionalMachine?: boolean;
  lastCallerAudioAtMs?: number;
  lastFinalReceivedAtMs?: number;
  lastSttSource?: 'stream' | 'telnyx';
  currentPlaybackConfirmed?: boolean;
  playbackStartWaiter?: { token: string; resolve: (started: boolean) => void; timer: ReturnType<typeof setTimeout> } | null;
  lastSpeakTiming?: {
    path: 'stream' | 'playback_start' | 'speak';
    ttsFirstByteMs: number | null;
    playbackStartMs: number | null;
    retried: boolean;
    confirmed: boolean;
    reason?: string;
  };
  helloPromptTimer?: ReturnType<typeof setTimeout> | null;
  helloPromptSpoken?: boolean;
  inboundVoiceAtMs?: number;
  helloExtensions?: number;
  helloOpenerTimer?: ReturnType<typeof setTimeout> | null;
  helloFallbackTimer?: ReturnType<typeof setTimeout> | null;
  helloFirstSpeechAtMs?: number;
  helloPartial?: string;
  energySpeechFrames?: number;
  openerTriggeredByEarlySpeech?: boolean;
  openerStartedAtMs?: number;
  streamDriven?: boolean;
  silenceCheckTimer?: ReturnType<typeof setTimeout> | null;
  silenceHangupTimer?: ReturnType<typeof setTimeout> | null;
  silencePrompted?: boolean;
  silencePromptCount?: number;
  humanConversationConfirmed?: boolean;
  voicemailPlaybackAudioStartedAtMs?: number;
  voicemailExpectedDurationMs?: number;
  machineCapTimer?: ReturnType<typeof setTimeout> | null;
  ringbackTimer?: ReturnType<typeof setTimeout> | null;
  openerRepromptTimer?: ReturnType<typeof setTimeout> | null;
  openerReprompted?: boolean;
  voicemailSilenceTimer?: ReturnType<typeof setTimeout> | null;
  waitingForBeep?: boolean;
  onHoldUntilMs?: number;
  dtmfZeroSent?: boolean;
  unintelligibleTurns?: number;
  appointmentNotified?: boolean;
  receivedHumanTranscript?: boolean;
  ringbackJunkSeen?: boolean;
  onPlaybackEnded?: () => void;
  lastPlaybackDurationMs?: number | null;
  voicemailPlaybackStarted?: boolean;
  voicemailPlaybackComplete?: boolean;
  transferAttempted?: boolean;
  transferPhase?: 'handoff' | 'ringing' | 'connected' | 'done';
  transferTimer?: ReturnType<typeof setTimeout> | null;
  transferOperatorId?: string | null;
  liveCoach?: LiveCoachState;
  cachedConfig?: OutboundCampaignConfig;
  cachedLead?: LeadRow;
};

const runtime = new Map<string, LiveRuntime>();
const turnTelemetry = new WeakMap<object, BrainResult>();
const runtimeByControlId = new Map<string, string>();
const audioCache = new Map<string, { bytes: Uint8Array; contentType: string; expiresAt: number }>();

let fetchImpl: typeof fetch = (...args) => fetch(...args);
export function setOutboundCampaignFetchForTests(replacement: typeof fetch | null): void {
  fetchImpl = replacement ?? ((...args) => fetch(...args));
}

function publicBase(): string {
  return (process.env.PUBLIC_URL || 'https://apex.donmatthews.live').replace(/\/$/, '');
}

function webhookUrl(): string | null {
  const key = process.env.TELNYX_CALL_BRIDGE_WEBHOOK_SECRET || process.env.OUTBOUND_CAMPAIGN_WEBHOOK_SECRET || process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET;
  return key ? `${publicBase()}/api/outbound-campaigns/webhook?key=${encodeURIComponent(key)}` : null;
}

function streamUrl(callControlId: string): string | null {
  const key = process.env.TELNYX_CALL_BRIDGE_WEBHOOK_SECRET || process.env.OUTBOUND_CAMPAIGN_WEBHOOK_SECRET || process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET;
  if (!key) return null;
  const base = publicBase().replace(/^http/, 'ws');
  return `${base}/api/outbound-campaigns/media?call_control_id=${encodeURIComponent(callControlId)}&key=${encodeURIComponent(key)}`;
}

async function telnyx(method: string, path: string, body?: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  if (method === 'POST' && path.endsWith('/actions/hangup')) {
    const muted = mutedControlForHangup(path);
    if (muted) {
      // Also protects watchdogs that end a call directly through the provider API.
      const session = await getSession(muted.sessionId);
      if (session && session.status !== 'ended' && session.stage === 'ended') {
        const previous = muted.state.stageBeforeMute;
        await updateSession(session.id, {
          stage: (previous && previous !== 'ended' ? previous : 'opening') as SessionRow['stage'],
          outcome: null,
        });
      }
      return {};
    }
  }
  const initialSpeech = method === 'POST' ? controlMuteEpoch(path) : null;
  const stopping = body?.stop === 'current' && body?.payload === ' ';
  if (initialSpeech?.state.muted && !stopping) return {};
  const epoch = initialSpeech?.state.epoch ?? 0;
  const result = await telnyxRequest(method, path, body, timeoutMs);
  // The operator may have muted Daniel while the provider was accepting this command.
  const speech = method === 'POST' ? controlMuteEpoch(path) : null;
  if (speech && !stopping && speech.state.muted && speech.state.epoch !== epoch) {
    await telnyxRequest('POST', path.slice(0, path.lastIndexOf('/actions/')) + '/actions/playback_stop', { stop: 'all' }).catch(() => undefined);
  }
  return result;
}

async function telnyxRequest(method: string, path: string, body?: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
  const key = process.env.TELNYX_API_KEY;
  if (!key) throw new Error('TELNYX_API_KEY is not set.');
  const res = await fetchImpl(`${TELNYX}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    const errors = json.errors as Array<{ detail?: string }> | undefined;
    throw new Error(errors?.[0]?.detail || `Telnyx ${method} ${path} failed (${res.status})`);
  }
  return json;
}

export function rememberAudio(bytes: Uint8Array, contentType: string): string {
  const id = randomUUID();
  audioCache.set(id, { bytes, contentType, expiresAt: Date.now() + 10 * 60_000 });
  return id;
}

export function readAudio(id: string): { bytes: Uint8Array; contentType: string } | null {
  const row = audioCache.get(id);
  if (!row || row.expiresAt < Date.now()) {
    audioCache.delete(id);
    return null;
  }
  return row;
}

export async function listCampaignVoices(): Promise<Array<{ provider: string; id: string; name: string; preview: boolean }>> {
  const voices: Array<{ provider: string; id: string; name: string; preview: boolean }> = CARTESIA_VOICE_PRESETS.map((preset) => ({
    provider: 'cartesia',
    id: preset.voiceId,
    name: preset.key === 'daniel' ? `${preset.name} (Cartesia default)` : `${preset.name} · ${preset.tagline}`,
    preview: true,
  }));
  const key = process.env.CARTESIA_API_KEY;
  if (key) {
    try {
      const res = await fetchImpl(`${CARTESIA}/voices?limit=50`, {
        headers: { Authorization: `Bearer ${key}`, 'Cartesia-Version': CARTESIA_VERSION, Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      const json = await res.json().catch(() => ({})) as { data?: Array<{ id?: string; name?: string; status?: string }> };
      for (const voice of json.data ?? []) {
        if (!voice.id || !voice.name) continue;
        if (voices.some((row) => row.id === voice.id)) continue;
        voices.push({ provider: 'cartesia', id: voice.id, name: voice.name, preview: true });
      }
    } catch {
      // Keep the documented Daniel default if the catalog cannot be listed.
    }
  }
  voices.push(
    { provider: 'telnyx', id: 'Telnyx.NaturalHD.andromeda', name: 'Telnyx NaturalHD Andromeda', preview: false },
    { provider: 'telnyx', id: 'female', name: 'Telnyx female', preview: false },
    { provider: 'telnyx', id: 'male', name: 'Telnyx male', preview: false },
  );
  return voices;
}

export async function previewCartesiaVoice(input: {
  voiceId: string;
  text: string;
  speed: number;
  emotion: string;
  volume: number;
  modelId?: string;
}): Promise<{ bytes: Uint8Array; contentType: string }> {
  const key = process.env.CARTESIA_API_KEY;
  if (!key) throw new Error('CARTESIA_API_KEY is not set.');
  const res = await fetchImpl(`${CARTESIA}/tts/bytes`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Cartesia-Version': CARTESIA_VERSION,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model_id: input.modelId || CARTESIA_SONIC_MODEL,
      transcript: input.text.slice(0, 1500),
      voice: input.voiceId || CARTESIA_DANIEL_VOICE_ID,
      language: 'en',
      output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 },
      generation_config: {
        speed: input.speed,
        volume: input.volume,
        ...(input.emotion ? { emotion: input.emotion } : {}),
      },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Cartesia preview failed (${res.status})${body ? `: ${body.slice(0, 180)}` : ''}`);
  }
  return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: 'audio/wav' };
}

function leadAsParsed(lead: LeadRow): ParsedLeadRow {
  return {
    businessName: lead.businessName,
    industry: lead.industry ?? '',
    whatTheyDo: lead.whatTheyDo ?? '',
    city: lead.city ?? '',
    state: lead.state ?? '',
    websiteUrl: lead.websiteUrl ?? '',
    websiteProblem: lead.websiteProblem ?? '',
    problemVerifiedOn: lead.problemVerifiedOn ?? '',
    mainPhone: lead.mainPhone ?? '',
    phoneE164: lead.phoneE164,
    phoneLineType: lead.phoneLineType ?? '',
    businessEmail: lead.businessEmail ?? '',
    decisionMakerName: lead.decisionMakerName ?? '',
    decisionMakerTitle: lead.decisionMakerTitle ?? '',
    decisionMakerDirectContact: lead.decisionMakerDirectContact ?? '',
    yearsInBusiness: lead.yearsInBusiness ?? '',
    googleRating: lead.googleRating ?? '',
    googleReviews: lead.googleReviews ?? '',
    callOpener: lead.callOpener ?? '',
    sources: lead.sources ?? '',
    notes: lead.notes ?? '',
    consentRecorded: lead.consentRecorded,
  };
}

type SpeakAttemptResult = {
  confirmed: boolean;
  path: 'stream' | 'playback_start' | 'speak';
  ttsFirstByteMs: number | null;
  playbackStartMs: number | null;
  reason?: string;
};

function playbackConfirmTimeoutMs(): number {
  const n = Number(process.env.OUTBOUND_PLAYBACK_CONFIRM_MS);
  return Number.isFinite(n) && n >= 100 ? n : 1100;
}

function resolvePlaybackStartWaiter(state: LiveRuntime | undefined, started: boolean, token?: string): void {
  const waiter = state?.playbackStartWaiter;
  if (!waiter) return;
  if (token && waiter.token !== token) return;
  clearTimeout(waiter.timer);
  state.playbackStartWaiter = null;
  waiter.resolve(started);
}

/**
 * Speak a line on the call and verify that playback actually started (first audio chunk
 * written to the live media stream, or Telnyx playback.started/speak.started webhook within ~1 s).
 * Retries once on unconfirmed playback and logs failures. Returns true ONLY when playback started.
 */
async function speakOnCall(session: SessionRow, text: string, config: OutboundCampaignConfig, options?: { atomic?: boolean }): Promise<boolean> {
  const mute = agentMuteState(session.id);
  if (mute && session.customerCallControlId) mute.controlId = session.customerCallControlId;
  if (mute?.muted) return false;
  const epoch = agentMuteEpoch(session.id);
  const state = runtime.get(session.id);

  let first: SpeakAttemptResult;
  try {
    first = await speakOnCallUnchecked(session, text, config, options);
  } catch (error) {
    console.warn('[campaign] speakOnCall attempt 1 failed for ' + session.id + ':', error instanceof Error ? error.message : String(error));
    first = { confirmed: false, path: 'playback_start', ttsFirstByteMs: null, playbackStartMs: null, reason: 'error' };
  }

  if (first.confirmed) {
    if (state) state.lastSpeakTiming = { ...first, retried: false };
    return true;
  }

  // Do not retry if muted, hung up, or intentionally cancelled by a newer turn/barge-in.
  if (muteInterrupted(session.id, epoch) || first.reason === 'cancelled' || !runtime.has(session.id)) {
    if (state) state.lastSpeakTiming = { ...first, retried: false };
    return false;
  }

  console.warn('[campaign] playback start not confirmed for ' + session.id + ' (path=' + first.path + ', reason=' + (first.reason ?? 'unknown') + '); retrying once.');
  let second: SpeakAttemptResult;
  try {
    second = await speakOnCallUnchecked(session, text, config, { ...options, forceRest: first.path === 'stream' });
  } catch (error) {
    console.warn('[campaign] speakOnCall retry failed for ' + session.id + ':', error instanceof Error ? error.message : String(error));
    second = { confirmed: false, path: 'playback_start', ttsFirstByteMs: null, playbackStartMs: null, reason: 'retry_error' };
  }

  if (state) state.lastSpeakTiming = { ...second, retried: true };
  if (!second.confirmed) {
    console.warn('[campaign] speakOnCall failed after retry for ' + session.id + ' (path=' + second.path + ', reason=' + (second.reason ?? 'unknown') + ').');
  }
  return second.confirmed;
}

async function speakOnCallUnchecked(
  session: SessionRow,
  text: string,
  config: OutboundCampaignConfig,
  options?: { atomic?: boolean; forceRest?: boolean },
): Promise<SpeakAttemptResult> {
  text = enforceDanielContactDetails(stripStageDirections(text));
  if (!session.customerCallControlId) {
    return { confirmed: false, path: 'playback_start', ttsFirstByteMs: null, playbackStartMs: null, reason: 'no_control_id' };
  }
  const speakStartedAt = Date.now();
  const state: LiveRuntime = runtime.get(session.id) ?? { speaking: false, waitingForHello: false, helloTimer: null, durationTimer: null, answeredAtMs: null, lastSpeakText: '', amd: emptyAmdState() };
  resolvePlaybackStartWaiter(state, false);
  state.speaking = true;
  state.currentPlaybackConfirmed = false;
  state.lastSpeakText = text;
  const playbackToken = randomUUID();
  state.playbackToken = playbackToken;
  const clientState = Buffer.from(JSON.stringify({ sessionId: session.id, role: 'customer', playbackToken })).toString('base64');
  runtime.set(session.id, state);

  const isCancelled = () => isAgentMuted(session.id) || runtime.get(session.id)?.playbackToken !== playbackToken;

  try {
    if (!options?.atomic && !options?.forceRest && config.agent.voiceProvider === 'cartesia' && streamPlaybackReady(session.customerCallControlId)) {
      let ttsFirstByteMs: number | null = null;
      const started = await speakViaStream(session.customerCallControlId, {
        text,
        voiceId: config.agent.voiceId || CARTESIA_DANIEL_VOICE_ID,
        modelId: config.agent.modelId || CARTESIA_SONIC_MODEL,
        speed: config.agent.speakingRate || config.cadence.speakingRate,
        volume: config.agent.volume,
        emotion: resolveDanielEmotion(config.agent.emotion),
        cartesiaVersion: CARTESIA_VERSION,
        isCancelled,
        onFirstAudio: () => {
          ttsFirstByteMs = Date.now() - speakStartedAt;
          const live = runtime.get(session.id);
          if (live && live.playbackToken === playbackToken) live.currentPlaybackConfirmed = true;
          void (async () => {
            const current = await getSession(session.id);
            if (!current || current.firstWordAt || runtime.get(session.id)?.playbackToken !== playbackToken) return;
            const firstWordAt = new Date();
            const latency = current.helloAt ? Math.max(0, firstWordAt.getTime() - current.helloAt.getTime()) : null;
            await updateSession(session.id, { firstWordAt, ...(latency !== null ? { helloToFirstWordMs: latency } : {}) });
          })().catch(() => undefined);
        },
        onEnd: () => {
          const live = runtime.get(session.id);
          if (live && live.playbackToken === playbackToken) {
            live.speaking = false;
            live.currentPlaybackConfirmed = false;
            live.playbackToken = undefined;
            live.playbackEndedAtMs = Date.now();
            const cb = live.onPlaybackEnded;
            live.onPlaybackEnded = undefined;
            cb?.();
          }
        },
        onStop: (info) => {
          if (!info.completed) {
            const actual = truncateToPlayedText(text, info.sentMs, info.playedRatio);
            void replaceLastAgentTranscriptLine(session.id, text, actual).catch(() => undefined);
          }
        },
      });
      if (started) {
        return { confirmed: true, path: 'stream', ttsFirstByteMs, playbackStartMs: ttsFirstByteMs };
      }
      if (isCancelled()) {
        return { confirmed: false, path: 'stream', ttsFirstByteMs: null, playbackStartMs: null, reason: 'cancelled' };
      }
      console.warn('[campaign] stream TTS failed for ' + session.id + '; falling back to REST playback_start.');
    }

    const waitForStart = (): Promise<boolean> => new Promise<boolean>((resolve) => {
      const timeoutMs = playbackConfirmTimeoutMs();
      const timer = setTimeout(() => {
        if (state.playbackStartWaiter?.token === playbackToken) {
          state.playbackStartWaiter = null;
        }
        resolve(false);
      }, timeoutMs);
      state.playbackStartWaiter = { token: playbackToken, resolve, timer };
    });

    if (config.agent.voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY) {
      const audio = await previewCartesiaVoice({
        voiceId: config.agent.voiceId || CARTESIA_DANIEL_VOICE_ID,
        text,
        speed: config.agent.speakingRate || config.cadence.speakingRate,
        emotion: resolveDanielEmotion(config.agent.emotion),
        volume: config.agent.volume,
        modelId: config.agent.modelId,
      });
      const ttsFirstByteMs = Date.now() - speakStartedAt;
      if (isCancelled()) {
        return { confirmed: false, path: 'playback_start', ttsFirstByteMs, playbackStartMs: null, reason: 'cancelled' };
      }
      state.lastPlaybackDurationMs = wavDurationMs(audio.bytes);
      const audioId = rememberAudio(audio.bytes, audio.contentType);
      const key = process.env.TELNYX_CALL_BRIDGE_WEBHOOK_SECRET || process.env.OUTBOUND_CAMPAIGN_WEBHOOK_SECRET || process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET || '';
      const confirmPromise = waitForStart();
      await telnyx('POST', '/calls/' + encodeURIComponent(session.customerCallControlId) + '/actions/playback_start', {
        audio_url: publicBase() + '/api/outbound-campaigns/audio/' + audioId + '?key=' + encodeURIComponent(key),
        audio_type: 'wav',
        client_state: clientState,
        command_id: playbackToken,
      });
      const confirmed = await confirmPromise;
      const playbackStartMs = confirmed ? Date.now() - speakStartedAt : null;
      if (!confirmed && state.playbackToken === playbackToken) {
        state.speaking = false;
        state.playbackToken = undefined;
      }
      return {
        confirmed,
        path: 'playback_start',
        ttsFirstByteMs,
        playbackStartMs,
        ...(confirmed ? {} : { reason: isCancelled() ? 'cancelled' : 'start_timeout' }),
      };
    }

    const confirmPromise = waitForStart();
    await telnyx('POST', '/calls/' + encodeURIComponent(session.customerCallControlId) + '/actions/speak', {
      payload: text,
      voice: config.agent.voiceProvider === 'telnyx' ? config.agent.voiceId || 'female' : 'female',
      language: 'en-US',
      client_state: clientState,
      command_id: playbackToken,
    });
    const confirmed = await confirmPromise;
    const playbackStartMs = confirmed ? Date.now() - speakStartedAt : null;
    if (!confirmed && state.playbackToken === playbackToken) {
      state.speaking = false;
      state.playbackToken = undefined;
    }
    return {
      confirmed,
      path: 'speak',
      ttsFirstByteMs: playbackStartMs,
      playbackStartMs,
      ...(confirmed ? {} : { reason: isCancelled() ? 'cancelled' : 'start_timeout' }),
    };
  } catch (error) {
    resolvePlaybackStartWaiter(state, false, playbackToken);
    if (state.playbackToken === playbackToken) {
      state.speaking = false;
      state.currentPlaybackConfirmed = false;
      state.playbackToken = undefined;
    }
    throw error;
  }
}

async function stopSpeaking(session: SessionRow): Promise<void> {
  const state = runtime.get(session.id);
  // Invalidate queued/in-flight audio before awaiting the stop command.
  if (state) {
    resolvePlaybackStartWaiter(state, false);
    state.speaking = false;
    state.currentPlaybackConfirmed = false;
    state.playbackToken = undefined;
  }
  if (!session.customerCallControlId) return;
  stopStreamPlayback(session.customerCallControlId);
  try {
    await telnyx('POST', '/calls/' + encodeURIComponent(session.customerCallControlId) + '/actions/playback_stop', {});
  } catch {
    try {
      await telnyx('POST', '/calls/' + encodeURIComponent(session.customerCallControlId) + '/actions/speak', {
        payload: ' ',
        voice: 'female',
        stop: 'current',
      });
    } catch {
      // Best-effort barge-in.
    }
  }
}

export async function placeCampaignCall(input: {
  campaignId: string;
  lead: LeadRow;
  toNumber: string;
  testCall: boolean;
}): Promise<SessionRow> {
  const campaign = await getCampaign(input.campaignId);
  if (!campaign) throw new Error('Campaign not found.');
  const config = campaignConfig(campaign);
  const connectionId = process.env.TELNYX_CALL_BRIDGE_CONNECTION_ID;
  const from = resolveCampaignFromNumber(config.agent);
  const hook = webhookUrl();
  if (!process.env.TELNYX_API_KEY || !connectionId || !hook) {
    throw new Error('TELNYX_API_KEY, TELNYX_CALL_BRIDGE_CONNECTION_ID, and a Telnyx webhook secret are required to dial.');
  }
  if (!from) {
    throw new Error('This campaign agent has no from-number. Set the RT01 caller ID before dialing.');
  }
  const sessionId = randomUUID();
  const session = await insertSession({
    id: sessionId,
    campaignId: input.campaignId,
    leadId: input.lead.id,
    agentId: config.agent.agentId || 'RT01',
    spokenName: config.agent.spokenName || 'Daniel',
    testCall: input.testCall,
    status: 'dialing',
    stage: 'opening',
    sentiment: 'unknown',
    toNumber: input.toNumber,
    fromNumber: from,
    conferenceName: `occ-${sessionId}`,
    transcript: '',
  });
  runtime.set(sessionId, { speaking: false, waitingForHello: false, helloTimer: null, durationTimer: null, answeredAtMs: null, lastSpeakText: '', amd: emptyAmdState() });
  await logCampaignCallStart(session, input.lead);
  let json: Record<string, unknown>;
  try {
    json = await telnyx('POST', '/calls', {
    connection_id: connectionId,
    from,
    to: input.toNumber,
    webhook_url: hook,
    timeout_secs: config.cadence.ringTimeoutSecs || 40,
    answering_machine_detection: 'premium',
    conference_config: {
      conference_name: session.conferenceName,
      start_conference_on_enter: true,
      end_conference_on_exit: true,
    },
    client_state: Buffer.from(JSON.stringify({ sessionId, role: 'customer' })).toString('base64'),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Dial failed';
    await updateSession(sessionId, { status: 'failed', outcome: 'failed', lastError: message, endedAt: new Date() });
    await logCampaignCallFinal(sessionId, { failed: true, hangupCause: message });
    throw error;
  }
  const data = json.data as { call_control_id?: string } | undefined;
  const updated = await updateSession(sessionId, {
    customerCallControlId: data?.call_control_id ?? null,
    status: 'ringing',
  });
  if (!input.testCall) {
    await patchLead(input.lead.id, {
      callStatus: 'ringing',
      attempts: input.lead.attempts + 1,
      lastAttemptAt: new Date(),
    });
  }
  await appendEvent(input.campaignId, input.testCall ? 'test_dial' : 'dial', `${config.agent.agentId} (${config.agent.spokenName}) ${input.testCall ? 'test-called' : 'dialed'} ${input.lead.businessName} at ${input.toNumber}.`, {
    leadId: input.lead.id,
    callId: sessionId,
    detail: { agentId: config.agent.agentId, spokenName: config.agent.spokenName, voiceId: config.agent.voiceId },
  });
  return updated ?? session;
}

export async function startTestCall(campaignId: string, toNumber: string, leadId: string): Promise<SessionRow> {
  const phone = normalizeNanpPhone(toNumber);
  if (!phone) throw new Error('Enter a 10-digit US number for the test call.');
  const lead = await getLead(leadId);
  if (!lead || lead.campaignId !== campaignId) throw new Error('Pick a sample lead from this campaign.');
  await waitForCampaignQa(campaignId);
  return placeCampaignCall({ campaignId, lead, toNumber: phone, testCall: true });
}

function inboundLead(session: SessionRow, lead: LeadRow | null): LeadRow {
  if (lead) return lead;
  return {
    id: '',
    campaignId: session.campaignId,
    contactId: session.crmContactId,
    businessName: 'Don Matthews Design',
    industry: '',
    whatTheyDo: '',
    city: '',
    state: '',
    websiteUrl: '',
    websiteProblem: '',
    problemVerifiedOn: '',
    mainPhone: session.toNumber,
    phoneE164: session.toNumber,
    phoneLineType: '',
    businessEmail: '',
    decisionMakerName: '',
    decisionMakerTitle: '',
    decisionMakerDirectContact: '',
    yearsInBusiness: '',
    googleRating: '',
    googleReviews: '',
    callOpener: '',
    sources: '',
    notes: '',
    websiteContactName: null,
    websiteContactRole: null,
    capturedEmail: null,
    emailDeclined: false,
    emailUnsubscribed: false,
    followUpEmailSentAt: null,
    introEmailSentAt: null,
    introEmailStatus: null,
    introResendId: null,
    callAfter: null,
    consentRecorded: false,
    callStatus: 'connected',
    attempts: 0,
    outcome: null,
    followUpAt: null,
    skipReason: null,
    lastAttemptAt: null,
    lastAttemptLocalDay: null,
    lastAttemptLocalHour: null,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  } as LeadRow;
}

export async function handleCampaignInboundCall(payload: Record<string, unknown>, callControlId: string): Promise<void> {
  await onInboundInitiated(payload, callControlId);
}

async function onInboundInitiated(payload: Record<string, unknown>, callControlId: string): Promise<void> {
  const direction = String(payload.direction ?? '');
  if (direction && direction !== 'incoming') return;
  const to = String(payload.to ?? '');
  const from = String(payload.from ?? '');
  const campaigns = await listCampaigns();
  const campaign = campaigns.find((row) => resolveCampaignFromNumber(campaignConfig(row).agent) === to) ?? campaigns[0];
  if (!campaign) return;
  const config = campaignConfig(campaign);
  const ourNumber = resolveCampaignFromNumber(config.agent);
  if (!ourNumber || (to && to !== ourNumber)) return;
  const caller = normalizeNanpPhone(from) || from;
  const lead = caller ? await findLeadByPhone(caller) : null;
  const sessionId = randomUUID();
  const session = await insertSession({
    id: sessionId,
    campaignId: campaign.id,
    leadId: lead?.id ?? null,
    agentId: 'RT01',
    spokenName: 'Daniel',
    testCall: false,
    status: 'ringing',
    stage: 'opening',
    sentiment: 'unknown',
    toNumber: caller || from,
    fromNumber: ourNumber,
    conferenceName: `occ-in-${sessionId}`,
    customerCallControlId: callControlId,
    transcript: '',
  });
  runtime.set(sessionId, { speaking: false, waitingForHello: false, helloTimer: null, durationTimer: null, answeredAtMs: null, lastSpeakText: '', amd: emptyAmdState() });
  if (lead) await logCampaignCallStart(session, lead);
  await telnyx('POST', `/calls/${encodeURIComponent(callControlId)}/actions/answer`, {});
  await appendEvent(campaign.id, 'inbound', `Inbound call from ${caller || 'unknown'} answered by Daniel.`, {
    callId: sessionId,
    leadId: lead?.id ?? null,
    detail: { matched: Boolean(lead), caller },
  });
}

async function onAnswered(session: SessionRow): Promise<void> {
  const campaign = await getCampaign(session.campaignId);
  if (!campaign) return;
  const config = campaignConfig(campaign);
  const state: LiveRuntime = runtime.get(session.id) ?? { speaking: false, waitingForHello: false, helloTimer: null, durationTimer: null, answeredAtMs: null, lastSpeakText: '', amd: emptyAmdState() };
  if (state.answeredAtMs || session.answeredAt) return;
  const isInbound = Boolean(session.conferenceName?.startsWith('occ-in-'));
  state.waitingForHello = isInbound ? false : config.agent.waitForHello;
  state.testCall = Boolean(session.testCall);
  if (session.customerCallControlId) runtimeByControlId.set(session.customerCallControlId, session.id);
  if (session.customerCallControlId) prewarmCartesiaTts(session.customerCallControlId, CARTESIA_VERSION);
  if (isInbound) state.amd = lockHuman(state.amd);
  state.answeredAtMs = Date.now();
  const answeredMute = agentMuteState(session.id);
  if (answeredMute && session.customerCallControlId) answeredMute.controlId = session.customerCallControlId;
  runtime.set(session.id, state);
  await updateSession(session.id, { status: 'connected', answeredAt: new Date(), ...(isInbound ? { amdDecision: 'human' } : {}) });
  if (session.customerCallControlId) {
    const ccid = session.customerCallControlId;
    bindListenControlId(ccid, session.id);
    const media = streamUrl(ccid);
    // Start media streaming, fallback transcription, and recording concurrently in the background
    // with a 5 s timeout so a slow Telnyx API response NEVER stalls arming hello timers or the opener
    // (fixes 20 s answer-to-first-word stalls on f4d744c7 and 6413d770).
    void Promise.allSettled([
      media
        ? telnyx('POST', `/calls/${encodeURIComponent(ccid)}/actions/streaming_start`, {
            stream_url: media,
            stream_track: isInbound ? 'inbound_track' : 'both_tracks',
            stream_codec: 'PCMU',
            // Bidirectional lets Daniel's streamed speech be written straight into the call.
            ...(streamingConfigured() ? {
              stream_bidirectional_mode: 'rtp',
              stream_bidirectional_codec: 'PCMU',
              stream_bidirectional_sampling_rate: 8000,
            } : {}),
          }, 5_000).then(() => {
            if (streamingConfigured()) markBidirectional(ccid);
          })
        : Promise.resolve(),
      telnyx('POST', `/calls/${encodeURIComponent(ccid)}/actions/transcription_start`, {
        language: 'en',
        transcription_engine: 'Telnyx',
        transcription_tracks: 'inbound',
      }, 5_000),
      config.compliance.recordingEnabled
        ? telnyx('POST', `/calls/${encodeURIComponent(ccid)}/actions/record_start`, {
            format: 'mp3',
            channels: 'dual',
            play_beep: false,
          }, 5_000)
        : Promise.resolve(),
    ]).then((settled) => {
      for (const r of settled) {
        if (r.status === 'rejected') {
          console.warn('[campaign] onAnswered media/transcription action failed:', r.reason instanceof Error ? r.reason.message : String(r.reason));
        }
      }
    });
  }
  if (state.durationTimer) clearTimeout(state.durationTimer);
  const maxMs = (config.cadence.maxCallSeconds || 240) * 1000;
  state.durationTimer = setTimeout(() => {
    void endCallForLimit(session.id, 'max_duration', 'I need to let you go. Thanks for your time. Goodbye.');
  }, maxMs);
  armRingbackGuard(session.id, state);
  runtime.set(session.id, state);
  if (isInbound) {
    // Greet inbound callers immediately (~350 ms after answer) so they hear Daniel right away.
    setTimeout(() => {
      const live = runtime.get(session.id);
      if (!live || live !== state || live.openingStarted) return;
      void beginConversation(session.id, '(inbound)', { earlySpeech: true }).catch((error) => console.error('[campaign] inbound greeting failed:', error));
    }, 350);
  } else if (config.agent.waitForHello) {
    if (state.waitingForHello && !state.openingStarted && !state.amd.voicemailLeft) {
      armHelloTimers(session.id, state, config);
    }
  } else if (!state.openingStarted && !state.amd.voicemailLeft) {
    await beginConversation(session.id, '(answered)');
  }
  await appendEvent(session.campaignId, 'answered', `${session.testCall ? 'Test call' : isInbound ? 'Inbound call' : 'Call'} answered. ${isInbound ? 'Greeting caller immediately.' : config.agent.waitForHello ? 'Waiting for recipient speech.' : 'Live opener requested.'}`, {
    callId: session.id,
    leadId: session.leadId,
  });
}

// Fast-opener & silent-pickup handling:
// Start Daniel's opener ~500 ms after the end of the first human speech burst
// (inbound PCMU speech energy, Deepgram SpeechStarted/partial, or Deepgram speech_final/UtteranceEnd),
// never waiting for Telnyx AMD or a slow Telnyx final transcript. If no speech starts within
// ~1.5 s of answer, start the opener anyway. If AMD later reports machine, stopSpeaking() and
// hand off to the voicemail flow.
const HELLO_MIN_WAIT_MS = 9000;
const HELLO_PROMPT_AT_MS = 3000;
const HELLO_VOICE_GRACE_MS = 3000;
const HELLO_MAX_EXTENSIONS = 3;
const HELLO_POST_SPEECH_MS = 280;
const HELLO_STREAM_FINAL_DELAY_MS = 120;
const HELLO_FALLBACK_OPENER_MS = 3200;
export const MAX_SILENCE_PROMPTS_PER_CALL = 1;
const HELLO_MAX_HUMAN_BURST_MS = 2200;

/**
 * Compute how long to wait after greeting speech activity before firing the fast human opener.
 * Returns null when continuous speech has lasted longer than a normal human greeting (> 2.2 s)
 * so Daniel NEVER talks over a continuing voicemail or IVR greeting.
 */
export function computeHelloOpenerWaitMs(
  nowMs: number,
  firstSpeechAtMs: number,
  delayMs = HELLO_POST_SPEECH_MS,
): number | null {
  const elapsed = Math.max(0, nowMs - firstSpeechAtMs);
  if (elapsed > HELLO_MAX_HUMAN_BURST_MS) return null;
  return delayMs;
}
const HELLO_ENERGY_MIN_FRAMES = 2;
const EARLY_OPENER_ECHO_WINDOW_MS = 2000;

function helloWaitMs(config: OutboundCampaignConfig): number {
  return Math.max(config.agent.helloTimeoutMs || 0, HELLO_MIN_WAIT_MS);
}

function armHelloTimers(sessionId: string, state: LiveRuntime, config: OutboundCampaignConfig, delayMs = helloWaitMs(config)): void {
  if (isAgentMuted(sessionId)) { agentMuteState(sessionId)!.deferredOpener = true; return; }
  if (state.helloTimer) clearTimeout(state.helloTimer);
  state.helloTimer = setTimeout(() => { void hangupWithoutGreeting(sessionId).catch(() => undefined); }, delayMs);
  if (!state.helloFallbackTimer && !state.inboundVoiceAtMs) {
    state.helloFallbackTimer = setTimeout(() => {
      state.helloFallbackTimer = null;
      void (async () => {
        const live = runtime.get(sessionId);
        if (!live || live !== state || !live.waitingForHello || live.openingStarted || live.amd.voicemailLeft) return;
        if (live.inboundVoiceAtMs || live.ringbackJunkSeen || (live.amd.machineReported && !live.amd.humanLocked)) return;
        await beginConversation(sessionId, '(answered)', { earlySpeech: true });
      })().catch((error) => console.error('[campaign] fallback opener failed:', error));
    }, HELLO_FALLBACK_OPENER_MS);
  }
}

function clearHelloTimers(state: LiveRuntime | undefined): void {
  if (!state) return;
  if (state.helloTimer) clearTimeout(state.helloTimer);
  state.helloTimer = null;
  if (state.helloPromptTimer) clearTimeout(state.helloPromptTimer);
  state.helloPromptTimer = null;
  if (state.helloOpenerTimer) clearTimeout(state.helloOpenerTimer);
  state.helloOpenerTimer = null;
  if (state.helloFallbackTimer) clearTimeout(state.helloFallbackTimer);
  state.helloFallbackTimer = null;
}

function clearWatchdogTimers(state: LiveRuntime | undefined): void {
  if (!state) return;
  if (state.silenceCheckTimer) clearTimeout(state.silenceCheckTimer);
  state.silenceCheckTimer = null;
  if (state.silenceHangupTimer) clearTimeout(state.silenceHangupTimer);
  state.silenceHangupTimer = null;
  if (state.ringbackTimer) clearTimeout(state.ringbackTimer);
  state.ringbackTimer = null;
  if (state.openerRepromptTimer) clearTimeout(state.openerRepromptTimer);
  state.openerRepromptTimer = null;
  if (state.voicemailSilenceTimer) clearTimeout(state.voicemailSilenceTimer);
  state.voicemailSilenceTimer = null;
  if (state.machineCapTimer) clearTimeout(state.machineCapTimer);
  state.machineCapTimer = null;
}

function armMachineDurationCap(sessionId: string, state: LiveRuntime): void {
  if (state.machineCapTimer) return;
  const elapsed = state.answeredAtMs ? Math.max(0, Date.now() - state.answeredAtMs) : 0;
  const remaining = Math.max(5_000, machineMaxDurationMs() - elapsed);
  state.machineCapTimer = setTimeout(() => {
    state.machineCapTimer = null;
    void (async () => {
      const live = runtime.get(sessionId);
      if (!live || live !== state || live.humanConversationConfirmed) return;
      const session = await getSession(sessionId);
      if (!session || session.status === 'ended' || isAgentMuted(sessionId)) return;
      const outcome = session.voicemailLeft ? 'voicemail' : 'voicemail_no_message';
      await appendEvent(session.campaignId, 'watchdog', 'Hung up after machine/voicemail duration cap (~45 s).', { callId: session.id, leadId: session.leadId });
      await updateSession(sessionId, { stage: 'ended', outcome });
      if (session.customerCallControlId) {
        await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
      }
    })().catch(() => undefined);
  }, remaining);
}

function clearSilenceTimers(state: LiveRuntime | undefined): void {
  if (!state) return;
  if (state.silenceCheckTimer) clearTimeout(state.silenceCheckTimer);
  state.silenceCheckTimer = null;
  if (state.silenceHangupTimer) clearTimeout(state.silenceHangupTimer);
  state.silenceHangupTimer = null;
  if (state.openerRepromptTimer) clearTimeout(state.openerRepromptTimer);
  state.openerRepromptTimer = null;
}

function armRingbackGuard(sessionId: string, state: LiveRuntime): void {
  if (isAgentMuted(sessionId)) return;
  if (state.ringbackTimer) clearTimeout(state.ringbackTimer);
  state.ringbackTimer = setTimeout(() => {
    state.ringbackTimer = null;
    void (async () => {
      const live = runtime.get(sessionId);
      if (!live || live !== state || live.receivedHumanTranscript || live.amd.machineReported || live.waitingForBeep || live.amd.voicemailLeft) return;
      if (live.onHoldUntilMs && Date.now() < live.onHoldUntilMs) return;
      const session = await getSession(sessionId);
      if (!session || session.status === 'ended' || session.voicemailLeft || isAgentMuted(sessionId)) return;
      await appendEvent(session.campaignId, 'watchdog', 'Hung up after extended ringback or hold music with no speech.', { callId: session.id, leadId: session.leadId });
      await updateSession(sessionId, { stage: 'ended', outcome: 'no_decision' });
      if (session.customerCallControlId) {
        await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
      }
    })().catch(() => undefined);
  }, ringbackTimeoutMs());
}

function transferActive(state: LiveRuntime | undefined): boolean {
  return Boolean(state?.transferPhase && state.transferPhase !== 'done');
}

function armPostSpeechWatchdogs(sessionId: string, state: LiveRuntime, config: OutboundCampaignConfig, isOpener = false): void {
  clearSilenceTimers(state);
  if (isAgentMuted(sessionId)) return;
  if (transferActive(state)) return;
  if (state.amd.machineReported || state.waitingForBeep || state.amd.voicemailLeft) return;
  // speakOnCall resolves on the first audio chunk while Daniel is still talking (~8 s opener).
  // Wait until playback actually finishes before starting the post-speech silence watchdogs so
  // openerReprompt / silenceCheck never fire mid-sentence and silently die.
  if (state.speaking) {
    let armed = false;
    const armNow = () => {
      if (armed) return;
      armed = true;
      const live = runtime.get(sessionId);
      if (!live || live !== state || live.speaking) return;
      armPostSpeechWatchdogs(sessionId, live, config, isOpener);
    };
    const prev = state.onPlaybackEnded;
    state.onPlaybackEnded = () => {
      prev?.();
      armNow();
    };
    const words = (state.lastSpeakText || '').trim().split(/\s+/).filter(Boolean).length;
    const estimatedMs = state.lastPlaybackDurationMs && state.lastPlaybackDurationMs > 0
      ? state.lastPlaybackDurationMs
      : Math.max(3_000, words * 450 + 1_200);
    const fallbackMs = Math.max(4_000, estimatedMs + 1_500);
    const scheduleFallback = (delay: number) => {
      state.silenceHangupTimer = setTimeout(() => {
        state.silenceHangupTimer = null;
        const live = runtime.get(sessionId);
        if (!live || live !== state) return;
        const controlId = [...runtimeByControlId.entries()].find(([, id]) => id === sessionId)?.[0];
        if (live.speaking && streamIsPlaying(controlId)) {
          // Stream is still sending audio. Do not treat playback as finished.
          scheduleFallback(500);
          return;
        }
        if (live.speaking) {
          live.speaking = false;
          live.playbackEndedAtMs = Date.now();
        }
        armNow();
      }, delay);
    };
    scheduleFallback(fallbackMs);
    return;
  }
  const now = Date.now();
  if (state.onHoldUntilMs && now < state.onHoldUntilMs) {
    const remaining = state.onHoldUntilMs - now;
    state.silenceHangupTimer = setTimeout(() => {
      state.silenceHangupTimer = null;
      const live = runtime.get(sessionId);
      if (!live || live !== state) return;
      live.onHoldUntilMs = undefined;
      armPostSpeechWatchdogs(sessionId, live, config, false);
    }, remaining);
    return;
  }
  const checkMs = Math.max(4_000, silenceCheckMs());
  const hangupMs = Math.max(checkMs + 3_000, silenceHangupMs());
  void isOpener;
  if (!state.silencePrompted && (state.silencePromptCount ?? 0) < MAX_SILENCE_PROMPTS_PER_CALL) {
    const armedAt = now;
    const playback = state.playbackToken;
    const scheduleCheck = (delay: number) => {
      state.silenceCheckTimer = setTimeout(() => {
        state.silenceCheckTimer = null;
        void (async () => {
          const live = runtime.get(sessionId);
          if (!live || live !== state || transferActive(live) || live.silencePrompted || (live.silencePromptCount ?? 0) >= MAX_SILENCE_PROMPTS_PER_CALL || live.speaking || live.amd.machineReported || live.waitingForBeep || live.amd.voicemailLeft) return;
          if (live.onHoldUntilMs && Date.now() < live.onHoldUntilMs) return;
          if (live.playbackToken !== playback) return;
          const quietSince = Math.max(armedAt, live.playbackEndedAtMs ?? 0, live.lastCallerAudioAtMs ?? 0);
          const remaining = checkMs - (Date.now() - quietSince);
          if (remaining > 0 || live.pendingFinal) {
            scheduleCheck(Math.max(remaining, 500));
            return;
          }
          const session = await getSession(sessionId);
          if (!session || session.status === 'ended' || session.voicemailLeft || isAgentMuted(sessionId)) return;
          if (runtime.get(sessionId) !== live || live.speaking || live.silencePrompted || (live.silencePromptCount ?? 0) >= MAX_SILENCE_PROMPTS_PER_CALL) return;
          live.silencePrompted = true;
          live.openerReprompted = true;
          live.silencePromptCount = (live.silencePromptCount ?? 0) + 1;
          const checkLine = 'Hello, are you still there?';
          if (await speakOnCall(session, checkLine, config)) await appendTranscript(sessionId, 'Agent', checkLine);
        })().catch(() => undefined);
      }, delay);
    };
    scheduleCheck(checkMs);
  }

  state.silenceHangupTimer = setTimeout(() => {
    state.silenceHangupTimer = null;
    void (async () => {
      const live = runtime.get(sessionId);
      if (!live || live !== state || transferActive(live) || live.amd.machineReported || live.waitingForBeep || live.amd.voicemailLeft) return;
      if (live.onHoldUntilMs && Date.now() < live.onHoldUntilMs) return;
      const session = await getSession(sessionId);
      if (!session || session.status === 'ended' || session.voicemailLeft || isAgentMuted(sessionId)) return;
      await appendEvent(session.campaignId, 'watchdog', 'Hung up after prolonged dead air from the far end.', { callId: session.id, leadId: session.leadId });
      await updateSession(sessionId, { stage: 'ended', outcome: 'no_decision' });
      if (session.customerCallControlId) {
        await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
      }
    })().catch(() => undefined);
  }, hangupMs);
}

function resetVoicemailSilenceTimer(sessionId: string, state: LiveRuntime): void {
  if (state.voicemailSilenceTimer) clearTimeout(state.voicemailSilenceTimer);
  state.voicemailSilenceTimer = setTimeout(() => {
    state.voicemailSilenceTimer = null;
    void (async () => {
      const live = runtime.get(sessionId);
      if (!live || live !== state || live.amd.humanLocked || live.amd.voicemailLeft || !live.waitingForBeep) return;
      live.amd = { ...live.amd, machineReported: true, greetingEnded: true };
      await handleVoicemail(sessionId);
    })().catch(() => undefined);
  }, voicemailSilenceMs());
}

async function enterVoicemailWait(session: SessionRow, state: LiveRuntime): Promise<void> {
  if (state.humanConversationConfirmed || state.amd.voicemailLeft) return;
  clearHelloTimers(state);
  clearSilenceTimers(state);
  if (state.turnTimer) clearTimeout(state.turnTimer);
  state.waitingForHello = false;
  state.waitingForBeep = true;
  state.amd = { ...state.amd, humanLocked: false, machineReported: true };
  state.turnVersion = (state.turnVersion ?? 0) + 1;
  if (state.speaking) await stopSpeaking(session);
  await updateSession(session.id, { amdDecision: 'machine' });
  armMachineDurationCap(session.id, state);
  resetVoicemailSilenceTimer(session.id, state);
}

async function handleIvrTranscript(session: SessionRow, state: LiveRuntime, kind: 'ivr_dtmf' | 'ivr_no_dtmf'): Promise<void> {
  if (isAgentMuted(session.id)) return;
  clearHelloTimers(state);
  clearSilenceTimers(state);
  if (state.turnTimer) clearTimeout(state.turnTimer);
  state.turnVersion = (state.turnVersion ?? 0) + 1;
  if (state.speaking) await stopSpeaking(session);
  if (kind === 'ivr_dtmf' && !state.dtmfZeroSent && session.customerCallControlId) {
    state.dtmfZeroSent = true;
    state.waitingForHello = true;
    state.openingStarted = false;
    try {
      await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/send_dtmf`, { digits: '0' });
      await appendEvent(session.campaignId, 'ivr', 'Phone menu detected; sent DTMF 0 to reach an operator.', { callId: session.id, leadId: session.leadId });
      return;
    } catch {
      // Fall through to clean hangup if DTMF fails.
    }
  }
  await appendEvent(session.campaignId, 'ivr', 'Phone menu detected; hanging up cleanly.', { callId: session.id, leadId: session.leadId });
  await updateSession(session.id, { stage: 'ended', outcome: 'ivr' });
  if (session.customerCallControlId) {
    await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
  }
}

async function handleAiReceptionist(
  session: SessionRow,
  state: LiveRuntime,
  config: OutboundCampaignConfig,
  lead: LeadRow,
): Promise<void> {
  if (state.amd.voicemailLeft) return;
  state.amd = { ...state.amd, voicemailLeft: true };
  clearHelloTimers(state);
  clearWatchdogTimers(state);
  if (state.turnTimer) { clearTimeout(state.turnTimer); state.turnTimer = undefined; }
  state.waitingForHello = false;
  state.waitingForBeep = false;
  state.turnVersion = (state.turnVersion ?? 0) + 1;
  if (state.speaking) await stopSpeaking(session);
  const seller = config.agent.sellerName?.trim() || 'Don Matthews Design';
  const who = config.agent.spokenName?.trim() || 'Daniel';
  const reply = `Thanks so much! Please let the office know ${who} with ${seller} called about their website — they can reach me at 8 3 2, 3 0 7, 1 2 3 4 or daniel at don matthews dot live. Have a great day, goodbye.`;
  await speakOnCall(session, reply, config, { atomic: true });
  await appendTranscript(session.id, 'Agent', reply);
  await updateSession(session.id, { status: 'ended', stage: 'ended', outcome: 'ai_receptionist' });
  if (!session.testCall && lead.id) await patchLead(lead.id, { outcome: 'ai_receptionist' });
  await appendEvent(session.campaignId, 'ai_receptionist', `Conversational AI receptionist answered for ${lead.businessName}; left brief callback note and ended politely (no text sent).`, {
    callId: session.id,
    leadId: lead.id || null,
  });
  if (session.customerCallControlId) {
    const ccid = session.customerCallControlId;
    let hungUp = false;
    const hangupAfterTail = () => {
      if (hungUp) return;
      hungUp = true;
      setTimeout(() => {
        const hangup = () => { void telnyx('POST', `/calls/${encodeURIComponent(ccid)}/actions/hangup`, {}).catch(() => undefined); };
        if (isAgentMuted(session.id)) agentMuteState(session.id)!.deferredHangups.push(hangup);
        else hangup();
      }, 1_000);
    };
    state.onPlaybackEnded = hangupAfterTail;
    if (!state.speaking) hangupAfterTail();
    else setTimeout(() => { if (!hungUp) hangupAfterTail(); }, voicemailHangupFallbackMs(state.lastPlaybackDurationMs, reply));
  }
}

function noteHelloSpeechActivity(sessionId: string, state: LiveRuntime, delayMs = HELLO_POST_SPEECH_MS): void {
  if (isAgentMuted(sessionId)) return;
  if (!state.waitingForHello || state.openingStarted || state.amd.voicemailLeft) return;
  if (state.amd.machineReported && !state.amd.humanLocked) return;
  if (state.helloFallbackTimer) {
    clearTimeout(state.helloFallbackTimer);
    state.helloFallbackTimer = null;
  }
  const now = Date.now();
  state.inboundVoiceAtMs = now;
  if (!state.helloFirstSpeechAtMs) state.helloFirstSpeechAtMs = now;
  if (state.helloOpenerTimer) {
    clearTimeout(state.helloOpenerTimer);
    state.helloOpenerTimer = null;
  }
  let waitMs = computeHelloOpenerWaitMs(now, state.helloFirstSpeechAtMs, delayMs);
  if (waitMs === null) {
    // Continuous speech > 2.2 s looks like a voicemail/IVR greeting — do NOT talk over it.
    // Test calls and short transcribed human greetings can still open after a pause.
    const partial = state.helloPartial?.trim();
    const shortHumanText = Boolean(partial && partial.split(/\s+/).length <= 12 && classifyMachineTranscript(partial) === 'human');
    if (!state.testCall && !shortHumanText) return;
    waitMs = delayMs;
  }
  state.helloOpenerTimer = setTimeout(() => {
    state.helloOpenerTimer = null;
    void (async () => {
      const live = runtime.get(sessionId);
      if (!live || live !== state || !live.waitingForHello || live.openingStarted || live.amd.voicemailLeft) return;
      if (live.amd.machineReported && !live.amd.humanLocked) return;
      const greeting = live.helloPartial?.trim() || '(speech)';
      if (classifyMachineTranscript(greeting) !== 'human') return;
      await beginConversation(sessionId, greeting, { earlySpeech: true });
    })().catch((error) => console.error('[campaign] fast opener failed:', error));
  }, waitMs);
}

function isEarlyOpenerGreetingEcho(state: LiveRuntime, text: string): boolean {
  if (!state.openerTriggeredByEarlySpeech || !state.openerStartedAtMs) return false;
  if (Date.now() - state.openerStartedAtMs > EARLY_OPENER_ECHO_WINDOW_MS) return false;
  if (detectDncPhrase(text) || isMachineGreeting(text)) return false;
  const cleaned = text.trim().toLowerCase().replace(/[^a-z0-9\s]/g, '');
  if (!cleaned) return true;
  if (looksLikeHello(text) && cleaned.split(/\s+/).length <= 5) return true;
  const prev = (state.helloPartial ?? '').trim().toLowerCase().replace(/[^a-z0-9\s]/g, '');
  if (prev && (cleaned.startsWith(prev) || prev.startsWith(cleaned)) && cleaned.split(/\s+/).length <= 6) return true;
  return false;
}

async function promptHelloIfSilent(sessionId: string): Promise<void> {
  if (isAgentMuted(sessionId)) return;
  const state = runtime.get(sessionId);
  if (!state?.waitingForHello || state.openingStarted || state.amd.voicemailLeft || state.helloPromptSpoken) return;
  if (state.inboundVoiceAtMs || state.pendingFinal || state.speaking) return;
  if (state.amd.machineReported && !state.amd.humanLocked) return;
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended' || session.voicemailLeft || runtime.get(sessionId) !== state) return;
  const campaign = await getCampaign(session.campaignId);
  if (!campaign) return;
  state.helloPromptSpoken = true;
  if (await speakOnCall(session, 'Hello?', campaignConfig(campaign))) await appendTranscript(sessionId, 'Agent', 'Hello?');
}

async function hangupWithoutGreeting(sessionId: string): Promise<void> {
  if (isAgentMuted(sessionId)) return;
  const live = runtime.get(sessionId);
  if (live?.waitingForHello && !live.openingStarted && live.inboundVoiceAtMs
    && Date.now() - live.inboundVoiceAtMs < HELLO_VOICE_GRACE_MS
    && (live.helloExtensions ?? 0) < HELLO_MAX_EXTENSIONS) {
    // Someone is speaking or just spoke: give the transcript time to arrive.
    live.helloExtensions = (live.helloExtensions ?? 0) + 1;
    live.helloTimer = setTimeout(() => { void hangupWithoutGreeting(sessionId).catch(() => undefined); }, HELLO_VOICE_GRACE_MS);
    return;
  }
  const state = runtime.get(sessionId);
  if (!state?.waitingForHello || state.openingStarted || state.amd.voicemailLeft) return;
  state.waitingForHello = false;
  state.turnVersion = (state.turnVersion ?? 0) + 1;
  if (state.turnTimer) clearTimeout(state.turnTimer);
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended' || session.voicemailLeft) return;
  if (isAgentMuted(sessionId)) { state.waitingForHello = true; agentMuteState(sessionId)!.deferredOpener = true; return; }
  await updateSession(sessionId, { stage: 'ended', outcome: 'no_decision' });
  if (isAgentMuted(sessionId)) {
    await updateSession(sessionId, { stage: session.stage, outcome: session.outcome });
    state.waitingForHello = true; agentMuteState(sessionId)!.deferredOpener = true; return;
  }
  if (session.customerCallControlId) await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {});
}

async function beginConversation(sessionId: string, hello: string, options?: { earlySpeech?: boolean }): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended' || session.firstWordAt) return;
  const campaign = await getCampaign(session.campaignId);
  const lead = inboundLead(session, session.leadId ? await getLead(session.leadId) : null);
  if (!campaign) return;
  const config = campaignConfig(campaign);
  const state = runtime.get(sessionId);
  if (!state || state.openingStarted || state.amd.voicemailLeft || (state.amd.machineReported && !state.amd.humanLocked)) return;
  if (isAgentMuted(sessionId)) {
    agentMuteState(sessionId)!.deferredOpener = true;
    if (hello !== '(answered)' && hello !== '(speech)') await recordMutedTranscript(session, hello);
    return;
  }
  const openerEpoch = agentMuteEpoch(sessionId);
  state.openingStarted = true;
  state.openerTriggeredByEarlySpeech = Boolean(options?.earlySpeech);
  state.openerStartedAtMs = Date.now();
  clearHelloTimers(state);
  state.waitingForHello = false;
  // helloAt records the end of the prospect's greeting speech (or call answer time on silent pickup),
  // so helloToFirstWordMs = firstWordAt - helloAt reflects true end-of-speech-to-first-word latency.
  const helloAnchorMs = state.inboundVoiceAtMs ?? state.answeredAtMs ?? Date.now();
  const helloAt = session.helloAt ?? new Date(helloAnchorMs);
  if (hello !== '(answered)' && hello !== '(speech)' && hello !== '(inbound)') {
    await updateSession(sessionId, { helloAt, transcript: `${session.transcript}\nThem: ${hello}`.trim() });
  } else {
    await updateSession(sessionId, { helloAt });
  }
  // Do not lock AMD as human on the initial greeting: a voicemail greeting also starts with speech.
  // Human lock happens when Telnyx AMD reports human or when the caller replies after the opener.
  if (muteInterrupted(sessionId, openerEpoch)) {
    state.openingStarted = false;
    const mute = agentMuteState(sessionId);
    if (mute) mute.deferredOpener = true;
    if (!isAgentMuted(sessionId)) resumeDeferredOpener(sessionId);
    return;
  }
  const machineKind = classifyMachineTranscript(hello);
  if (machineKind === 'ai_receptionist') {
    await handleAiReceptionist(session, state, config, lead);
    return;
  }
  if (machineKind === 'voicemail') {
    await enterVoicemailWait(session, state);
    return;
  }
  if (machineKind === 'ivr_dtmf' || machineKind === 'ivr_no_dtmf') {
    await handleIvrTranscript(session, state, machineKind);
    return;
  }
  if (isHoldRequest(hello)) {
    state.onHoldUntilMs = Date.now() + holdTimeoutMs();
    if (await speakOnCall(session, 'Sure, no problem.', config)) await appendTranscript(sessionId, 'Agent', 'Sure, no problem.');
    armPostSpeechWatchdogs(sessionId, state, config, false);
    return;
  }
  if (hello === '(answered)' && !options?.earlySpeech) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(config.agent.pauseMs, config.cadence.replyDelayMs || 400)));
  }
  const fresh = await getSession(sessionId);
  if (!fresh || fresh.status === 'ended' || fresh.voicemailLeft || runtime.get(sessionId) !== state) return;
  if (state.amd.machineReported && !state.amd.humanLocked) return;
  const parsed = leadAsParsed(lead);
  const built = buildCallScript(parsed, config, new Date(), hello);
  const isInbound = Boolean(session.conferenceName?.startsWith('occ-in-'));
  const opening = isInbound
    ? inboundGreeting({ matched: Boolean(session.leadId), businessName: lead.businessName, websiteProblem: lead.websiteProblem })
    : built.opening.replace(/\bthanks\s+for\s+calling\s+(?:us\s+)?back[.!,]*\s*/gi, '').trim();
  const spoke = !muteInterrupted(sessionId, openerEpoch) && await speakOnCall(fresh, opening, config);
  const openerTiming = state.lastSpeakTiming;
  console.info('[campaign] Daniel opener ' + JSON.stringify({
    sessionId,
    confirmed: spoke,
    path: openerTiming?.path ?? null,
    ttsFirstByteMs: openerTiming?.ttsFirstByteMs ?? null,
    playbackStartMs: openerTiming?.playbackStartMs ?? null,
    retried: openerTiming?.retried ?? false,
    answeredToConfirmMs: state.answeredAtMs ? Date.now() - state.answeredAtMs : null,
  }));
  void appendEvent(session.campaignId, 'opener', spoke ? 'Daniel opener played.' : 'Daniel opener failed to confirm playback.', {
    callId: sessionId,
    leadId: session.leadId,
    detail: {
      confirmed: spoke,
      path: openerTiming?.path ?? null,
      ttsFirstByteMs: openerTiming?.ttsFirstByteMs ?? null,
      playbackStartMs: openerTiming?.playbackStartMs ?? null,
      retried: openerTiming?.retried ?? false,
      answeredToConfirmMs: state.answeredAtMs ? Date.now() - state.answeredAtMs : null,
    },
  }).catch(() => undefined);
  if (spoke) {
    await appendTranscript(sessionId, 'Agent', opening);
  } else if (muteInterrupted(sessionId, openerEpoch) && runtime.get(sessionId) === state) {
    // Suppress the discarded opener and deliver the introduction after unmuting.
    state.openingStarted = false;
    const mute = agentMuteState(sessionId);
    if (mute) mute.deferredOpener = true;
    if (!isAgentMuted(sessionId)) resumeDeferredOpener(sessionId);
  } else if (runtime.get(sessionId) === state && !state.amd.voicemailLeft) {
    // Opener failed to confirm playback: allow the next caller utterance to re-trigger it.
    state.openingStarted = false;
    state.waitingForHello = true;
  }
  if (state.openingStarted && !isAgentMuted(sessionId)) armPostSpeechWatchdogs(sessionId, state, config, true);
}

async function endCallForLimit(sessionId: string, outcome: string, reply: string): Promise<void> {
  // The hard maximum call duration still limits cost; only its spoken goodbye is suppressed.
  if (isAgentMuted(sessionId) && outcome !== 'max_duration') return;
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended') return;
  const transferPhase = runtime.get(sessionId)?.transferPhase;
  if (outcome === 'max_duration' && (transferPhase === 'ringing' || transferPhase === 'connected')) return;
  const campaign = await getCampaign(session.campaignId);
  if (!campaign) return;
  const config = campaignConfig(campaign);
  if (await speakOnCall(session, reply, config)) await appendTranscript(sessionId, 'Agent', reply);
  await updateSession(sessionId, { stage: 'ended', outcome });
  if (session.customerCallControlId) {
    setTimeout(() => {
      const end = outcome === 'max_duration' ? telnyxRequest : telnyx;
      void end('POST', `/calls/${encodeURIComponent(session.customerCallControlId!)}/actions/hangup`, {}).catch(() => undefined);
    }, 2500);
  }
}

async function handleVoicemail(sessionId: string): Promise<void> {
  const muted = agentMuteState(sessionId);
  if (muted?.muted) {
    const live = runtime.get(sessionId);
    if (live && !live.amd.humanLocked && shouldLeaveVoicemail(live.amd)) muted.deferredVoicemail = true;
    return;
  }
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended' || session.voicemailLeft) return;
  const state = runtime.get(sessionId);
  if (!state || state.amd.humanLocked || !shouldLeaveVoicemail(state.amd)) return;
  // Lock in-memory first to prevent concurrent double-voicemail, but persist voicemailLeft=true ONLY after playback completes.
  state.amd = { ...state.amd, voicemailLeft: true };
  state.waitingForHello = false;
  state.waitingForBeep = false;
  state.turnVersion = (state.turnVersion ?? 0) + 1;
  clearHelloTimers(state);
  clearWatchdogTimers(state);
  if (state.turnTimer) clearTimeout(state.turnTimer);
  await stopSpeaking(session);
  const campaign = await getCampaign(session.campaignId);
  const lead = inboundLead(session, session.leadId ? await getLead(session.leadId) : null);
  if (!campaign) return;
  const config = campaignConfig(campaign);
  const parsed = leadAsParsed(lead);
  const built = buildCallScript(parsed, config, new Date());
  let message = enforceDanielContactDetails(
    renderCampaignTemplate(config.agent.voicemailTemplate, leadTemplateVars(parsed, config.agent, built.opening, config.offer)),
  );
  // Guarantee both the full callback number and email are always spoken in the voicemail.
  const hasPhone = /8\s*3\s*2[\s,.-]*3\s*0\s*7[\s,.-]*1\s*2\s*3\s*4/.test(message);
  const hasEmail = /daniel\s+at\s+don\s+matthews\s+dot\s+live|daniel@donmatthews\.live/i.test(message);
  if (!hasPhone && !hasEmail) {
    message = `${message} Give me a call back at ${DANIEL_CALLBACK_PHONE_SPOKEN}, or email ${DANIEL_CALLBACK_EMAIL_SPOKEN}.`;
  } else if (!hasPhone) {
    message = `${message} Call me back at ${DANIEL_CALLBACK_PHONE_SPOKEN}.`;
  } else if (!hasEmail) {
    message = `${message} Or email me at ${DANIEL_CALLBACK_EMAIL_SPOKEN}.`;
  }
  armMachineDurationCap(sessionId, state);
  await updateSession(sessionId, { status: 'voicemail', stage: 'voicemail', amdDecision: 'machine' });
  state.voicemailPlaybackStarted = true;
  state.voicemailPlaybackAudioStartedAtMs = undefined;
  state.voicemailPlaybackComplete = false;
  let voicemailSpoke = false;
  try {
    // Atomic full-script WAV playback ensures the entire voicemail plays in one go (never stops after "Hey.").
    voicemailSpoke = await speakOnCall(session, message, config, { atomic: true });
  } catch (error) {
    state.amd = { ...state.amd, voicemailLeft: false };
    state.voicemailPlaybackStarted = false;
    await updateSession(sessionId, { outcome: 'voicemail_no_message', voicemailLeft: false });
    console.warn('[campaign] voicemail playback failed:', error instanceof Error ? error.message : String(error));
    return;
  }
  state.voicemailExpectedDurationMs = state.lastPlaybackDurationMs ?? Math.max(4_000, message.split(/\s+/).length * 360);
  const after = await getSession(sessionId);
  if (!after || after.status === 'ended') {
    state.amd = { ...state.amd, voicemailLeft: false };
    return;
  }
  if (!voicemailSpoke && agentMuteState(sessionId)) {
    // No voicemail was spoken: keep the count accurate and leave it after unmuting.
    state.amd = { ...state.amd, voicemailLeft: false };
    state.voicemailPlaybackStarted = false;
    const mute = agentMuteState(sessionId)!;
    mute.deferredVoicemail = true;
    mute.deferredOpener = false;
    await updateSession(sessionId, { status: 'connected', stage: 'voicemail', outcome: 'voicemail_no_message', voicemailLeft: false });
    if (!mute.muted) void handleVoicemail(sessionId).catch((error) => console.error('[campaign] voicemail after unmute failed:', error));
    return;
  }
  await updateSession(sessionId, {
    status: 'voicemail',
    stage: 'voicemail',
    outcome: 'voicemail_no_message',
    voicemailLeft: false,
    amdDecision: 'machine',
  });
  await appendTranscript(sessionId, 'Agent', message);
  const markVoicemailDelivered = async () => {
    const live = runtime.get(sessionId);
    const audioStartedAt = live?.voicemailPlaybackAudioStartedAtMs;
    const expectedMs = live?.voicemailExpectedDurationMs ?? 6_000;
    const minPlayMs = Math.min(2_500, Math.round(expectedMs * 0.4));
    const playedMs = audioStartedAt ? Date.now() - audioStartedAt : 0;
    // Only record voicemail_left when Telnyx actually confirmed playback started AND enough audio played.
    if (!audioStartedAt || playedMs < minPlayMs) {
      await updateSession(sessionId, { outcome: 'voicemail_no_message', voicemailLeft: false }).catch(() => undefined);
      return;
    }
    if (live) live.voicemailPlaybackComplete = true;
    await updateSession(sessionId, { outcome: 'voicemail', voicemailLeft: true }).catch(() => undefined);
    if (!session.testCall && lead.id) await patchLead(lead.id, { callStatus: 'voicemail', outcome: 'voicemail' }).catch(() => undefined);
    await appendEvent(session.campaignId, 'voicemail', `Left a short voicemail for ${lead.businessName}.`, { callId: session.id, leadId: lead.id || null }).catch(() => undefined);
  };
  if (session.customerCallControlId) {
    const ccid = session.customerCallControlId;
    let hungUp = false;
    const hangupAfterTail = () => {
      if (hungUp) return;
      hungUp = true;
      setTimeout(() => {
        const hangup = () => { void telnyx('POST', `/calls/${encodeURIComponent(ccid)}/actions/hangup`, {}).catch(() => undefined); };
        if (isAgentMuted(sessionId)) agentMuteState(sessionId)!.deferredHangups.push(hangup);
        else hangup();
      }, 1_000);
    };
    // Hang up ~1 s after Telnyx playback.ended / speak.ended fires, with exact WAV-duration fallback so
    // a missed webhook never leaves 45 s of dead air and never cuts off the message.
    state.onPlaybackEnded = () => {
      void markVoicemailDelivered().finally(() => hangupAfterTail());
    };
    if (!state.speaking) {
      void markVoicemailDelivered().finally(() => hangupAfterTail());
    } else {
      const fallbackMs = voicemailHangupFallbackMs(state.lastPlaybackDurationMs, message);
      setTimeout(() => {
        const live = runtime.get(sessionId);
        if (live && !hungUp) void markVoicemailDelivered().finally(() => hangupAfterTail());
      }, fallbackMs);
    }
  }
}

/** Estimate the portion of an Agent line that actually played before interruption. */
export function truncateToPlayedText(text: string, sentMs: number, playedRatio: number): string {
  const clean = text.trim();
  if (!clean || sentMs < 150 || playedRatio <= 0.02) return '';
  if (playedRatio >= 0.95) return clean;
  const words = clean.split(/\s+/).filter(Boolean);
  const count = Math.max(1, Math.min(words.length, Math.round(words.length * playedRatio)));
  if (count >= words.length) return clean;
  return words.slice(0, count).join(' ').replace(/[,;:-]+$/, '') + '…';
}

async function replaceLastAgentTranscriptLine(sessionId: string, original: string, actual: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) return;
  const lines = session.transcript.split('\n');
  const target = `Agent: ${original.trim()}`;
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]?.trim() === target) { idx = i; break; }
  }
  if (idx === -1) return;
  if (!actual) lines.splice(idx, 1);
  else lines[idx] = `Agent: ${actual}`;
  await updateSession(sessionId, { transcript: lines.join('\n').trim() });
}

async function appendTranscript(sessionId: string, who: string, text: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) return;
  const transcript = `${session.transcript}\n${who}: ${text}`.trim();
  recordQaTranscriptTurn(sessionId, who);
  const stage = detectStage(text, session.stage as never);
  const sentiment = detectSentiment(text);
  await updateSession(sessionId, { transcript, stage, sentiment });
}

async function onTranscript(session: SessionRow, text: string, isFinal: boolean, speechAtMs: number, source: 'telnyx' | 'stream' = 'telnyx', confidence?: number): Promise<void> {
  text = text.trim();
  if (!text || session.status === 'ended' || session.stage === 'ended' || session.voicemailLeft || session.status === 'voicemail') return;
  const state = runtime.get(session.id);
  if (!state?.answeredAtMs || state.amd.voicemailLeft) return;
  if (state.transferPhase && state.transferPhase !== 'done') {
    if (isFinal && !(source === 'telnyx' && state.streamDriven && streamSttActive(session.customerCallControlId))) {
      await appendTranscript(session.id, 'Them', text);
      if (detectDncPhrase(text)) await stopTransferForOptOut(session.id);
    }
    return;
  }
  const campaign = await getCampaign(session.campaignId);
  if (!campaign || runtime.get(session.id) !== state) return;
  const config = campaignConfig(campaign);
  if (source === 'telnyx' && state.streamDriven && streamSttActive(session.customerCallControlId)) return;
  if (isAgentMuted(session.id)) {
    if (isFinal) await recordMutedTranscript(session, text);
    return;
  }
  // If the opener already fired on early speech/energy, ignore the trailing transcript echo
  // of that same greeting (e.g. "Hello?") so it does not barge in or start a second turn.
  if (isRingbackOrToneJunk(text)) {
    if (state.waitingForHello && !state.openingStarted) {
      state.ringbackJunkSeen = true;
      if (state.helloFallbackTimer) {
        clearTimeout(state.helloFallbackTimer);
        state.helloFallbackTimer = null;
      }
    }
    return;
  }
  clearSilenceTimers(state);
  state.silencePrompted = false;
  state.lastCallerAudioAtMs = Date.now();
  // S2: If AMD guessed machine but the transcript shows a live human greeting (e.g. Steel Grill dc97deeb),
  // switch back to human mode immediately.
  if ((state.waitingForBeep || (state.amd.machineReported && !state.amd.humanLocked)) && isLiveHumanGreeting(text)) {
    if (state.voicemailSilenceTimer) { clearTimeout(state.voicemailSilenceTimer); state.voicemailSilenceTimer = null; }
    if (state.machineCapTimer) { clearTimeout(state.machineCapTimer); state.machineCapTimer = null; }
    state.waitingForBeep = false;
    state.amd = lockHuman(state.amd);
    state.humanConversationConfirmed = true;
    await updateSession(session.id, { amdDecision: 'human' });
    if (!state.openingStarted) {
      await beginConversation(session.id, text);
      return;
    }
  }
  // S6: Mailbox full / not set up / not activated / couldn't hear you — hang up & mark voicemail_no_message.
  if (isMailboxUnavailable(text)) {
    if (isFinal) await appendTranscript(session.id, 'Them', text);
    clearHelloTimers(state);
    clearWatchdogTimers(state);
    if (state.turnTimer) clearTimeout(state.turnTimer);
    state.amd = { ...state.amd, machineReported: true, voicemailLeft: false };
    state.waitingForBeep = false;
    await updateSession(session.id, { outcome: 'voicemail_no_message', voicemailLeft: false, amdDecision: 'machine' });
    await appendEvent(session.campaignId, 'voicemail', 'Mailbox full, not activated, or not accepting messages; no voicemail left.', { callId: session.id, leadId: session.leadId });
    if (session.customerCallControlId) {
      await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
    }
    return;
  }
  // S5: Voicemail review menu ("press 1 to review...") or automated hold loop -> hang up cleanly.
  if (isVoicemailReviewOrHoldMenu(text)) {
    if (isFinal) await appendTranscript(session.id, 'Them', text);
    clearHelloTimers(state);
    clearWatchdogTimers(state);
    if (state.turnTimer) clearTimeout(state.turnTimer);
    state.waitingForBeep = false;
    const outcome = session.voicemailLeft ? 'voicemail' : 'ivr';
    await appendEvent(session.campaignId, 'ivr', 'Voicemail review menu or automated hold detected; hanging up cleanly.', { callId: session.id, leadId: session.leadId });
    await updateSession(session.id, { stage: 'ended', outcome });
    if (session.customerCallControlId) {
      await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
    }
    return;
  }
  if (state.waitingForBeep) {
    if (isFinal) await appendTranscript(session.id, 'Them', text);
    // (c) Detect phone menus ("for sales press one") even while waiting for a voicemail beep!
    const waitKind = classifyMachineTranscript(text);
    if (waitKind === 'ivr_dtmf' || waitKind === 'ivr_no_dtmf') {
      state.waitingForBeep = false;
      if (state.voicemailSilenceTimer) { clearTimeout(state.voicemailSilenceTimer); state.voicemailSilenceTimer = null; }
      await handleIvrTranscript(session, state, waitKind);
      return;
    }
    // #6: After-hours recording with no mailbox ("please call back when we reopen") -> hang up cleanly.
    if (isAfterHoursNoMailboxGreeting(text)) {
      state.waitingForBeep = false;
      clearWatchdogTimers(state);
      await updateSession(session.id, { stage: 'ended', outcome: 'voicemail_no_message', voicemailLeft: false, amdDecision: 'machine' });
      await appendEvent(session.campaignId, 'voicemail', 'After-hours greeting with no mailbox; hanging up cleanly.', { callId: session.id, leadId: session.leadId });
      if (session.customerCallControlId) {
        await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
      }
      return;
    }
    resetVoicemailSilenceTimer(session.id, state);
    return;
  }
  if (classifyMachineTranscript(text) === 'ai_receptionist') {
    if (isFinal) await appendTranscript(session.id, 'Them', text);
    const matchedLead = session.leadId ? await getLead(session.leadId) : (session.toNumber ? await findLeadByPhone(session.toNumber) : null);
    await handleAiReceptionist(session, state, config, inboundLead(session, matchedLead));
    return;
  }
  // #6 & (e): Allow transcript-based machine/menu detection to override false Telnyx AMD "human"
  // until a genuine human conversation turn has been confirmed.
  const transcriptKind = !state.humanConversationConfirmed ? classifyMachineTranscript(text) : 'human';
  if (transcriptKind === 'voicemail') {
    if (isFinal) await appendTranscript(session.id, 'Them', text);
    if (isAfterHoursNoMailboxGreeting(text)) {
      clearHelloTimers(state);
      clearWatchdogTimers(state);
      await updateSession(session.id, { stage: 'ended', outcome: 'voicemail_no_message', voicemailLeft: false, amdDecision: 'machine' });
      await appendEvent(session.campaignId, 'voicemail', 'After-hours greeting with no mailbox; hanging up cleanly.', { callId: session.id, leadId: session.leadId });
      if (session.customerCallControlId) {
        await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
      }
      return;
    }
    await enterVoicemailWait(session, state);
    return;
  }
  if (transcriptKind === 'ivr_dtmf' || transcriptKind === 'ivr_no_dtmf') {
    if (isFinal) await appendTranscript(session.id, 'Them', text);
    await handleIvrTranscript(session, state, transcriptKind);
    return;
  }
  if (!state.waitingForHello && state.openingStarted && state.openerTriggeredByEarlySpeech) {
    if (isEarlyOpenerGreetingEcho(state, text)) {
      if (isFinal) await appendTranscript(session.id, 'Them', text);
      return;
    }
  }
  if (config.agent.interruptionHandling !== 'barge_in' && !detectDncPhrase(text)
    && (state.speaking || (state.playbackEndedAtMs !== undefined && speechAtMs <= state.playbackEndedAtMs))) {
    // S3: Never silently drop a final caller transcript even if playback timing overlapped.
    if (isFinal) await appendTranscript(session.id, 'Them', text);
    return;
  }
  // #5: Garbled or low-confidence final transcript -> ask them to repeat, NEVER hang up on it.
  const lowConfidence = typeof confidence === 'number' && confidence > 0 && confidence < 0.45;
  if (isFinal && !state.waitingForHello && (isUnintelligibleTranscript(text) || lowConfidence)) {
    await appendTranscript(session.id, 'Them', text);
    state.unintelligibleTurns = (state.unintelligibleTurns ?? 0) + 1;
    if (state.unintelligibleTurns >= 3) {
      await endCallForLimit(session.id, 'loop_ended', "Sounds like we have a rough connection, I'll let you go and try again later. Have a good day.");
      return;
    }
    const repeatLine = state.unintelligibleTurns === 1
      ? 'Sorry, you broke up on me — what was that?'
      : "Sorry, the line's a little rough — could you say that one more time?";
    if (await speakOnCall(session, repeatLine, config)) await appendTranscript(session.id, 'Agent', repeatLine);
    armPostSpeechWatchdogs(session.id, state, config, false);
    return;
  }
  // Ignore a duplicate final transcript of an utterance we already answered (within 8s).
  if (isFinal && !state.waitingForHello && !detectDncPhrase(text)) {
    const dKey = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const prevKey = String((state as LiveRuntime & { lastHandledKey?: string }).lastHandledKey ?? '');
    const prevAt = Number((state as LiveRuntime & { lastHandledAt?: number }).lastHandledAt ?? 0);
    if (dKey && dKey === prevKey && Date.now() - prevAt < 8000) return;
  }
  if (state.turnTimer) clearTimeout(state.turnTimer);
  const version = (state.turnVersion ?? 0) + 1;
  state.turnVersion = version;
  if (isFinal) {
    state.pendingFinal = [state.pendingFinal, text].filter(Boolean).join(' ');
    state.lastFinalReceivedAtMs = Date.now();
    state.lastSttSource = source;
  }
  if (state.waitingForHello && !isFinal) {
    if (isMachineGreeting(text)) {
      clearHelloTimers(state);
      return;
    }
    state.helloPartial = text;
    noteHelloSpeechActivity(session.id, state, HELLO_POST_SPEECH_MS);
    return;
  }
  if (state.speaking && config.agent.interruptionHandling === 'barge_in' && shouldBargeInDaniel(text, isFinal, confidence)) await stopSpeaking(session);
  if (state.turnVersion !== version) return;
  // Partial speech invalidates the earlier final's timer; never answer a stale fragment.
  // Only a final transcript can initiate a new turn once the conversation has begun.
  state.cachedConfig = config;
  if (!isFinal) {
    // Speculative start: if a streaming partial already reads as a complete sentence,
    // begin the LLM reply now using cached config/lead so it is ready when final arrives.
    if (source === 'stream' && danielAgent(config) && !state.waitingForHello && state.openingStarted
      && classifyTurnCompleteness(text) === 'complete'
      && !(state.brainPrefetch && normalizePrefetchKey(state.brainPrefetch.text) === normalizePrefetchKey(text))) {
      state.brainPrefetch = {
        version,
        text,
        promise: prefetchBrainReply(session.id, text, { session, config, lead: state.cachedLead })
          .catch(() => ({ reply: null, provider: 'none', latencyMs: 0, reason: 'error' })),
      };
    }
    return;
  }
  if (state.waitingForHello && (isMachineGreeting(text) || (state.amd.machineReported && !state.amd.humanLocked))) {
    clearHelloTimers(state);
    state.pendingFinal = undefined;
    return;
  }
  if (state.waitingForHello) {
    if (state.helloOpenerTimer) { clearTimeout(state.helloOpenerTimer); state.helloOpenerTimer = null; }
    if (state.helloFallbackTimer) { clearTimeout(state.helloFallbackTimer); state.helloFallbackTimer = null; }
  }
  const endpointMs = Math.max(config.agent.silenceEndpointMs, config.cadence.endpointSilenceMs || 800, 700);
  // Daniel receives a final transcript. Use one settling window instead of stacking two waits.
  const daniel = config.agent.agentId === 'RT01' && config.agent.spokenName === 'Daniel';
  // Daniel: semantic end-of-turn. cadence.minSilenceMs, cadence.endpointSilenceMs and
  // cadence.replyDelayMs are deliberately not used here, so they cannot add seconds.
  // For the initial greeting: Deepgram stream final already waited ~300 ms endpointing -> 200 ms (~500 ms total);
  // Telnyx final is already late -> start immediately (0 ms).
  const delay = state.waitingForHello
    ? (source === 'stream' ? HELLO_STREAM_FINAL_DELAY_MS : 0)
    : daniel
      ? danielTurnDelayMs(state.pendingFinal || text, config.agent.silenceEndpointMs, source === 'stream')
      : endpointMs + (config.cadence.replyDelayMs || 400);
  // Start the LLM reply while the end-of-turn settle window runs, so it adds no delay.
  if (daniel && !state.waitingForHello && state.openingStarted && classifyTurnCompleteness(state.pendingFinal || text) !== 'hold') {
    const utterance = state.pendingFinal || text;
    if (!(state.brainPrefetch && normalizePrefetchKey(state.brainPrefetch.text) === normalizePrefetchKey(utterance))) {
      state.brainPrefetch = {
        version,
        text: utterance,
        promise: prefetchBrainReply(session.id, utterance, { session, config, lead: state.cachedLead })
          .catch(() => ({ reply: null, provider: 'none', latencyMs: 0, reason: 'error' })),
      };
    }
  }
  const turnMuteEpoch = agentMuteEpoch(session.id);
  state.turnTimer = setTimeout(() => {
    void (async () => {
      if (runtime.get(session.id) !== state || state.turnVersion !== version || state.amd.voicemailLeft) return;
      const utterance = state.pendingFinal?.trim() || '';
      state.pendingFinal = undefined;
      if (!utterance) return;
      const fresh = await getSession(session.id);
      if (!fresh || fresh.status === 'ended' || fresh.stage === 'ended' || fresh.voicemailLeft || state.turnVersion !== version) return;
      if (muteInterrupted(session.id, turnMuteEpoch)) {
        await recordMutedTranscript(fresh, utterance);
        return;
      }
      if (state.waitingForHello) {
        // beginConversation owns the one-shot opener and records the real greeting.
        await beginConversation(session.id, utterance);
      } else if (state.openingStarted) {
        await processTranscriptTurn(fresh, utterance, config, version);
      }
    })().catch((error) => console.error('[campaign] turn failed:', error));
  }, delay);
}

function normalizePrefetchKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function danielAgent(config: OutboundCampaignConfig): boolean {
  return config.agent.agentId === 'RT01' && config.agent.spokenName === 'Daniel';
}

function isDaniel(config: OutboundCampaignConfig): boolean {
  return config.agent.agentId === 'RT01' && config.agent.spokenName === 'Daniel';
}

function professionalContext(fresh: SessionRow, lead: LeadRow, text: string, config: OutboundCampaignConfig) {
  return {
    transcript: fresh.transcript,
    lastUtterance: text,
    websiteProblem: lead.websiteProblem,
    spokenName: config.agent.spokenName || 'Daniel',
    sellerName: config.agent.sellerName || 'Don Matthews Design',
    coaching: liveCoachNotes(fresh.id),
    offerSpeech: activeOfferSpeech(config, new Date()),
    isInbound: Boolean(fresh.conferenceName?.startsWith('occ-in-')),
    leadTimeZone: timezoneForLead(lead.state, lead.phoneE164) || 'America/Chicago',
  };
}

function scriptedTurnFor(fresh: SessionRow, lead: LeadRow, text: string, config: OutboundCampaignConfig) {
  const answeredAtMs = runtime.get(fresh.id)?.answeredAtMs ?? (fresh.answeredAt ? fresh.answeredAt.getTime() : Date.now());
  const turn = nextConversationTurn({
    transcript: fresh.transcript,
    lastUtterance: text,
    stage: fresh.stage as never,
    lead: leadAsParsed(lead),
    config,
    opening: buildCallScript(leadAsParsed(lead), config, new Date()).opening,
    at: new Date(),
    elapsedMs: Date.now() - answeredAtMs,
    introEmailSent: Boolean(lead.introEmailSentAt),
    isInbound: Boolean(fresh.conferenceName?.startsWith('occ-in-')),
  });
  return isDaniel(config) ? professionalScriptedTurn(turn, professionalContext(fresh, lead, text, config)) : turn;
}

/** Scripted turns that must stay exactly as scripted: compliance, endings, voicemail, AI disclosure. */
function scriptedTurnIsLocked(turn: { hangup: boolean; stage: string }, utterance: string, config: OutboundCampaignConfig): boolean {
  if (turn.hangup) return true;
  if (['dnc', 'ended', 'voicemail', 'not_interested'].includes(turn.stage)) return true;
  if (/\b(are you|is this|am i talking to)\b.*\b(ai|a\.?i\.?|robot|bot|real person|human|computer|recording)\b|\b(ai|robot|bot)\b\s*\?/i.test(utterance)) return true;
  void config;
  return false;
}

async function brainReplyFor(fresh: SessionRow, lead: LeadRow, text: string, config: OutboundCampaignConfig, scriptedReply: string): Promise<BrainResult> {
  if (isAgentMuted(fresh.id)) return { reply: null, provider: 'none', latencyMs: 0, reason: 'agent_muted' };
  const parsed = leadAsParsed(lead);
  const tz = timezoneForLead(parsed.state, parsed.phoneE164) || 'America/Chicago';
  const [s1, s2] = proposeAppointmentSlots(new Date(), tz);
  return generateBrainReply({
    transcript: fresh.transcript,
    lastUtterance: text,
    lead: parsed,
    scriptedReply,
    sellerName: config.agent.sellerName,
    spokenName: config.agent.spokenName,
    offerText: config.offer?.text,
    isInbound: Boolean(fresh.conferenceName?.startsWith('occ-in-')),
    proposedSlots: [s1.label, s2.label],
    campaignId: fresh.campaignId,
    sessionId: fresh.id,
  });
}

async function prefetchBrainReply(
  sessionId: string,
  utterance: string,
  cached?: { session?: SessionRow; config?: OutboundCampaignConfig; lead?: LeadRow },
): Promise<BrainResult> {
  if (isAgentMuted(sessionId)) return { reply: null, provider: 'none', latencyMs: 0, reason: 'agent_muted' };
  const session = cached?.session ?? await getSession(sessionId);
  if (!session) return { reply: null, provider: 'none', latencyMs: 0, reason: 'no_session' };
  let config = cached?.config;
  if (!config) {
    const campaign = await getCampaign(session.campaignId);
    if (!campaign) return { reply: null, provider: 'none', latencyMs: 0, reason: 'no_campaign' };
    config = campaignConfig(campaign);
  }
  const lead = cached?.lead ?? inboundLead(session, session.leadId ? await getLead(session.leadId) : null);
  const live = runtime.get(sessionId);
  if (live) { live.cachedConfig = config; live.cachedLead = lead; }
  if (isAgentMuted(sessionId)) return { reply: null, provider: 'none', latencyMs: 0, reason: 'agent_muted' };
  const withUtterance = { ...session, transcript: `${session.transcript}\nThem: ${utterance}`.trim() };
  const scripted = scriptedTurnFor(withUtterance, lead, utterance, config);
  if (scriptedTurnIsLocked(scripted, utterance, config)) return { reply: null, provider: 'none', latencyMs: 0, reason: 'scripted_locked' };
  return brainReplyFor(withUtterance, lead, utterance, config, scripted.reply);
}

async function processTranscriptTurn(session: SessionRow, text: string, config: OutboundCampaignConfig, version: number): Promise<void> {
  const turnStartedAtMs = Date.now();
  const muteEpoch = agentMuteEpoch(session.id);
  const state = runtime.get(session.id);
  const lead = state?.cachedLead
    ?? inboundLead(session, session.leadId ? await getLead(session.leadId) : (session.toNumber ? await findLeadByPhone(session.toNumber) : null));
  if (state) { state.cachedLead = lead; state.cachedConfig = config; }
  if (!state || state.turnVersion !== version) return;
  if (muteInterrupted(session.id, muteEpoch)) { await recordMutedTranscript(session, text); return; }
  if (!state.amd.humanLocked && (state.amd.machineReported || isMachineGreeting(text))) {
    await enterVoicemailWait(session, state);
    return;
  }
  state.receivedHumanTranscript = true;
  if (state.ringbackTimer) { clearTimeout(state.ringbackTimer); state.ringbackTimer = null; }
  if (isHoldRequest(text)) {
    state.onHoldUntilMs = Date.now() + holdTimeoutMs();
  } else {
    state.onHoldUntilMs = undefined;
  }
  state.amd = lockHuman(state.amd);
  if (session.amdDecision !== 'human') {
    await updateSession(session.id, { amdDecision: 'human' });
  }
  await appendTranscript(session.id, 'Them', text);
  (state as LiveRuntime & { lastHandledKey?: string; lastHandledAt?: number }).lastHandledKey = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  (state as LiveRuntime & { lastHandledKey?: string; lastHandledAt?: number }).lastHandledAt = Date.now();
  const fresh = await getSession(session.id);
  if (!fresh || fresh.status === 'ended' || fresh.stage === 'ended' || state.turnVersion !== version) return;
  if (muteInterrupted(session.id, muteEpoch)) { await preserveMutedDnc(fresh, text); return; }

  // Loop & unintelligible-audio guard
  if (isUnintelligibleTranscript(text)) {
    state.unintelligibleTurns = (state.unintelligibleTurns ?? 0) + 1;
  } else {
    state.unintelligibleTurns = 0;
    state.humanConversationConfirmed = true;
  }
  if ((state.unintelligibleTurns ?? 0) >= 3 || hasRepeatedAgentQuestion(fresh.transcript, 3)) {
    await endCallForLimit(session.id, 'loop_ended', "Sounds like we have a rough connection, I'll let you go and try again later. Have a good day.");
    return;
  }

  const turn = scriptedTurnFor(fresh, lead, text, config);
  if (state.turnVersion !== version || runtime.get(session.id) !== state) return;
  let reply = turn.reply;
  let brainTransfer = false;
  if (isDaniel(config) && !scriptedTurnIsLocked(turn, text, config)) {
    const pre = state.brainPrefetch && (state.brainPrefetch.version === version || normalizePrefetchKey(state.brainPrefetch.text) === normalizePrefetchKey(text)) ? state.brainPrefetch.promise : null;
    state.brainPrefetch = undefined;
    const hold = classifyTurnCompleteness(text) === 'hold';
    let brain: BrainResult = hold
      ? { reply: 'Sure, no problem. Take your time.', provider: 'hold', latencyMs: 0 }
      : pre ? await pre : await brainReplyFor(fresh, lead, text, config, turn.reply);
    if (state.turnVersion !== version || runtime.get(session.id) !== state) return;
    brainTransfer = Boolean(brain.transfer);
    if (brain.reply && !repeatsEarlierLine(brain.reply, fresh.transcript)) reply = brain.reply;
    else if (repeatsEarlierLine(reply, fresh.transcript)) {
      // Scripted fallback repeated itself (the Dec 30 "Gotcha. What's their name?" loop).
      reply = /\bname\b/i.test(reply)
        ? "Thank you. When would be a good time to reach the person responsible for your website?"
        : "Would you like me to send you some information about our website services?";
    }
    const latestCoaching = liveCoachNotes(session.id);
    if (brain.reply && latestCoaching.length
        && JSON.stringify(brain.coaching ?? []) !== JSON.stringify(latestCoaching)) {
      // The reply was prepared before the latest correction; regenerate once with current coaching.
      brain = await brainReplyFor(fresh, lead, text, config, turn.reply);
      if (state.turnVersion !== version || runtime.get(session.id) !== state) return;
      brainTransfer = Boolean(brain.transfer);
      reply = brain.reply && !repeatsEarlierLine(brain.reply, fresh.transcript) ? brain.reply : turn.reply;
    }
    turnTelemetry.set(turn, brain);
    if (brain.reason) console.info(`[campaign] Daniel brain fallback (${brain.reason}) after ${brain.latencyMs} ms`);
  }
  if (muteInterrupted(session.id, muteEpoch)) { await preserveMutedDnc(fresh, text); return; }
  if (transferEnabled() && await maybeStartLiveTransfer(fresh, lead, text, config, turn, brainTransfer, version)) return;
  let danielCtx: ReturnType<typeof professionalContext> | null = null;
  if (isDaniel(config)) {
    // Read coaching again immediately before speaking, including when a prefetched reply is older.
    danielCtx = professionalContext(fresh, lead, text, config);
    if (scriptedTurnIsLocked(turn, text, config)) reply = professionalWording(reply, lead?.websiteProblem);
    else reply = enforceProfessionalReply(reply, danielCtx);
  }
  const brainDoneAtMs = Date.now();
  const spoke = await speakOnCall(fresh, reply, config);
  if (danielCtx) {
    const speakTiming = state.lastSpeakTiming;
    const confirmedAtMs = Date.now();
    const finalAt = state.lastFinalReceivedAtMs ?? turnStartedAtMs;
    const endOfSpeechAt = state.lastCallerAudioAtMs ?? finalAt;
    const timings = {
      sttSource: state.lastSttSource ?? 'telnyx',
      endOfSpeechToFinalMs: Math.max(0, finalAt - endOfSpeechAt),
      settleDelayMs: Math.max(0, turnStartedAtMs - finalAt),
      brainWaitMs: Math.max(0, brainDoneAtMs - turnStartedAtMs),
      brainLatencyMs: turnTelemetry.get(turn)?.latencyMs ?? null,
      ttsFirstByteMs: speakTiming?.ttsFirstByteMs ?? null,
      playbackStartMs: speakTiming?.playbackStartMs ?? null,
      totalFromFinalMs: Math.max(0, confirmedAtMs - finalAt),
      totalFromEndOfSpeechMs: Math.max(0, confirmedAtMs - endOfSpeechAt),
      playbackPath: speakTiming?.path ?? null,
      retried: speakTiming?.retried ?? false,
      confirmed: spoke,
    };
    console.info('[campaign] Daniel turn ' + JSON.stringify({
      sessionId: session.id,
      provider: turnTelemetry.get(turn)?.provider ?? 'scripted',
      brainLatencyMs: turnTelemetry.get(turn)?.latencyMs ?? null,
      fallbackReason: turnTelemetry.get(turn)?.reason ?? null,
      coachingCount: danielCtx.coaching.length,
      overridden: Boolean(turnTelemetry.get(turn)?.reply && turnTelemetry.get(turn)?.reply !== reply),
      timings,
    }));
    void appendEvent(session.campaignId, 'brain_turn', 'Daniel reply prepared.', {
      callId: session.id,
      leadId: lead?.id ?? null,
      detail: {
        provider: turnTelemetry.get(turn)?.provider ?? 'scripted',
        brainLatencyMs: turnTelemetry.get(turn)?.latencyMs ?? null,
        fallbackReason: turnTelemetry.get(turn)?.reason ?? null,
        coachingCount: danielCtx.coaching.length,
        coaching: danielCtx.coaching,
        reply,
        timings,
      },
    }).catch(() => undefined);
  }
  if (state.turnVersion !== version || runtime.get(session.id) !== state) return;
  if (!spoke) { await preserveMutedDnc(fresh, text); return; }
  await appendTranscript(session.id, 'Agent', reply);
  coachAfterTurn(state, fresh, reply, Boolean(turn.hangup || ['dnc', 'ended', 'voicemail', 'not_interested'].includes(turn.stage)));
  await updateSession(session.id, {
    stage: turn.stage,
    outcome: turn.outcome ?? fresh.outcome,
    ...(turn.callbackAt ? { callbackAt: turn.callbackAt } : {}),
  });
  if (turn.websiteContact?.name) {
    await saveWebsiteContact({
      session: fresh,
      lead,
      name: turn.websiteContact.name,
      role: turn.websiteContact.role,
      bestTime: turn.websiteContact.bestTime,
    });
  }
  if (turn.capturedEmail) await saveCapturedEmail(lead, fresh, turn.capturedEmail);
  if (turn.emailDeclined) await saveEmailDeclined(lead, fresh);

  // Appointment confirmation: store callbackAt, capturedEmail, outcome 'appointment_set', log 'appointment' event, and notify Matthew via SMS (no live transfer).
  const tz = timezoneForLead(lead.state, lead.phoneE164) || 'America/Chicago';
  const proposedSlots = proposeAppointmentSlots(new Date(), tz);
  const appt = extractAppointmentConfirmation({
    transcript: fresh.transcript,
    lastUtterance: text,
    proposedSlots,
    timeZone: tz,
    defaultPhone: session.toNumber,
    existingEmail: turn.capturedEmail || fresh.capturedEmail || lead.capturedEmail || lead.businessEmail,
  });
  if (appt.confirmed && appt.callbackAt) {
    const apptEmail = appt.email || turn.capturedEmail || fresh.capturedEmail || null;
    await updateSession(session.id, {
      callbackAt: appt.callbackAt,
      ...(apptEmail ? { capturedEmail: apptEmail } : {}),
      outcome: 'appointment_set',
      stage: 'booking',
    });
    if (!session.testCall && lead.id) {
      await patchLead(lead.id, {
        outcome: 'appointment_set',
        ...(apptEmail ? { capturedEmail: apptEmail } : {}),
      });
    }
    if (!state.appointmentNotified) {
      state.appointmentNotified = true;
      const contactName = fresh.websiteContactName || lead.websiteContactName || lead.decisionMakerName || 'Contact';
      const phone = appt.phone || session.toNumber;
      await appendEvent(session.campaignId, 'appointment', `Appointment set with ${lead.businessName} for ${appt.callbackAt}.`, {
        callId: session.id,
        leadId: lead.id || null,
        detail: { businessName: lead.businessName, contactName, callbackAt: appt.callbackAt, phone, email: apptEmail },
      });
      await notifyOwnerOfAppointment({
        businessName: lead.businessName,
        contactName,
        callbackAt: appt.callbackAt,
        phone,
        email: apptEmail,
      });
    }
  }

  const shouldHangup = turn.hangup || isClosingAgentReply(reply);
  if (!shouldHangup) {
    armPostSpeechWatchdogs(session.id, state, config, false);
  }
  if (turn.stage === 'dnc' && lead.phoneE164) {
    await addDnc(lead.phoneE164, text, 'spoken_opt_out', session.campaignId);
    if (!session.testCall) await patchLead(lead.id, { callStatus: 'dnc', outcome: 'dnc' });
    await appendEvent(session.campaignId, 'dnc', `${lead.businessName} asked not to be called. Number added to the internal DNC list.`, {
      callId: session.id,
      leadId: lead.id,
    });
  }
  if (shouldHangup && session.customerCallControlId) {
    setTimeout(() => {
      const hangup = () => { telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId!)}/actions/hangup`, {}).catch(() => undefined); };
      if (isAgentMuted(session.id)) agentMuteState(session.id)!.deferredHangups.push(hangup);
      else hangup();
    }, 2500);
  }
}

// ── Automatic live transfer to Don (Matthew's phone) ─────────────────────────
// When a live prospect is interested, Daniel says a short handoff line in his
// own Cartesia voice, then Matthew's phone is rung into the call conference in
// barge mode. Daniel stays silent while it rings. If Matthew does not answer
// within ~25 s, Daniel apologizes, collects an email and callback time, and the
// call continues normally. At most one attempt per call. Opt-in:
// OUTBOUND_DANIEL_TRANSFER=on (default off: Daniel books appointments himself).

async function waitForPlaybackEnd(sessionId: string, state: LiveRuntime, maxMs: number): Promise<void> {
  const until = Date.now() + maxMs;
  // Give the playback a moment to start before checking whether it ended.
  await new Promise((resolve) => setTimeout(resolve, 600));
  while (Date.now() < until && runtime.get(sessionId) === state && state.speaking) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

function clearTransferTimer(state: LiveRuntime | undefined): void {
  if (state?.transferTimer) clearTimeout(state.transferTimer);
  if (state) state.transferTimer = null;
}

async function hangupOperatorLeg(operatorCallControlId: string | null | undefined): Promise<void> {
  if (!operatorCallControlId) return;
  await telnyx('POST', `/calls/${encodeURIComponent(operatorCallControlId)}/actions/hangup`, {}).catch(() => undefined);
}

/** Speak a line in Daniel's configured voice and record it in the transcript. */
async function danielSays(sessionId: string, line: string, config: OutboundCampaignConfig): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended') return;
  await speakOnCall(session, line, config);
  await appendTranscript(sessionId, 'Agent', line);
}

async function collectCallbackInstead(session: SessionRow, lead: LeadRow, config: OutboundCampaignConfig, reason: string, line: string): Promise<void> {
  await danielSays(session.id, line, config);
  const fallbackState = runtime.get(session.id);
  if (fallbackState) armPostSpeechWatchdogs(session.id, fallbackState, config, false);
  await updateSession(session.id, { stage: 'callback', outcome: 'transfer_unavailable' });
  await appendEvent(session.campaignId, 'transfer', `Live transfer for ${lead.businessName} skipped (${reason}); Daniel is collecting an email and callback time.`, {
    callId: session.id,
    leadId: session.leadId,
    detail: { skipped: true, reason },
  });
}

/**
 * Returns true when this turn was handled by the transfer flow (handoff started,
 * or callback collection because Matthew is busy). False means speak the normal reply.
 */
async function maybeStartLiveTransfer(
  fresh: SessionRow,
  lead: LeadRow,
  text: string,
  config: OutboundCampaignConfig,
  turn: { hangup: boolean; stage: string },
  brainTransfer: boolean,
  version: number,
): Promise<boolean> {
  const state = runtime.get(fresh.id);
  if (!state || state.transferAttempted || !transferEnabled() || !isDaniel(config)) return false;
  if (fresh.testCall || fresh.voicemailLeft || state.amd.voicemailLeft) return false;
  if (fresh.conferenceName?.startsWith('occ-in-')) return false;
  if (state.waitingForBeep || isHoldRequest(text) || isUnintelligibleTranscript(text) || isRingbackOrToneJunk(text)) return false;
  // A confirmed appointment is always saved and reported to the owner as before.
  if (fresh.outcome === 'appointment_set') return false;
  const transferTz = timezoneForLead(lead.state, lead.phoneE164) || 'America/Chicago';
  const confirmed = extractAppointmentConfirmation({
    transcript: fresh.transcript,
    lastUtterance: text,
    proposedSlots: proposeAppointmentSlots(new Date(), transferTz),
    timeZone: transferTz,
    defaultPhone: fresh.toNumber,
    existingEmail: fresh.capturedEmail || lead.capturedEmail || lead.businessEmail,
  });
  if (confirmed.confirmed && confirmed.callbackAt) return false;
  const intent = detectTransferIntent({
    utterance: text,
    transcript: fresh.transcript,
    stage: turn.stage || fresh.stage,
    brainTransfer,
    scriptedLocked: scriptedTurnIsLocked(turn, text, config),
    voicemail: fresh.voicemailLeft || isMachineGreeting(text) || looksLikeIvrOrAi(text) || classifyMachineTranscript(text) !== 'human',
    testCall: fresh.testCall,
  });
  if (!intent.transfer) return false;
  state.transferAttempted = true;
  if (!claimOperator(fresh.id)) {
    await collectCallbackInstead(fresh, lead, config, 'don_on_another_call', TRANSFER_BUSY_LINE);
    return true;
  }
  const handoffMuteEpoch = agentMuteEpoch(fresh.id);
  state.transferPhase = 'handoff';
  clearSilenceTimers(state);
  try {
    await danielSays(fresh.id, TRANSFER_HANDOFF_LINE, config);
    await waitForPlaybackEnd(fresh.id, state, 9_000);
  } catch (error) {
    releaseOperator(fresh.id);
    if ((state.transferPhase as string) !== 'handoff') return true;
    state.transferPhase = 'done';
    console.error('[campaign] transfer handoff failed:', error);
    return false; // Fall back to Daniel's normal reply, which continues appointment booking.
  }
  const current = await getSession(fresh.id);
  if (!current || current.status === 'ended' || runtime.get(fresh.id) !== state || state.transferPhase !== 'handoff') {
    releaseOperator(fresh.id);
    return true;
  }
  void version;
  // Matthew may have joined another call by hand while the handoff line played.
  if (operatorBusyElsewhere(fresh.id)) {
    releaseOperator(fresh.id);
    state.transferPhase = 'done';
    await collectCallbackInstead(current, lead, config, 'don_on_another_call', TRANSFER_BUSY_LINE);
    return true;
  }
  // The operator muted Daniel during the handoff: do not start a transfer.
  if (muteInterrupted(fresh.id, handoffMuteEpoch)) {
    releaseOperator(fresh.id);
    state.transferPhase = 'done';
    return true;
  }
  // The flag may have been switched off while the handoff line played.
  if (!transferEnabled()) {
    releaseOperator(fresh.id);
    state.transferPhase = 'done';
    return false;
  }
  // Mark ringing before dialing so an early answer webhook is not missed.
  state.transferPhase = 'ringing';
  try {
    await joinLiveCall(fresh.id, 'barge', { ringTimeoutSecs: Math.ceil(transferRingTimeoutMs() / 1000) + 5 });
  } catch (error) {
    releaseOperator(fresh.id);
    state.transferPhase = 'done';
    const message = error instanceof Error ? error.message : 'ring failed';
    await collectCallbackInstead(current, lead, config, `ring_failed: ${message}`, TRANSFER_NO_ANSWER_LINE);
    return true;
  }
  const afterRing = await getSession(fresh.id);
  state.transferOperatorId = afterRing?.operatorCallControlId ?? null;
  if (!afterRing || afterRing.status === 'ended') {
    await hangupOperatorLeg(state.transferOperatorId);
    releaseOperator(fresh.id);
    return true;
  }
  if ((state.transferPhase as string) === 'ringing') noteOperatorRinging(fresh.id);
  if ((state.transferPhase as string) === 'ringing') await updateSession(fresh.id, { stage: 'interested', outcome: 'transfer_ringing' });
  await appendEvent(fresh.campaignId, 'transfer', `${lead.businessName} is interested (${intent.reason}); Daniel handed off and Don's phone is ringing.`, {
    callId: fresh.id,
    leadId: fresh.leadId,
    detail: { reason: intent.reason, operatorCallControlId: state.transferOperatorId },
  });
  if ((state.transferPhase as string) !== 'ringing') return true; // answered while the dial request was in flight
  clearTransferTimer(state);
  state.transferTimer = setTimeout(() => {
    void onTransferNoAnswer(fresh.id, 'ring_timeout').catch((error) => console.error('[campaign] transfer timeout failed:', error));
  }, transferRingTimeoutMs());
  return true;
}

async function onTransferAnswered(sessionId: string): Promise<void> {
  const state = runtime.get(sessionId);
  if (!state || state.transferPhase !== 'ringing') return;
  clearTransferTimer(state);
  state.transferPhase = 'connected';
  noteOperatorJoined(sessionId);
  const session = await getSession(sessionId);
  if (!session) return;
  await updateSession(sessionId, { outcome: 'transferred_live' });
  await appendEvent(session.campaignId, 'transfer', 'Don answered and is on the line with the prospect. Daniel stays silent.', {
    callId: sessionId,
    leadId: session.leadId,
  });
}

async function onTransferNoAnswer(sessionId: string, cause: string): Promise<void> {
  const state = runtime.get(sessionId);
  if (!state || state.transferPhase !== 'ringing') return;
  clearTransferTimer(state);
  state.transferPhase = 'done';
  const operatorId = state.transferOperatorId;
  releaseOperator(sessionId);
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended') {
    await hangupOperatorLeg(operatorId);
    return;
  }
  await hangupOperatorLeg(operatorId);
  const campaign = await getCampaign(session.campaignId);
  if (!campaign) return;
  await updateSession(sessionId, { stage: 'callback', outcome: 'transfer_no_answer' });
  await appendEvent(session.campaignId, 'transfer_no_answer', `Don did not answer the live transfer (${cause}). Daniel is collecting an email and callback time.`, {
    callId: sessionId,
    leadId: session.leadId,
    detail: { cause },
  });
  const fallbackConfig = campaignConfig(campaign);
  await danielSays(sessionId, TRANSFER_NO_ANSWER_LINE, fallbackConfig);
  if (runtime.get(sessionId) === state) armPostSpeechWatchdogs(sessionId, state, fallbackConfig, false);
}

/** Prospect opted out while Don was being rung or talking: drop Don's leg and end the call as DNC. */
async function stopTransferForOptOut(sessionId: string): Promise<void> {
  const state = runtime.get(sessionId);
  const session = await getSession(sessionId);
  if (!state || !session) return;
  clearTransferTimer(state);
  state.transferPhase = 'done';
  await hangupOperatorLeg(session.operatorCallControlId);
  releaseOperator(sessionId);
  await updateSession(sessionId, { stage: 'dnc', outcome: 'dnc' });
  if (session.leadId && !session.testCall) {
    const lead = await getLead(session.leadId);
    if (lead?.phoneE164) await addDnc(lead.phoneE164, 'opt-out during transfer', 'spoken_opt_out', session.campaignId);
    await patchLead(session.leadId, { callStatus: 'dnc', outcome: 'dnc' });
  }
  await appendEvent(session.campaignId, 'dnc', 'Prospect asked not to be called during the live transfer. Number added to the internal DNC list.', { callId: sessionId, leadId: session.leadId });
  if (session.customerCallControlId) {
    await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {}).catch(() => undefined);
  }
}

/** Operator (Matthew) leg events. Returns true when handled here. */
function decodeLegClientState(raw: unknown): { sessionId?: string; role?: string } | null {
  try { return JSON.parse(Buffer.from(String(raw ?? ''), 'base64').toString()) as { sessionId?: string; role?: string }; } catch { return null; }
}

async function handleOperatorLegEvent(session: SessionRow, eventType: string, payload: Record<string, unknown>, legCallControlId?: string): Promise<boolean> {
  const state = runtime.get(session.id);
  const legId = legCallControlId ?? session.operatorCallControlId;
  const autoTransfer = Boolean(state?.transferPhase && state.transferOperatorId && state.transferOperatorId === legId);
  // A stale leg from an earlier manual join on this call is not the transfer leg.
  if (state?.transferOperatorId && legId && state.transferOperatorId !== legId && eventType === 'call.hangup') return true;
  if (eventType === 'call.answered') {
    if (state?.transferPhase === 'ringing') await onTransferAnswered(session.id);
    else noteOperatorJoined(session.id);
    return true;
  }
  if (eventType === 'call.hangup') {
    const cause = String(payload.hangup_cause ?? '');
    if (state?.transferPhase === 'ringing' && autoTransfer) {
      await onTransferNoAnswer(session.id, cause || 'operator_leg_ended');
      return true;
    }
    releaseOperator(session.id);
    if (state?.transferPhase === 'connected') {
      state.transferPhase = 'done';
      // Don hung up but the prospect is still on the line: let Daniel close politely.
      const live = await getSession(session.id);
      const campaign = live ? await getCampaign(live.campaignId) : null;
      if (live && campaign && live.status !== 'ended' && live.customerCallControlId) {
        await danielSays(live.id, 'Thanks for your time today. Have a great day. Goodbye.', campaignConfig(campaign));
        setTimeout(() => {
          void telnyx('POST', `/calls/${encodeURIComponent(live.customerCallControlId!)}/actions/hangup`, {}).catch(() => undefined);
        }, 4000);
      }
      return true;
    }
    // A manual listen/whisper/barge leg ending must not end the prospect's call.
    return true;
  }
  // Other operator-leg events (ringing, playback, transcription) are not the prospect's.
  return true;
}

async function onHangup(session: SessionRow, recordingUrl?: string | null, hangupCause?: string | null): Promise<void> {
  const endedAt = new Date();
  const answeredAt = session.answeredAt;
  const ringMs = answeredAt ? Math.max(0, answeredAt.getTime() - session.createdAt.getTime()) : Math.max(0, endedAt.getTime() - session.createdAt.getTime());
  const durationMs = answeredAt ? Math.max(0, endedAt.getTime() - answeredAt.getTime()) : 0;
  const liveState = runtime.get(session.id);
  const voicemailCutOff = Boolean(liveState?.voicemailPlaybackStarted) && (!liveState?.voicemailPlaybackComplete || !liveState?.voicemailPlaybackAudioStartedAtMs);
  const mailboxBlocked = isMailboxUnavailable(session.transcript);
  const finalOutcome = voicemailCutOff || mailboxBlocked
    ? 'voicemail_no_message'
    : session.voicemailLeft
    ? 'voicemail'
    : ((liveState?.amd.machineReported || liveState?.waitingForBeep) && !['appointment_set', 'dnc'].includes(session.outcome ?? ''))
      ? 'voicemail_no_message'
      : isPickupHangupSession(session)
        ? 'pickup_hangup'
        : session.outcome;
  const ended = await updateSession(session.id, {
    status: 'ended',
    endedAt,
    hangupCause: hangupCause ?? session.hangupCause,
    ringMs,
    durationMs,
    recordingUrl: recordingUrl ?? session.recordingUrl,
    summary: summarizeTranscript(session.transcript, finalOutcome),
    ...((voicemailCutOff || mailboxBlocked) ? { voicemailLeft: false, outcome: 'voicemail_no_message' } : {}),
    outcome: finalOutcome,
  });
  queuePostCallQa(ended ?? session);
  await logCampaignCallFinal(session.id, { hangupCause: hangupCause ?? session.hangupCause });
  // Owner rehearsals must never contact a selected lead by email.
  if (!session.testCall) await sendCampaignFollowUp(session.id);
  const state = runtime.get(session.id);
  if (state?.helloTimer) clearTimeout(state.helloTimer);
  if (state?.durationTimer) clearTimeout(state.durationTimer);
  if (state?.turnTimer) clearTimeout(state.turnTimer);
  clearTransferTimer(state);
  if (state?.transferPhase === 'ringing') void hangupOperatorLeg(state.transferOperatorId);
  releaseOperator(session.id);
  clearHelloTimers(state);
  clearWatchdogTimers(state);
  resolvePlaybackStartWaiter(state, false);
  runtime.delete(session.id);
  for (const [controlId, id] of runtimeByControlId) if (id === session.id) runtimeByControlId.delete(controlId);
  forgetAgentMute(session.id);
  clearListenCall(session.id, session.customerCallControlId);
  closeCampaignStream(session.customerCallControlId);
  if (session.leadId && !session.testCall) {
    const lead = await getLead(session.leadId);
    if (lead && !['dnc', 'completed'].includes(lead.callStatus)) {
      const outcome = ended?.outcome || session.outcome || (session.answeredAt ? 'no_decision' : 'no_answer');
      const retry = !session.answeredAt || outcome === 'no_answer' || outcome === 'voicemail';
      await patchLead(lead.id, {
        callStatus: retry && lead.attempts < 3 ? 'retry' : 'completed',
        outcome,
      });
    }
  }
  await appendEvent(session.campaignId, 'ended', `${session.testCall ? 'Test call' : 'Call'} ended${session.outcome ? ` (${session.outcome})` : ''}.`, {
    callId: session.id,
    leadId: session.leadId,
  });
}

export async function handleCampaignWebhook(body: Record<string, unknown>): Promise<void> {
  const data = (body.data ?? body) as Record<string, unknown>;
  const eventType = String(data.event_type ?? body.event_type ?? '');
  const payload = (data.payload ?? data) as Record<string, unknown>;
  const callControlId = String(payload.call_control_id ?? '');
  if (!callControlId) return;
  const session = await getSessionByControlId(callControlId);
  if (!session) {
    // An operator leg event can arrive before joinLiveCall saved its call_control_id.
    const leg = decodeLegClientState(payload.client_state);
    const useTransferRouting = transferEnabled() || Boolean(leg?.sessionId && runtime.get(leg.sessionId)?.transferPhase);
    const byState = useTransferRouting && leg?.sessionId && leg.role && leg.role !== 'customer' ? await getSession(leg.sessionId) : null;
    if (byState) {
      await handleOperatorLegEvent(byState, eventType, payload, callControlId);
      return;
    }
    if (eventType === 'call.initiated') await onInboundInitiated(payload, callControlId);
    return;
  }
  if ((transferEnabled() || runtime.get(session.id)?.transferPhase)
      && session.operatorCallControlId === callControlId && session.customerCallControlId !== callControlId) {
    await handleOperatorLegEvent(session, eventType, payload, callControlId);
    return;
  }
  if (eventType === 'call.answered' && session.customerCallControlId === callControlId) {
    await onAnswered(session);
    return;
  }
  if (
    eventType === 'call.machine.detection.ended'
    || eventType === 'call.machine.premium.detection.ended'
    || eventType === 'call.machine.greeting.ended'
    || eventType === 'call.machine.premium.greeting.ended'
  ) {
    const live = runtime.get(session.id) ?? { speaking: false, waitingForHello: false, helloTimer: null, durationTimer: null, answeredAtMs: null, lastSpeakText: '', amd: emptyAmdState() };
    const priorAmd = live.provisionalMachine && !live.amd.humanLocked
      ? { ...live.amd, machineReported: true }
      : live.amd;
    const amdInput = String(payload.result ?? '').trim().toLowerCase();
    live.amd = applyAmdEvent(priorAmd, eventType, { result: String(payload.result ?? '') });
    live.provisionalMachine = false;
    const testCall = Boolean(session.testCall || live.testCall);
    if (live.amd.machineReported && !live.amd.humanLocked && !live.amd.voicemailLeft
        && amdInput !== 'fax'
        && (testCall || !shouldLeaveVoicemail(live.amd))
        && !live.waitingForBeep) {
      // A preliminary machine result must not delay the opener or cut off Daniel.
      live.provisionalMachine = !testCall;
      live.amd = { ...live.amd, machineReported: false };
      if (!testCall && !live.humanConversationConfirmed) armMachineDurationCap(session.id, live);
    }
    runtime.set(session.id, live);
    const decision = live.provisionalMachine ? 'pending' : amdDecisionLabel(live.amd);
    await updateSession(session.id, { amdResult: live.amd.lastResult || eventType, amdDecision: decision });
    await appendEvent(session.campaignId, 'amd', `AMD ${eventType}: ${live.amd.lastResult || 'no result'} → ${decision}.`, {
      callId: session.id,
      leadId: session.leadId,
      detail: { eventType, result: live.amd.lastResult, decision },
    });
    if (live.amd.machineReported && !live.amd.humanLocked) {
      clearHelloTimers(live);
      clearSilenceTimers(live);
      if (live.turnTimer) clearTimeout(live.turnTimer);
      live.waitingForHello = false;
      live.waitingForBeep = !shouldLeaveVoicemail(live.amd);
      live.turnVersion = (live.turnVersion ?? 0) + 1;
      if (live.speaking) await stopSpeaking(session);
      armMachineDurationCap(session.id, live);
      if (!shouldLeaveVoicemail(live.amd)) {
        resetVoicemailSilenceTimer(session.id, live);
      }
    }
    if (shouldLeaveVoicemail(live.amd)) await handleVoicemail(session.id);
    return;
  }
  if (eventType === 'call.playback.started' || eventType === 'call.speak.started' || eventType === 'call.playback.ended' || eventType === 'call.speak.ended') {
    const state = runtime.get(session.id);
    let token: string | undefined;
    try { token = JSON.parse(Buffer.from(String(payload.client_state ?? ''), 'base64').toString()).playbackToken; } catch { /* Telnyx may send call-level client_state without playbackToken. */ }
    const cmdId = typeof payload.command_id === 'string' && payload.command_id.trim() ? payload.command_id.trim() : undefined;
    const matchedToken = token || cmdId;
    if (!state) return;
    if (matchedToken && state.playbackToken && matchedToken !== state.playbackToken) return;
    if (!matchedToken && !state.speaking) return;
    if (eventType.endsWith('.ended')) {
      state.speaking = false;
      state.playbackToken = undefined;
      const eventMs = Date.parse(String(data.occurred_at ?? payload.occurred_at ?? ''));
      if (Number.isFinite(eventMs)) state.playbackEndedAtMs = eventMs;
      const cb = state.onPlaybackEnded;
      state.onPlaybackEnded = undefined;
      cb?.();
    }
    else {
      state.currentPlaybackConfirmed = true;
      resolvePlaybackStartWaiter(state, true, matchedToken);
      if (state.voicemailPlaybackStarted && !state.voicemailPlaybackAudioStartedAtMs) {
        state.voicemailPlaybackAudioStartedAtMs = Date.now();
      }
      if (!session.firstWordAt) {
        const eventMs = Date.parse(String(data.occurred_at ?? ''));
        const firstWordAt = Number.isFinite(eventMs) ? new Date(eventMs) : new Date();
        const latency = session.helloAt ? Math.max(0, firstWordAt.getTime() - session.helloAt.getTime()) : null;
        await updateSession(session.id, { firstWordAt, ...(latency !== null ? { helloToFirstWordMs: latency } : {}) });
      }
    }
    return;
  }
  if (eventType === 'call.transcription') {
    const transcription = payload.transcription_data as { transcript?: string; is_final?: boolean } | undefined;
    await onTranscript(session, String(transcription?.transcript ?? payload.transcript ?? ''), Boolean(transcription?.is_final ?? true), Date.parse(String(payload.occurred_at ?? data.occurred_at ?? '')));
    return;
  }
  if (eventType === 'call.recording.saved') {
    const urls = payload.recording_urls as { mp3?: string; wav?: string } | undefined;
    await updateSession(session.id, { recordingUrl: urls?.mp3 || urls?.wav || session.recordingUrl });
    if (session.status === 'ended' || session.endedAt) await logCampaignCallFinal(session.id);
    return;
  }
  if (eventType === 'call.hangup') {
    await onHangup(session, null, String(payload.hangup_cause ?? payload.sip_hangup_cause ?? ''));
  }
}

export async function reconcileOutboundCampaignCalls(): Promise<number> {
  const pending = await listUnloggedSessions();
  let updated = 0;
  // Clean up any open sessions from before a server restart that are not in live runtime
  const campaigns = await listCampaigns();
  for (const camp of campaigns) {
    const liveRows = await listSessions(camp.id, true);
    for (const row of liveRows) {
      if (runtime.has(row.id)) continue;
      const ageMs = Date.now() - row.updatedAt.getTime();
      if (ageMs < 30_000) continue;
      let alive = false;
      if (row.customerCallControlId && process.env.TELNYX_API_KEY) {
        try {
          const json = await telnyx('GET', `/calls/${encodeURIComponent(row.customerCallControlId)}`);
          const data = (json.data ?? json) as { is_alive?: boolean };
          alive = data.is_alive === true;
        } catch {
          alive = false;
        }
      }
      if (!alive || ageMs > 120_000) {
        await onHangup(row, row.recordingUrl, 'reconciled_after_restart');
        updated += 1;
      }
    }
  }
  for (const row of pending) {
    const session = await getSession(row.id);
    if (!session) continue;
    if (session.leadId) {
      const lead = await getLead(session.leadId);
      if (lead && !session.crmLoggedAt) await logCampaignCallStart(session, lead);
    }
    if (['ended', 'failed'].includes(session.status)) {
      await logCampaignCallFinal(session.id, { failed: session.status === 'failed', hangupCause: session.hangupCause });
      updated += 1;
      continue;
    }
    if (!session.customerCallControlId || !process.env.TELNYX_API_KEY) continue;
    try {
      const json = await telnyx('GET', `/calls/${encodeURIComponent(session.customerCallControlId)}`);
      const data = (json.data ?? json) as { is_alive?: boolean; hangup_cause?: string };
      if (data.is_alive === false) {
        await onHangup(session, session.recordingUrl, data.hangup_cause ?? 'reconciled');
        updated += 1;
      }
    } catch {
      const ageMs = Date.now() - session.updatedAt.getTime();
      if (ageMs > 10 * 60_000) {
        await onHangup(session, session.recordingUrl, 'reconciled_missing_webhook');
        updated += 1;
      }
    }
  }
  return updated;
}

export async function joinLiveCall(sessionId: string, role: 'monitor' | 'whisper' | 'barge', options: { ringTimeoutSecs?: number } = {}): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || ['ended', 'failed'].includes(session.status)) throw new Error('That call is not live.');
  const operator = process.env.TELNYX_OWNER_NUMBER || process.env.OUTBOUND_CAMPAIGN_OPERATOR_NUMBER;
  if (!operator) throw new Error('Set TELNYX_OWNER_NUMBER so Apex can ring your phone into the call.');
  const connectionId = process.env.TELNYX_CALL_BRIDGE_CONNECTION_ID;
  const from = session.fromNumber;
  if (!from) throw new Error('This call has no campaign from-number.');
  const hook = webhookUrl();
  if (!connectionId || !hook) throw new Error('Call bridge connection is not configured.');
  const campaign = await getCampaign(session.campaignId);
  const ringTimeoutSecs = options.ringTimeoutSecs ?? (campaign ? campaignConfig(campaign).cadence.ringTimeoutSecs || 40 : 40);
  const json = await telnyx('POST', '/calls', {
    connection_id: connectionId,
    from,
    to: operator,
    webhook_url: hook,
    timeout_secs: ringTimeoutSecs,
    conference_config: {
      conference_name: session.conferenceName,
      start_conference_on_enter: false,
      end_conference_on_exit: false,
      supervisor_role: role,
      mute: role === 'monitor',
      ...(role === 'whisper' && session.customerCallControlId ? { whisper_call_control_ids: [session.customerCallControlId] } : {}),
    },
    client_state: Buffer.from(JSON.stringify({ sessionId, role })).toString('base64'),
  });
  const data = json.data as { call_control_id?: string } | undefined;
  await updateSession(sessionId, { operatorCallControlId: data?.call_control_id ?? null, operatorJoinRole: role });
  noteOperatorRinging(sessionId);
  await appendEvent(session.campaignId, 'join', `Operator joined as ${role}.`, { callId: sessionId, leadId: session.leadId });
}

export async function takeoverCall(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) throw new Error('Call not found.');
  await stopSpeaking(session);
  if (session.customerCallControlId) {
    try {
      if (transferEnabled()) {
        // Speak the handoff in the agent's own voice (Cartesia for Daniel), not Telnyx's generic voice.
        const campaign = await getCampaign(session.campaignId);
        if (campaign) await speakOnCall(session, 'Hold on a moment, I am bringing Don on the line.', campaignConfig(campaign));
      } else {
        await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/speak`, {
          payload: 'Hold on a moment, I am bringing Don on the line.',
          voice: 'female',
        });
      }
    } catch {
      // Warm handoff line is best-effort.
    }
  }
  await joinLiveCall(sessionId, 'barge');
  await updateSession(sessionId, { stage: 'decision_maker' });
  await appendEvent(session.campaignId, 'takeover', 'Operator took over. The AI stopped speaking.', { callId: sessionId, leadId: session.leadId });
}

export function addListenClient(callId: string, send: ListenClientSend): () => void {
  return addSmoothListenClient(callId, send);
}

const PCMU_ENERGY_THRESHOLD = 250; // linear RMS; silence is ~0-20, faint speech ~100-600+

function pcmuToLinear(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const magnitude = (((mantissa << 3) + 0x84) << exponent) - 0x84;
  return sign ? -magnitude : magnitude;
}

/** Mark inbound caller speech energy while Daniel is waiting for a greeting. */
export function noteInboundMediaEnergy(callControlId: string, payload: string): void {
  let msg: { event?: string; media?: { track?: string; payload?: string } };
  try { msg = JSON.parse(payload); } catch { return; }
  if (msg.event !== 'media' || !msg.media?.payload) return;
  const track = msg.media.track;
  if (track && track !== 'inbound' && track !== 'inbound_track') return;
  const audio = Buffer.from(msg.media.payload, 'base64');
  if (!audio.length) return;
  let sum = 0;
  for (const byte of audio) { const v = pcmuToLinear(byte); sum += v * v; }
  if (Math.sqrt(sum / audio.length) < PCMU_ENERGY_THRESHOLD) return;
  const handle = (state: LiveRuntime, sessionId: string) => {
    if (state.waitingForBeep) {
      resetVoicemailSilenceTimer(sessionId, state);
      return;
    }
    if (!state.speaking) state.lastCallerAudioAtMs = Date.now();
    if (!state.waitingForHello) return;
    state.energySpeechFrames = (state.energySpeechFrames ?? 0) + 1;
    if (state.energySpeechFrames >= HELLO_ENERGY_MIN_FRAMES) {
      noteHelloSpeechActivity(sessionId, state, HELLO_POST_SPEECH_MS);
    }
  };
  const knownId = runtimeByControlId.get(callControlId);
  const known = knownId ? runtime.get(knownId) : undefined;
  if (knownId && known) {
    handle(known, knownId);
    return;
  }
  void getSessionByControlId(callControlId).then((session) => {
    const state = session ? runtime.get(session.id) : undefined;
    if (!session || !state) return;
    runtimeByControlId.set(callControlId, session.id);
    handle(state, session.id);
  }).catch(() => undefined);
}

/** Telnyx media websocket connected: keep the socket so speech can be written back. */
export function attachCampaignMedia(callControlId: string, socket: { readyState: number; send: (data: string) => void }): void {
  attachCampaignMediaSocket(callControlId, socket);
}

export function detachCampaignMedia(callControlId: string, socket: { readyState: number; send: (data: string) => void }): void {
  detachCampaignMediaSocket(callControlId, socket);
  forgetListenControlId(callControlId);
}

async function onStreamTranscript(callControlId: string, text: string, isFinal: boolean, confidence?: number): Promise<void> {
  const session = await getSessionByControlId(callControlId);
  if (!session) return;
  const state = runtime.get(session.id);
  if (state) state.streamDriven = true;
  await onTranscript(session, text, isFinal, Date.now(), 'stream', confidence);
}

setStreamTranscriptHandlers({
  onPartial: (callControlId, text) => { void onStreamTranscript(callControlId, text, false).catch(() => undefined); },
  onFinal: (callControlId, text, confidence) => { void onStreamTranscript(callControlId, text, true, confidence).catch(() => undefined); },
  onSpeechStarted: (callControlId) => {
    void (async () => {
      const session = await getSessionByControlId(callControlId);
      const state = session ? runtime.get(session.id) : undefined;
      if (!session || !state || state.amd.voicemailLeft || session.voicemailLeft || session.status === 'voicemail') return;
      if (state.waitingForBeep) {
        resetVoicemailSilenceTimer(session.id, state);
        return;
      }
      if (state.waitingForHello) {
        noteHelloSpeechActivity(session.id, state, HELLO_POST_SPEECH_MS);
        return;
      }
      // Do not cut off active playback on a raw Deepgram SpeechStarted VAD blip:
      // acoustic echo, breaths, and line clicks trigger SpeechStarted with zero words
      // and previously truncated Daniel's pitch mid-sentence. Real barge-in (when
      // interruptionHandling === 'barge_in') is handled in onTranscript on actual speech words.
      if (state.speaking) return;
      if (!state.turnTimer) return;
      clearTimeout(state.turnTimer);
      state.turnTimer = undefined;
      state.turnVersion = (state.turnVersion ?? 0) + 1;
    })().catch(() => undefined);
  },
});

export function fanoutMedia(callControlId: string, payload: string): void {
  handleCampaignMediaMessage(callControlId, payload);
  noteInboundMediaEnergy(callControlId, payload);
  ingestListenMedia(callControlId, payload, async (ccid) => (await getSessionByControlId(ccid))?.id ?? null);
}

export async function runOutboundCampaignsOnce(): Promise<void> {
  const campaigns = await listCampaigns();
  for (const campaign of campaigns) {
    if (campaign.status !== 'running' || campaign.killSwitch) continue;
    const config = campaignConfig(campaign);
    const live = await activeCallCount(campaign.id);
    const hour = await callsInLastHour(campaign.id);
    const slots = Math.max(0, Math.min(config.cadence.concurrency - live, config.cadence.callsPerHour - hour));
    if (slots <= 0) continue;
    const now = new Date();
    const recentSessions = await listTodayRedialSessions(campaign.id, now);
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    const dialedTodayPhones = new Set<string>();
    for (const s of recentSessions) {
      if (s.testCall || !s.toNumber) continue;
      const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(s.createdAt);
      if (dayKey === todayKey && (s.answeredAt || ['pickup_hangup', 'connected', 'hung_up', 'not_interested', 'dnc', 'appointment_set'].includes(s.outcome ?? ''))) {
        dialedTodayPhones.add(s.toNumber);
      }
    }
    const leads = await nextDialableLeads(campaign.id, Math.max(slots, 20));
    let dialed = 0;
    for (const lead of leads) {
      if (lead.phoneE164 && dialedTodayPhones.has(lead.phoneE164)) continue;
      const parsed = leadAsParsed(lead);
      const tzGuess = timezoneForLead(lead.state, lead.phoneE164);
      if (dialed >= slots) continue;
      const decision = decideDial({
        lead: parsed,
        config,
        at: new Date(),
        dncHit: lead.phoneE164 ? await isDnc(lead.phoneE164) : true,
        attempts: lead.attempts,
        lastAttemptAt: lead.lastAttemptAt,
        lastAttemptLocalDay: lead.lastAttemptLocalDay,
        lastAttemptLocalHour: lead.lastAttemptLocalHour,
      });
      if (!decision.ok) {
        if (decision.skipStatus && decision.skipStatus !== 'retry') {
          await patchLead(lead.id, { callStatus: decision.skipStatus, skipReason: decision.reason });
          await appendEvent(campaign.id, decision.skipStatus === 'dnc' ? 'dnc' : 'skipped', `${lead.businessName}: ${decision.reason}`, { leadId: lead.id });
        }
        continue;
      }
      const tz = decision.timezone || timezoneForLead(lead.state, lead.phoneE164);
      if (await waitForCampaignQa(campaign.id)) {
        // The campaign may have been paused or reached its cutoff while QA was running.
        const current = await getCampaign(campaign.id);
        if (!current || current.status !== 'running' || current.killSwitch) break;
        const recheck = decideDial({
          lead: parsed, config: campaignConfig(current), at: new Date(),
          dncHit: lead.phoneE164 ? await isDnc(lead.phoneE164) : true,
          attempts: lead.attempts, lastAttemptAt: lead.lastAttemptAt,
          lastAttemptLocalDay: lead.lastAttemptLocalDay, lastAttemptLocalHour: lead.lastAttemptLocalHour,
        });
        if (!recheck.ok) continue;
      }
      const clock = tz ? localClock(new Date(), tz) : null;
      try {
        await placeCampaignCall({ campaignId: campaign.id, lead, toNumber: lead.phoneE164!, testCall: false });
        dialed += 1;
        if (clock) await patchLead(lead.id, { lastAttemptLocalDay: clock.day, lastAttemptLocalHour: clock.hour });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Dial failed';
        await patchLead(lead.id, { callStatus: 'retry', skipReason: message });
        await appendEvent(campaign.id, 'dial_failed', `${lead.businessName}: ${message}`, { leadId: lead.id });
      }
    }
  }
}

export function startOutboundCampaignRunner(everyMs = 5_000): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    reconcileOutboundCampaignCalls()
      .catch((error) => console.error('[outbound-campaigns] reconcile failed', error instanceof Error ? error.message : 'error'))
      .then(() => runOutboundCampaignsOnce())
      .catch((error) => console.error('[outbound-campaigns] round failed', error instanceof Error ? error.message : 'error'))
      .finally(() => { busy = false; });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

async function preserveMutedDnc(session: SessionRow, text: string): Promise<void> {
  if (!detectDncPhrase(text)) return;
  const lead = inboundLead(session, session.leadId ? await getLead(session.leadId) : null);
  if (!lead.phoneE164) return;
  await addDnc(lead.phoneE164, text, 'spoken_opt_out', session.campaignId);
  if (!session.testCall) await patchLead(lead.id, { callStatus: 'dnc', outcome: 'dnc' });
  await appendEvent(session.campaignId, 'dnc', `${lead.businessName} asked not to be called. Number added to the internal DNC list.`, {
    callId: session.id, leadId: lead.id,
  });
}

async function recordMutedTranscript(session: SessionRow, text: string): Promise<void> {
  const mute = agentMuteState(session.id);
  if (!mute) { await appendTranscript(session.id, 'Them', text); return; }
  const write = mute.writes.catch(() => undefined).then(async () => {
    await appendTranscript(session.id, 'Them', text);
    await preserveMutedDnc(session, text);
  });
  mute.writes = write;
  await write;
}

function resumeDeferredOpener(sessionId: string): void {
  const mute = agentMuteState(sessionId);
  const state = runtime.get(sessionId);
  if (!mute || mute.muted || !state || !mute.deferredOpener) return;
  mute.deferredOpener = false;
  if (!state.answeredAtMs || state.openingStarted || state.amd.voicemailLeft) return;
  state.helloOpenerTimer = setTimeout(() => {
    state.helloOpenerTimer = null;
    if (runtime.get(sessionId) !== state) return;
    if (isAgentMuted(sessionId)) { mute.deferredOpener = true; return; }
    void beginConversation(sessionId, '(speech)', { earlySpeech: true })
      .catch((error) => console.error('[campaign] opener after unmute failed:', error));
  }, HELLO_POST_SPEECH_MS);
}

export class AgentMuteError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

type AgentMuteResult = { ok: true; callId: string; muted: boolean; audioStopConfirmed: boolean };
const muteCommands = new Map<string, Promise<unknown>>();

export async function setCallAgentMuted(campaignId: string, sessionId: string, muted: boolean): Promise<AgentMuteResult> {
  const previous = muteCommands.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => changeCallAgentMute(campaignId, sessionId, muted));
  muteCommands.set(sessionId, next);
  try { return await next; }
  finally { if (muteCommands.get(sessionId) === next) muteCommands.delete(sessionId); }
}

async function changeCallAgentMute(campaignId: string, sessionId: string, muted: boolean): Promise<AgentMuteResult> {
  const session = await getSession(sessionId);
  if (!session || session.campaignId !== campaignId) throw new AgentMuteError('Call not found.', 404);
  if (['ended', 'failed'].includes(session.status)) throw new AgentMuteError('That call is not live.', 409);
  if (isAgentMuted(sessionId) === muted) return { ok: true, callId: sessionId, muted, audioStopConfirmed: true };

  const mute = ensureAgentMuteState(sessionId, session.customerCallControlId);
  mute.muted = muted;
  mute.epoch += 1;
  if (muted) mute.stageBeforeMute = session.stage;
  const state = runtime.get(sessionId);
  let audioStopConfirmed = true;

  if (muted) {
    // Invalidate queued and in-flight speech before any network or database wait.
    const wasSpeaking = Boolean(state?.speaking || state?.playbackToken);
    let pending: string | undefined;
    if (state) {
      state.speaking = false;
      state.playbackToken = undefined;
      state.playbackEndedAtMs = undefined;
      state.brainPrefetch = undefined;
      if (state.waitingForHello && !state.openingStarted) mute.deferredOpener = true;
      clearHelloTimers(state);
      clearSilenceTimers(state);
      if (state.ringbackTimer) clearTimeout(state.ringbackTimer);
      state.ringbackTimer = null;
      if (state.onPlaybackEnded) {
        const callback = state.onPlaybackEnded;
        state.onPlaybackEnded = undefined;
        callback(); // The interrupted voicemail ends only after Daniel is unmuted.
      }
      pending = state.pendingFinal?.trim();
      if (pending) {
        state.pendingFinal = undefined;
        if (state.turnTimer) clearTimeout(state.turnTimer);
        state.turnTimer = undefined;
      }
    }
    stopStreamPlayback(session.customerCallControlId);
    const recording = pending ? recordMutedTranscript(session, pending) : Promise.resolve();
    void recording.catch(() => undefined);

    if (session.customerCallControlId && (session.answeredAt || state?.answeredAtMs || wasSpeaking)) {
      try {
        await telnyxRequest('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/playback_stop`, { stop: 'all' });
      } catch {
        try {
          await telnyxRequest('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/speak`, {
            payload: ' ', voice: 'female', stop: 'current',
          });
        } catch {
          audioStopConfirmed = false;
        }
      }
    }
    // Record the control event even if saving a pending transcript fails.
    await appendEvent(campaignId, 'agent_muted', `Operator muted ${session.spokenName || 'Daniel'}.`,
      { callId: sessionId, leadId: session.leadId, detail: { muted, audioStopConfirmed } });
    await recording;
  } else {
    await mute.writes.catch(() => undefined);
    if (state) {
      state.brainPrefetch = undefined;
      state.playbackEndedAtMs = undefined;
    }
    try {
      await appendEvent(campaignId, 'agent_unmuted', `Operator unmuted ${session.spokenName || 'Daniel'}.`,
        { callId: sessionId, leadId: session.leadId, detail: { muted } });
    } finally {
      const current = await getSession(sessionId);
      if (current && !['ended', 'failed'].includes(current.status) && !mute.muted) {
        const hangups = mute.deferredHangups.splice(0);
        for (const hangup of hangups) hangup();
        if (!hangups.length) {
          if (mute.deferredVoicemail) {
            mute.deferredVoicemail = false;
            mute.deferredOpener = false;
            void handleVoicemail(sessionId).catch((error) => console.error('[campaign] voicemail after unmute failed:', error));
          } else {
            resumeDeferredOpener(sessionId);
            if (state && current.answeredAt) {
              const campaign = await getCampaign(campaignId);
              if (campaign && runtime.get(sessionId) === state && !isAgentMuted(sessionId)) {
                if (state.openingStarted) armPostSpeechWatchdogs(sessionId, state, campaignConfig(campaign), false);
                else if (!state.receivedHumanTranscript && !state.amd.machineReported) armRingbackGuard(sessionId, state);
              }
            }
          }
        }
      }
    }
  }

  const current = await getSession(sessionId);
  if (!current || ['ended', 'failed'].includes(current.status)) forgetAgentMute(sessionId);
  return { ok: true, callId: sessionId, muted, audioStopConfirmed };
}

export function isCallAgentMuted(sessionId: string): boolean {
  return isAgentMuted(sessionId);
}
