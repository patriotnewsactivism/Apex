// Places outbound campaign calls on Telnyx, speaks with Cartesia Sonic, and
// keeps the live monitor current. Campaigns never auto-start: the runner only
// dials a campaign whose status is "running" after the operator presses Start.

import { randomUUID } from 'node:crypto';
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
  type AmdState,
  type OutboundCampaignConfig,
  type ParsedLeadRow,
} from '@workspace/core';
import {
  classifyTurnCompleteness,
  danielTurnDelayMs,
  generateBrainReply,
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
  speakViaStream,
  stopStreamPlayback,
  streamPlaybackReady,
  streamSttActive,
  streamingConfigured,
} from './outbound-call-campaign-stream.js';
import { listUnloggedSessions, logCampaignCallFinal, logCampaignCallStart, saveWebsiteContact } from './outbound-call-campaign-crm.js';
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
  nextDialableLeads,
  patchLead,
  updateSession,
  type LeadRow,
  type SessionRow,
} from './outbound-call-campaign-store.js';

const TELNYX = 'https://api.telnyx.com/v2';
const CARTESIA = 'https://api.cartesia.ai';
const CARTESIA_VERSION = '2026-08-14';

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
  helloPromptTimer?: ReturnType<typeof setTimeout> | null;
  helloPromptSpoken?: boolean;
  inboundVoiceAtMs?: number;
  helloExtensions?: number;
  streamDriven?: boolean;
  transferAttempted?: boolean;
  transferPhase?: 'handoff' | 'ringing' | 'connected' | 'done';
  transferTimer?: ReturnType<typeof setTimeout> | null;
  transferOperatorId?: string | null;
};

const runtime = new Map<string, LiveRuntime>();
const audioCache = new Map<string, { bytes: Uint8Array; contentType: string; expiresAt: number }>();
const listenClients = new Map<string, Set<(payload: string) => void>>();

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

async function telnyx(method: string, path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const key = process.env.TELNYX_API_KEY;
  if (!key) throw new Error('TELNYX_API_KEY is not set.');
  const res = await fetchImpl(`${TELNYX}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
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

async function speakOnCall(session: SessionRow, text: string, config: OutboundCampaignConfig): Promise<void> {
  text = stripStageDirections(text);
  if (!session.customerCallControlId) return;
  const state: LiveRuntime = runtime.get(session.id) ?? { speaking: false, waitingForHello: false, helloTimer: null, durationTimer: null, answeredAtMs: null, lastSpeakText: '', amd: emptyAmdState() };
  state.speaking = true;
  state.lastSpeakText = text;
  const playbackToken = randomUUID();
  state.playbackToken = playbackToken;
  const clientState = Buffer.from(JSON.stringify({ sessionId: session.id, role: 'customer', playbackToken })).toString('base64');
  runtime.set(session.id, state);
  try {
    if (config.agent.voiceProvider === 'cartesia' && streamPlaybackReady(session.customerCallControlId)) {
      const started = await speakViaStream(session.customerCallControlId, {
        text,
        voiceId: config.agent.voiceId || CARTESIA_DANIEL_VOICE_ID,
        modelId: config.agent.modelId || CARTESIA_SONIC_MODEL,
        speed: config.agent.speakingRate || config.cadence.speakingRate,
        volume: config.agent.volume,
        emotion: config.agent.emotion,
        cartesiaVersion: CARTESIA_VERSION,
        isCancelled: () => runtime.get(session.id)?.playbackToken !== playbackToken,
        onFirstAudio: () => {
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
            live.playbackToken = undefined;
            live.playbackEndedAtMs = Date.now();
          }
        },
      });
      if (started) return;
      if (runtime.get(session.id)?.playbackToken !== playbackToken) return;
    }
    if (config.agent.voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY) {
      const audio = await previewCartesiaVoice({
        voiceId: config.agent.voiceId || CARTESIA_DANIEL_VOICE_ID,
        text,
        speed: config.agent.speakingRate || config.cadence.speakingRate,
        emotion: config.agent.emotion,
        volume: config.agent.volume,
        modelId: config.agent.modelId,
      });
      // Recipient speech or hangup may have canceled this generation while TTS was in flight.
      if (runtime.get(session.id)?.playbackToken !== playbackToken) return;
      const audioId = rememberAudio(audio.bytes, audio.contentType);
      const key = process.env.TELNYX_CALL_BRIDGE_WEBHOOK_SECRET || process.env.OUTBOUND_CAMPAIGN_WEBHOOK_SECRET || process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET || '';
      await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/playback_start`, {
        audio_url: `${publicBase()}/api/outbound-campaigns/audio/${audioId}?key=${encodeURIComponent(key)}`,
        audio_type: 'wav',
        client_state: clientState,
        command_id: playbackToken,
      });
    } else {
      await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/speak`, {
        payload: text,
        voice: config.agent.voiceProvider === 'telnyx' ? config.agent.voiceId || 'female' : 'female',
        language: 'en-US',
        client_state: clientState,
        command_id: playbackToken,
      });
    }
    if (runtime.get(session.id)?.playbackToken !== playbackToken) return;
    // Provider acceptance is not playback; first-word timing is recorded by the started webhook.
  } catch (error) {
    if (state.playbackToken === playbackToken) { state.speaking = false; state.playbackToken = undefined; }
    throw error;
  }
}

async function stopSpeaking(session: SessionRow): Promise<void> {
  const state = runtime.get(session.id);
  // Invalidate queued/in-flight audio before awaiting the stop command.
  if (state) { state.speaking = false; state.playbackToken = undefined; }
  if (!session.customerCallControlId) return;
  stopStreamPlayback(session.customerCallControlId);
  try {
    await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/playback_stop`, {});
  } catch {
    try {
      await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/speak`, {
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
  state.waitingForHello = config.agent.waitForHello;
  state.answeredAtMs = Date.now();
  runtime.set(session.id, state);
  await updateSession(session.id, { status: 'connected', answeredAt: new Date() });
  if (session.customerCallControlId) {
    try {
      await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/transcription_start`, {
        language: 'en',
        transcription_engine: 'Telnyx',
        transcription_tracks: 'inbound',
      });
    } catch {
      // Transcription is best-effort; AMD and the conversation can still run.
    }
    const media = streamUrl(session.customerCallControlId);
    if (media) {
      try {
        await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/streaming_start`, {
          stream_url: media,
          stream_track: 'both_tracks',
          stream_codec: 'PCMU',
          // Bidirectional lets Daniel's streamed speech be written straight into the call.
          ...(streamingConfigured() ? {
            stream_bidirectional_mode: 'rtp',
            stream_bidirectional_codec: 'PCMU',
            stream_bidirectional_sampling_rate: 8000,
          } : {}),
        });
        if (streamingConfigured()) markBidirectional(session.customerCallControlId);
      } catch {
        // Browser listen-in falls back to phone join if streaming is unavailable.
      }
    }
    if (config.compliance.recordingEnabled) {
      try {
        await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/record_start`, {
          format: 'mp3',
          channels: 'dual',
          play_beep: false,
        });
      } catch {
        // Recording is optional.
      }
    }
  }
  if (state.durationTimer) clearTimeout(state.durationTimer);
  const maxMs = (config.cadence.maxCallSeconds || 240) * 1000;
  state.durationTimer = setTimeout(() => {
    void endCallForLimit(session.id, 'max_duration', 'I need to let you go. Thanks for your time. Goodbye.');
  }, maxMs);
  runtime.set(session.id, state);
  if (config.agent.waitForHello) {
    if (state.waitingForHello && !state.openingStarted && !state.amd.voicemailLeft) {
      armHelloTimers(session.id, state, config);
    }
  } else if (!state.openingStarted && !state.amd.voicemailLeft) {
    await beginConversation(session.id, '(answered)');
  }
  await appendEvent(session.campaignId, 'answered', `${session.testCall ? 'Test call' : 'Call'} answered. ${config.agent.waitForHello ? 'Waiting for recipient speech.' : 'Live opener requested.'}`, {
    callId: session.id,
    leadId: session.leadId,
  });
}

// Silent-pickup handling. The campaign setting helloTimeoutMs (4000) hung up on the
// Dec 30 3:30 PM CT test call: the recording has only a faint ~0.7 s sound and no
// transcript arrived. Wait at least 9 s from answer, prompt "Hello?" once at 3 s,
// and never hang up while inbound speech energy or a partial transcript was just heard.
const HELLO_MIN_WAIT_MS = 9000;
const HELLO_PROMPT_AT_MS = 3000;
const HELLO_VOICE_GRACE_MS = 3000;
const HELLO_MAX_EXTENSIONS = 3;

function helloWaitMs(config: OutboundCampaignConfig): number {
  return Math.max(config.agent.helloTimeoutMs || 0, HELLO_MIN_WAIT_MS);
}

function armHelloTimers(sessionId: string, state: LiveRuntime, config: OutboundCampaignConfig, delayMs = helloWaitMs(config)): void {
  if (state.helloTimer) clearTimeout(state.helloTimer);
  state.helloTimer = setTimeout(() => { void hangupWithoutGreeting(sessionId).catch(() => undefined); }, delayMs);
  if (!state.helloPromptSpoken && !state.helloPromptTimer) {
    state.helloPromptTimer = setTimeout(() => { void promptHelloIfSilent(sessionId).catch(() => undefined); }, Math.min(HELLO_PROMPT_AT_MS, Math.max(1000, delayMs - 1000)));
  }
}

function clearHelloTimers(state: LiveRuntime | undefined): void {
  if (!state) return;
  if (state.helloTimer) clearTimeout(state.helloTimer);
  if (state.helloPromptTimer) clearTimeout(state.helloPromptTimer);
  state.helloPromptTimer = null;
}

async function promptHelloIfSilent(sessionId: string): Promise<void> {
  const state = runtime.get(sessionId);
  if (!state?.waitingForHello || state.openingStarted || state.amd.voicemailLeft || state.helloPromptSpoken) return;
  if (state.inboundVoiceAtMs || state.pendingFinal || state.speaking) return;
  if (state.amd.machineReported && !state.amd.humanLocked) return;
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended' || session.voicemailLeft || runtime.get(sessionId) !== state) return;
  const campaign = await getCampaign(session.campaignId);
  if (!campaign) return;
  state.helloPromptSpoken = true;
  await speakOnCall(session, 'Hello?', campaignConfig(campaign));
  await appendTranscript(sessionId, 'Agent', 'Hello?');
}

async function hangupWithoutGreeting(sessionId: string): Promise<void> {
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
  await updateSession(sessionId, { stage: 'ended', outcome: 'no_decision' });
  if (session.customerCallControlId) await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/hangup`, {});
}

async function beginConversation(sessionId: string, hello: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended' || session.firstWordAt) return;
  const campaign = await getCampaign(session.campaignId);
  const lead = inboundLead(session, session.leadId ? await getLead(session.leadId) : null);
  if (!campaign) return;
  const config = campaignConfig(campaign);
  const state = runtime.get(sessionId);
  if (!state || state.openingStarted || state.amd.voicemailLeft || (state.amd.machineReported && !state.amd.humanLocked)) return;
  state.openingStarted = true;
  clearHelloTimers(state);
  state.waitingForHello = false;
  const helloAt = session.helloAt ?? new Date();
  if (hello !== '(answered)') {
    await updateSession(sessionId, { helloAt, transcript: `${session.transcript}\nThem: ${hello}`.trim() });
  } else {
    await updateSession(sessionId, { helloAt });
  }
  if (hello !== '(answered)' && hello !== '(silence)') {
    const stateNow = runtime.get(sessionId);
    if (stateNow) stateNow.amd = lockHuman(stateNow.amd);
    await updateSession(sessionId, { amdDecision: 'human' });
  }
  if (looksLikeIvrOrAi(hello)) {
    await endCallForLimit(sessionId, 'ivr', 'Sorry to bother you. I will try another time. Goodbye.');
    return;
  }
  if (hello === '(answered)') await new Promise((resolve) => setTimeout(resolve, Math.max(config.agent.pauseMs, config.cadence.replyDelayMs || 400)));
  const fresh = await getSession(sessionId);
  if (!fresh || fresh.status === 'ended' || fresh.voicemailLeft || runtime.get(sessionId) !== state) return;
  const parsed = leadAsParsed(lead);
  const built = buildCallScript(parsed, config, new Date());
  const opening = session.conferenceName?.startsWith('occ-in-')
    ? inboundGreeting({ matched: Boolean(session.leadId), businessName: lead.businessName, websiteProblem: lead.websiteProblem })
    : built.opening;
  await speakOnCall(fresh, opening, config);
  await appendTranscript(sessionId, 'Agent', opening);
}

async function endCallForLimit(sessionId: string, outcome: string, reply: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || session.status === 'ended') return;
  const transferPhase = runtime.get(sessionId)?.transferPhase;
  if (outcome === 'max_duration' && (transferPhase === 'ringing' || transferPhase === 'connected')) return;
  const campaign = await getCampaign(session.campaignId);
  if (!campaign) return;
  const config = campaignConfig(campaign);
  await speakOnCall(session, reply, config);
  await appendTranscript(sessionId, 'Agent', reply);
  await updateSession(sessionId, { stage: 'ended', outcome });
  if (session.customerCallControlId) {
    setTimeout(() => {
      void telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId!)}/actions/hangup`, {}).catch(() => undefined);
    }, 2500);
  }
}

async function handleVoicemail(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || session.voicemailLeft) return;
  const state = runtime.get(sessionId);
  if (!state || state.amd.humanLocked || !shouldLeaveVoicemail(state.amd)) return;
  if (session.customerCallControlId) {
    await telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId)}/actions/playback_stop`, {}).catch(() => undefined);
  }
  const campaign = await getCampaign(session.campaignId);
  const lead = inboundLead(session, session.leadId ? await getLead(session.leadId) : null);
  if (!campaign) return;
  const config = campaignConfig(campaign);
  const parsed = leadAsParsed(lead);
  const built = buildCallScript(parsed, config, new Date());
  const message = renderCampaignTemplate(config.agent.voicemailTemplate, leadTemplateVars(parsed, config.agent, built.opening));
  await updateSession(sessionId, { status: 'voicemail', stage: 'voicemail', outcome: 'voicemail', voicemailLeft: true, amdDecision: 'machine' });
  if (state) {
    state.amd = { ...state.amd, voicemailLeft: true };
    state.waitingForHello = false;
    state.turnVersion = (state.turnVersion ?? 0) + 1;
    if (state.helloTimer) clearTimeout(state.helloTimer);
    if (state.turnTimer) clearTimeout(state.turnTimer);
  }
  await speakOnCall(session, message, config);
  await appendTranscript(sessionId, 'Agent', message);
  if (session.customerCallControlId) {
    setTimeout(() => {
      void telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId!)}/actions/hangup`, {}).catch(() => undefined);
    }, 12_000);
  }
  if (!session.testCall) await patchLead(lead.id, { callStatus: 'voicemail', outcome: 'voicemail' });
  await appendEvent(session.campaignId, 'voicemail', `Left a short voicemail for ${lead.businessName}.`, { callId: session.id, leadId: lead.id });
}

async function appendTranscript(sessionId: string, who: string, text: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) return;
  const transcript = `${session.transcript}\n${who}: ${text}`.trim();
  const stage = detectStage(text, session.stage as never);
  const sentiment = detectSentiment(text);
  await updateSession(sessionId, { transcript, stage, sentiment });
}

async function onTranscript(session: SessionRow, text: string, isFinal: boolean, speechAtMs: number, source: 'telnyx' | 'stream' = 'telnyx'): Promise<void> {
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
  if (config.agent.interruptionHandling !== 'barge_in' && !detectDncPhrase(text)
    && (state.speaking || (state.playbackEndedAtMs !== undefined && speechAtMs <= state.playbackEndedAtMs))) return;
  if (state.turnTimer) clearTimeout(state.turnTimer);
  const version = (state.turnVersion ?? 0) + 1;
  state.turnVersion = version;
  if (isFinal) state.pendingFinal = [state.pendingFinal, text].filter(Boolean).join(' ');
  if (state.waitingForHello) state.inboundVoiceAtMs = Date.now();
  if (state.speaking && config.agent.interruptionHandling === 'barge_in') await stopSpeaking(session);
  if (state.turnVersion !== version) return;
  // Partial speech invalidates the earlier final's timer; never answer a stale fragment.
  // Only a final transcript can initiate a new turn.
  if (!isFinal) {
    // Speculative start: if a streaming partial already reads as a complete sentence,
    // begin the LLM reply now so it is ready when end-of-speech is confirmed.
    if (source === 'stream' && danielAgent(config) && !state.waitingForHello && state.openingStarted
      && classifyTurnCompleteness(text) === 'complete'
      && !(state.brainPrefetch && state.brainPrefetch.text === text)) {
      state.brainPrefetch = { version, text, promise: prefetchBrainReply(session.id, text).catch(() => ({ reply: null, provider: 'none', latencyMs: 0, reason: 'error' })) };
    }
    return;
  }
  if (state.waitingForHello && (isMachineGreeting(text) || (state.amd.machineReported && !state.amd.humanLocked))) { state.pendingFinal = undefined; return; }
  if (state.waitingForHello && state.helloTimer) {
    clearTimeout(state.helloTimer);
    armHelloTimers(session.id, state, config);
  }
  const endpointMs = Math.max(config.agent.silenceEndpointMs, config.cadence.endpointSilenceMs || 800, 700);
  // Daniel receives a final transcript. Use one settling window instead of stacking two waits.
  const daniel = config.agent.agentId === 'RT01' && config.agent.spokenName === 'Daniel';
  // Daniel: semantic end-of-turn. cadence.minSilenceMs, cadence.endpointSilenceMs and
  // cadence.replyDelayMs are deliberately not used here, so they cannot add seconds.
  const delay = state.waitingForHello
    ? Math.min(1000, Math.max(500, config.agent.pauseMs))
    : daniel
      ? danielTurnDelayMs(state.pendingFinal || text, config.agent.silenceEndpointMs, source === 'stream')
      : endpointMs + (config.cadence.replyDelayMs || 400);
  // Start the LLM reply while the end-of-turn settle window runs, so it adds no delay.
  if (daniel && !state.waitingForHello && state.openingStarted && classifyTurnCompleteness(state.pendingFinal || text) !== 'hold') {
    const utterance = state.pendingFinal || text;
    if (!(state.brainPrefetch && state.brainPrefetch.text === utterance)) {
      state.brainPrefetch = { version, text: utterance, promise: prefetchBrainReply(session.id, utterance).catch(() => ({ reply: null, provider: 'none', latencyMs: 0, reason: 'error' })) };
    }
  }
  state.turnTimer = setTimeout(() => {
    void (async () => {
      if (runtime.get(session.id) !== state || state.turnVersion !== version || state.amd.voicemailLeft) return;
      const utterance = state.pendingFinal?.trim() || '';
      state.pendingFinal = undefined;
      if (!utterance) return;
      const fresh = await getSession(session.id);
      if (!fresh || fresh.status === 'ended' || fresh.stage === 'ended' || fresh.voicemailLeft || state.turnVersion !== version) return;
      if (state.waitingForHello) {
        // beginConversation owns the one-shot opener and records the real greeting.
        await beginConversation(session.id, utterance);
      } else if (state.openingStarted) {
        await processTranscriptTurn(fresh, utterance, config, version);
      }
    })().catch((error) => console.error('[campaign] turn failed:', error));
  }, delay);
}

function danielAgent(config: OutboundCampaignConfig): boolean {
  return config.agent.agentId === 'RT01' && config.agent.spokenName === 'Daniel';
}

function isDaniel(config: OutboundCampaignConfig): boolean {
  return config.agent.agentId === 'RT01' && config.agent.spokenName === 'Daniel';
}

function scriptedTurnFor(fresh: SessionRow, lead: LeadRow, text: string, config: OutboundCampaignConfig) {
  const answeredAtMs = runtime.get(fresh.id)?.answeredAtMs ?? (fresh.answeredAt ? fresh.answeredAt.getTime() : Date.now());
  return nextConversationTurn({
    transcript: fresh.transcript,
    lastUtterance: text,
    stage: fresh.stage as never,
    lead: leadAsParsed(lead),
    config,
    opening: buildCallScript(leadAsParsed(lead), config, new Date()).opening,
    at: new Date(),
    elapsedMs: Date.now() - answeredAtMs,
    introEmailSent: Boolean(lead.introEmailSentAt),
  });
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
  const parsed = leadAsParsed(lead);
  return generateBrainReply({
    transcript: fresh.transcript,
    lastUtterance: text,
    lead: parsed,
    scriptedReply,
    sellerName: config.agent.sellerName,
    spokenName: config.agent.spokenName,
    offerText: config.offer?.text,
  });
}

async function prefetchBrainReply(sessionId: string, utterance: string): Promise<BrainResult> {
  const session = await getSession(sessionId);
  if (!session) return { reply: null, provider: 'none', latencyMs: 0, reason: 'no_session' };
  const campaign = await getCampaign(session.campaignId);
  if (!campaign) return { reply: null, provider: 'none', latencyMs: 0, reason: 'no_campaign' };
  const config = campaignConfig(campaign);
  const lead = inboundLead(session, session.leadId ? await getLead(session.leadId) : null);
  const withUtterance = { ...session, transcript: `${session.transcript}\nThem: ${utterance}`.trim() };
  const scripted = scriptedTurnFor(withUtterance, lead, utterance, config);
  if (scriptedTurnIsLocked(scripted, utterance, config)) return { reply: null, provider: 'none', latencyMs: 0, reason: 'scripted_locked' };
  return brainReplyFor(withUtterance, lead, utterance, config, scripted.reply);
}

async function processTranscriptTurn(session: SessionRow, text: string, config: OutboundCampaignConfig, version: number): Promise<void> {
  const state = runtime.get(session.id);
  const lead = inboundLead(session, session.leadId ? await getLead(session.leadId) : null);
  if (!state || state.turnVersion !== version) return;
  state.amd = lockHuman(state.amd);
  await updateSession(session.id, { amdDecision: 'human' });
  await appendTranscript(session.id, 'Them', text);
  const fresh = await getSession(session.id);
  if (!fresh || fresh.status === 'ended' || fresh.stage === 'ended' || state.turnVersion !== version) return;
  const turn = scriptedTurnFor(fresh, lead, text, config);
  if (state.turnVersion !== version || runtime.get(session.id) !== state) return;
  let reply = turn.reply;
  let brainTransfer = false;
  if (isDaniel(config) && !scriptedTurnIsLocked(turn, text, config)) {
    const pre = state.brainPrefetch && (state.brainPrefetch.version === version || state.brainPrefetch.text === text.trim()) ? state.brainPrefetch.promise : null;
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
        ? "Sorry, I didn't catch that. Who should I ask for, and when's a good time to reach them?"
        : "Sorry, could you say that again?";
    }
    if (brain.reason) console.info(`[campaign] Daniel brain fallback (${brain.reason}) after ${brain.latencyMs} ms`);
  }
  if (await maybeStartLiveTransfer(fresh, lead, text, config, turn, brainTransfer, version)) return;
  await speakOnCall(fresh, reply, config);
  if (state.turnVersion !== version || runtime.get(session.id) !== state) return;
  await appendTranscript(session.id, 'Agent', reply);
  await updateSession(session.id, { stage: turn.stage, outcome: turn.outcome ?? fresh.outcome });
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
  if (turn.stage === 'dnc' && lead.phoneE164) {
    await addDnc(lead.phoneE164, text, 'spoken_opt_out', session.campaignId);
    if (!session.testCall) await patchLead(lead.id, { callStatus: 'dnc', outcome: 'dnc' });
    await appendEvent(session.campaignId, 'dnc', `${lead.businessName} asked not to be called. Number added to the internal DNC list.`, {
      callId: session.id,
      leadId: lead.id,
    });
  }
  if (turn.hangup && session.customerCallControlId) {
    setTimeout(() => {
      void telnyx('POST', `/calls/${encodeURIComponent(session.customerCallControlId!)}/actions/hangup`, {}).catch(() => undefined);
    }, 2500);
  }
}

// ── Automatic live transfer to Don (Matthew's phone) ─────────────────────────
// When a live prospect is interested, Daniel says a short handoff line in his
// own Cartesia voice, then Matthew's phone is rung into the call conference in
// barge mode. Daniel stays silent while it rings. If Matthew does not answer
// within ~25 s, Daniel apologizes, collects an email and callback time, and the
// call continues normally. At most one attempt per call. Kill switch:
// OUTBOUND_DANIEL_TRANSFER=off.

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
  const intent = detectTransferIntent({
    utterance: text,
    transcript: fresh.transcript,
    stage: turn.stage || fresh.stage,
    brainTransfer,
    scriptedLocked: scriptedTurnIsLocked(turn, text, config),
    voicemail: fresh.voicemailLeft || isMachineGreeting(text) || looksLikeIvrOrAi(text),
    testCall: fresh.testCall,
  });
  if (!intent.transfer) return false;
  state.transferAttempted = true;
  if (!claimOperator(fresh.id)) {
    await collectCallbackInstead(fresh, lead, config, 'don_on_another_call', TRANSFER_BUSY_LINE);
    return true;
  }
  state.transferPhase = 'handoff';
  await danielSays(fresh.id, TRANSFER_HANDOFF_LINE, config);
  await waitForPlaybackEnd(fresh.id, state, 9_000);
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
  await danielSays(sessionId, TRANSFER_NO_ANSWER_LINE, campaignConfig(campaign));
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
  const ended = await updateSession(session.id, {
    status: 'ended',
    endedAt,
    hangupCause: hangupCause ?? session.hangupCause,
    ringMs,
    durationMs,
    recordingUrl: recordingUrl ?? session.recordingUrl,
    summary: summarizeTranscript(session.transcript, session.voicemailLeft ? 'voicemail' : session.outcome),
    outcome: session.voicemailLeft ? 'voicemail' : session.outcome,
  });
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
  runtime.delete(session.id);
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
    const byState = leg?.sessionId && leg.role && leg.role !== 'customer' ? await getSession(leg.sessionId) : null;
    if (byState) {
      await handleOperatorLegEvent(byState, eventType, payload, callControlId);
      return;
    }
    if (eventType === 'call.initiated') await onInboundInitiated(payload, callControlId);
    return;
  }
  if (session.operatorCallControlId === callControlId && session.customerCallControlId !== callControlId) {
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
    live.amd = applyAmdEvent(live.amd, eventType, { result: String(payload.result ?? '') });
    runtime.set(session.id, live);
    const decision = amdDecisionLabel(live.amd);
    await updateSession(session.id, { amdResult: live.amd.lastResult || eventType, amdDecision: decision });
    await appendEvent(session.campaignId, 'amd', `AMD ${eventType}: ${live.amd.lastResult || 'no result'} → ${decision}.`, {
      callId: session.id,
      leadId: session.leadId,
      detail: { eventType, result: live.amd.lastResult, decision },
    });
    if (shouldLeaveVoicemail(live.amd)) await handleVoicemail(session.id);
    return;
  }
  if (eventType === 'call.playback.started' || eventType === 'call.speak.started' || eventType === 'call.playback.ended' || eventType === 'call.speak.ended') {
    const state = runtime.get(session.id);
    let token: string | undefined;
    try { token = JSON.parse(Buffer.from(String(payload.client_state ?? ''), 'base64').toString()).playbackToken; } catch { /* Older unrelated playback events carry no token. */ }
    if (!state || !token || state.playbackToken !== token) return;
    if (eventType.endsWith('.ended')) {
      state.speaking = false;
      state.playbackToken = undefined;
      const eventMs = Date.parse(String(data.occurred_at ?? payload.occurred_at ?? ''));
      if (Number.isFinite(eventMs)) state.playbackEndedAtMs = eventMs;
    }
    else if (!session.firstWordAt) {
      const eventMs = Date.parse(String(data.occurred_at ?? ''));
      const firstWordAt = Number.isFinite(eventMs) ? new Date(eventMs) : new Date();
      const latency = session.helloAt ? Math.max(0, firstWordAt.getTime() - session.helloAt.getTime()) : null;
      await updateSession(session.id, { firstWordAt, ...(latency !== null ? { helloToFirstWordMs: latency } : {}) });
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
      // Speak the handoff in the agent's own voice (Cartesia for Daniel), not Telnyx's generic voice.
      const campaign = await getCampaign(session.campaignId);
      if (campaign) await speakOnCall(session, 'Hold on a moment, I am bringing Don on the line.', campaignConfig(campaign));
    } catch {
      // Warm handoff line is best-effort.
    }
  }
  await joinLiveCall(sessionId, 'barge');
  await updateSession(sessionId, { stage: 'decision_maker' });
  await appendEvent(session.campaignId, 'takeover', 'Operator took over. The AI stopped speaking.', { callId: sessionId, leadId: session.leadId });
}

export function addListenClient(callId: string, send: (payload: string) => void): () => void {
  const set = listenClients.get(callId) ?? new Set();
  set.add(send);
  listenClients.set(callId, set);
  return () => {
    set.delete(send);
    if (set.size === 0) listenClients.delete(callId);
  };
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
  void getSessionByControlId(callControlId).then((session) => {
    const state = session ? runtime.get(session.id) : undefined;
    if (state?.waitingForHello) state.inboundVoiceAtMs = Date.now();
  }).catch(() => undefined);
}

/** Telnyx media websocket connected: keep the socket so speech can be written back. */
export function attachCampaignMedia(callControlId: string, socket: { readyState: number; send: (data: string) => void }): void {
  attachCampaignMediaSocket(callControlId, socket);
}

export function detachCampaignMedia(callControlId: string, socket: { readyState: number; send: (data: string) => void }): void {
  detachCampaignMediaSocket(callControlId, socket);
}

async function onStreamTranscript(callControlId: string, text: string, isFinal: boolean): Promise<void> {
  const session = await getSessionByControlId(callControlId);
  if (!session) return;
  const state = runtime.get(session.id);
  if (state) state.streamDriven = true;
  await onTranscript(session, text, isFinal, Date.now(), 'stream');
}

setStreamTranscriptHandlers({
  onPartial: (callControlId, text) => { void onStreamTranscript(callControlId, text, false).catch(() => undefined); },
  onFinal: (callControlId, text) => { void onStreamTranscript(callControlId, text, true).catch(() => undefined); },
  onSpeechStarted: (callControlId) => {
    void (async () => {
      const session = await getSessionByControlId(callControlId);
      const state = session ? runtime.get(session.id) : undefined;
      if (!session || !state) return;
      if (state.waitingForHello) state.inboundVoiceAtMs = Date.now();
      // Caller started talking again: cancel a pending reply, same as a partial transcript.
      if (state.speaking || !state.turnTimer) return;
      clearTimeout(state.turnTimer);
      state.turnVersion = (state.turnVersion ?? 0) + 1;
    })().catch(() => undefined);
  },
});

export function fanoutMedia(callControlId: string, payload: string): void {
  handleCampaignMediaMessage(callControlId, payload);
  noteInboundMediaEnergy(callControlId, payload);
  void getSessionByControlId(callControlId).then((session) => {
    if (!session) return;
    const listeners = listenClients.get(session.id);
    if (!listeners) return;
    for (const send of listeners) send(payload);
  });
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
    const leads = await nextDialableLeads(campaign.id, Math.max(slots, 20));
    let dialed = 0;
    for (const lead of leads) {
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
