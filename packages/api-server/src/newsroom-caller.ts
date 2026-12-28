// Dials newsroom calls through Telnyx and keeps track of them. The rules on who
// may be called are in core's newsroom-calls.ts and send-safeguard.ts; nothing
// here can dial past them. See docs/NEWSROOM_CALLS.md.
//
// Marcus and Hank get their own two Telnyx assistants for this, made only when
// the operator presses the setup button. The assistants that answer the live
// phone lines are never read, changed or used.

import {
  NEWSROOM_CALLERS,
  NEWSROOM_DEFAULT_VARIABLES,
  SendSafeguardError,
  activeNewsroomCallTo,
  assertSendAllowed,
  cancelQueuedNewsroomCalls,
  claimNewsroomCall,
  endNewsroomCall,
  expectedCallerFingerprint,
  getNewsroomCall,
  getSendSafeguard,
  isNewsroomCallBlock,
  listNewsroomCalls,
  loadNewsroomCallSettings,
  newsroomCallVariables,
  newsroomCallerFingerprint,
  newsroomCallsNeedingTranscript,
  newsroomGreeting,
  newsroomInstructions,
  newsroomStatusFromProvider,
  nextNewsroomCalls,
  noteNewsroomCampaign,
  overdueNewsroomCalls,
  publicSiteUrl,
  recordNewsroomOptOut,
  recordOutboundSendResult,
  runWithSendCaller,
  runningNewsroomCampaigns,
  saveNewsroomCallSettings,
  saveNewsroomTranscript,
  setNewsroomCampaignStatus,
  transcriptOptOut,
  updateNewsroomCall,
  type NewsroomCallRow,
  type NewsroomCallType,
  type NewsroomCallVariables,
  type NewsroomCallerId,
  type NewsroomCallerSetup,
  type NewsroomCampaignRow,
  type TranscriptLine,
} from '@workspace/core';

const API = 'https://api.telnyx.com/v2';
const MODEL = 'zai-org/GLM-5.3-Flash';
/** Shared Telnyx tool that lets the caller stay silent and keep listening. */
const LISTENING_TOOL = 'tool-eeeeb410-85f1-4c2c-8b31-0191c20770ed';
export const MACHINE_NOTE = 'A voicemail or a machine answered.';

type Json = Record<string, any>;

let fetchImpl: typeof fetch = (...args) => fetch(...args);
/** Tests put a stand-in here, so nothing reaches Telnyx. */
export function setNewsroomFetchForTests(replacement: typeof fetch | null): void {
  fetchImpl = replacement ?? ((...args) => fetch(...args));
  checkedCallers.clear();
}

class TelnyxError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function telnyx(method: 'GET' | 'POST' | 'PATCH', path: string, body?: Json, timeoutMs = 15_000): Promise<Json> {
  const key = process.env.TELNYX_API_KEY;
  if (!key) throw new TelnyxError(401, 'Telnyx is not connected to Apex.');
  const response = await fetchImpl(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await response.json().catch(() => ({})) as Json;
  if (!response.ok) {
    const detail = Array.isArray(json.errors) ? json.errors[0]?.detail ?? json.errors[0]?.title : null;
    throw new TelnyxError(response.status, `Telnyx said no (${response.status})${detail ? `: ${String(detail).slice(0, 200)}` : '.'}`);
  }
  return json;
}

/** Address Telnyx reports to, or null when Apex cannot check who is calling it. */
function hookUrl(path: string, query: Record<string, string> = {}): string | null {
  const key = process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET;
  return key ? `${publicSiteUrl()}/api/newsroom-calls/${path}?${new URLSearchParams({ ...query, key })}` : null;
}

// ─── Setup ────────────────────────────────────────────────────────────────────

const assistantName = (caller: NewsroomCallerId): string => `Newsroom calls: ${NEWSROOM_CALLERS[caller].name}`;

export function newsroomAssistantConfig(caller: NewsroomCallerId, urls: { variables: string; stop: string }): Json {
  return {
    name: assistantName(caller),
    description: 'Made by Apex for newsroom calls. Change it in Apex, not here: a changed copy stops dialing.',
    model: MODEL,
    greeting: newsroomGreeting(caller),
    instructions: newsroomInstructions(caller),
    enabled_features: ['telephony'],
    dynamic_variables: { ...NEWSROOM_DEFAULT_VARIABLES },
    dynamic_variables_webhook_url: urls.variables,
    dynamic_variables_webhook_timeout_ms: 5000,
    voice_settings: { voice: NEWSROOM_CALLERS[caller].voice, voice_speed: 1 },
    transcription: {
      model: 'deepgram/flux',
      language: 'en',
      settings: { eot_threshold: 0.7, eot_timeout_ms: 4000, eager_eot_threshold: 0.7 },
    },
    telephony_settings: {
      time_limit_secs: 900,
      user_idle_timeout_secs: 60,
      voicemail_detection: { on_voicemail_detected: { action: 'stop_assistant' } },
      recording_settings: { enabled: true, channels: 'dual', format: 'mp3' },
    },
    privacy_settings: { data_retention: true },
    tool_ids: [LISTENING_TOOL],
    tools: [
      { type: 'hangup', hangup: { description: 'End the call after saying goodbye, or at once when a rule says to hang up.' } },
      {
        type: 'webhook',
        webhook: {
          name: 'do_not_call',
          description: 'Use at once when the person asks, in any words, not to be called again.',
          url: urls.stop,
          method: 'POST',
          body_parameters: {
            type: 'object',
            properties: {
              call_id: { type: 'string', description: 'Always exactly: {{call_id}}' },
              their_words: { type: 'string', description: 'What they said, word for word.' },
            },
            required: ['call_id', 'their_words'],
          },
        },
      },
    ],
  };
}

const unwrap = (body: Json): Json => (body.data && !Array.isArray(body.data) ? body.data : body);

/**
 * Make or refresh one newsroom caller. Runs only from the operator's setup
 * button. Pressing it twice updates the same assistant instead of adding one.
 */
export async function setupNewsroomCaller(caller: NewsroomCallerId, fromNumber: string): Promise<NewsroomCallerSetup> {
  const variables = hookUrl('variables');
  const stop = hookUrl('stop');
  if (!variables || !stop) throw new Error('Set the Telnyx assistant webhook key on the server first.');
  const owned = await telnyx('GET', `/phone_numbers?${new URLSearchParams({ 'filter[phone_number]': fromNumber })}`);
  if (!(owned.data as Json[] | undefined)?.some((row) => row.phone_number === fromNumber && row.status === 'active')) {
    throw new Error('That number is not an active number on your Telnyx account.');
  }
  const config = newsroomAssistantConfig(caller, { variables, stop });
  const saved = (await loadNewsroomCallSettings()).callers[caller]?.assistantId;
  // Without a saved id, look for one an earlier, half-finished setup left behind.
  const existing = saved ?? ((await telnyx('GET', '/ai/assistants')).data as Json[] | undefined)
    ?.find((row) => row.name === assistantName(caller))?.id as string | undefined;
  const written = unwrap(existing
    ? await telnyx('POST', `/ai/assistants/${encodeURIComponent(existing)}`, config, 30_000)
    : await telnyx('POST', '/ai/assistants', config, 30_000));
  const assistantId = String(written.id ?? existing ?? '');
  const live = unwrap(await telnyx('GET', `/ai/assistants/${encodeURIComponent(assistantId)}`));
  const texmlAppId = String(live.telephony_settings?.default_texml_app_id ?? '');
  if (!assistantId || !texmlAppId) throw new Error('Telnyx did not finish setting up this caller. Press setup again.');
  const app = unwrap(await telnyx('GET', `/texml_applications/${encodeURIComponent(texmlAppId)}`));
  if (!app.outbound?.outbound_voice_profile_id) throw new Error('This caller has no outbound voice profile on Telnyx yet, so it cannot dial.');
  checkedCallers.delete(caller);
  const setup = { assistantId, texmlAppId, fromNumber };
  await saveNewsroomCallSettings({ callers: { [caller]: setup } });
  return setup;
}

// Checked at most every five minutes, so a long list does not ask every time.
const checkedCallers = new Map<NewsroomCallerId, number>();

/** The assistant on Telnyx still says what this code says, opening and rules included. */
async function assertCallerUnchanged(caller: NewsroomCallerId, setup: NewsroomCallerSetup): Promise<void> {
  if ((checkedCallers.get(caller) ?? 0) > Date.now() - 5 * 60_000) return;
  const live = unwrap(await telnyx('GET', `/ai/assistants/${encodeURIComponent(setup.assistantId)}`));
  const found = newsroomCallerFingerprint({ greeting: live.greeting, instructions: live.instructions, voice: live.voice_settings?.voice });
  if (found !== expectedCallerFingerprint(caller)) {
    throw new Error(`${NEWSROOM_CALLERS[caller].name}'s caller on Telnyx no longer matches Apex. Press setup again before calling.`);
  }
  checkedCallers.set(caller, Date.now());
}

// ─── One call ─────────────────────────────────────────────────────────────────

export type PlacedCall =
  | { placed: true }
  /** Nothing was dialed. `retry` is true when it may go out later as it stands. */
  | { placed: false; reason: string; message: string; retry: boolean };

function variablesFor(call: NewsroomCallRow, fromNumber: string): NewsroomCallVariables {
  return newsroomCallVariables({
    id: call.id,
    callType: call.callType as NewsroomCallType,
    personName: call.personName,
    opening: call.opening,
    brief: call.brief,
    callbackNumber: fromNumber,
  });
}

/** Place one call that is already on a cleared send job. Never dials twice. */
export async function placeNewsroomCall(callId: string): Promise<PlacedCall> {
  const queued = await getNewsroomCall(callId);
  const caller = queued?.caller as NewsroomCallerId;
  const setup = queued ? (await loadNewsroomCallSettings()).callers[caller] : undefined;
  if (!queued?.sendJobId || !setup) {
    return { placed: false, reason: 'not_set_up', message: 'This caller is not set up yet.', retry: true };
  }
  const status = hookUrl('status', { call: callId });
  const conversation = hookUrl('conversation', { call: callId });
  if (!status || !conversation) {
    return { placed: false, reason: 'not_set_up', message: 'Set the Telnyx assistant webhook key on the server first.', retry: true };
  }
  const claim = await claimNewsroomCall(callId);
  if (!claim.ok) return { placed: false, reason: claim.reason, message: claim.message, retry: claim.reason !== 'not_queued' };
  const { call } = claim;
  const putBack = async (reason: string, message: string, notBefore: Date | null = null): Promise<PlacedCall> => {
    await updateNewsroomCall(callId, { status: 'queued', costCents: 0, note: message, notBefore });
    return { placed: false, reason, message, retry: true };
  };

  let recipientId: string;
  try {
    await assertCallerUnchanged(caller, setup);
  } catch (error) {
    return putBack('caller_check', error instanceof Error ? error.message : 'The caller could not be checked.');
  }
  try {
    recipientId = (await assertSendAllowed(call.sendJobId!, call.phoneE164, 'phone')).id;
  } catch (error) {
    const reason = error instanceof SendSafeguardError ? error.reason : 'safeguard_error';
    const message = error instanceof Error ? error.message : 'The send safeguard could not be checked.';
    if (reason === 'outside_calling_hours') return putBack(reason, message, new Date(Date.now() + 15 * 60_000));
    if (isNewsroomCallBlock(reason) || ['recipient_not_found', 'already_sending', 'job_not_found', 'voided'].includes(reason)) {
      await endNewsroomCall(callId, { status: 'blocked', note: message });
      return { placed: false, reason, message, retry: false };
    }
    if (reason === 'stopped') {
      await endNewsroomCall(callId, { status: 'cancelled', note: message });
      return { placed: false, reason, message, retry: false };
    }
    return putBack(reason, message);
  }

  // From here on the phone may ring. Anything unclear is written down as
  // unknown and never dialed again.
  await updateNewsroomCall(callId, { dialedAt: new Date() });
  const unknown = async (): Promise<PlacedCall> => {
    const message = 'Telnyx did not confirm this call. It may have gone out, so it will not be tried again.';
    await updateNewsroomCall(callId, { note: message });
    return { placed: false, reason: 'unknown', message, retry: false };
  };
  let result: Json;
  try {
    result = await telnyx('POST', `/texml/ai_calls/${encodeURIComponent(setup.texmlAppId)}`, {
      To: call.phoneE164,
      From: setup.fromNumber,
      AIAssistantId: setup.assistantId,
      AIAssistantDynamicVariables: variablesFor(call, setup.fromNumber),
      StatusCallback: status,
      StatusCallbackEvent: 'answered completed no-answer busy canceled failed',
      ConversationCallback: conversation,
      MachineDetection: 'Enable',
      DetectionMode: 'Premium',
      AsyncAmd: true,
      AsyncAmdStatusCallback: status,
      Record: true,
      RecordingChannels: 'dual',
      Timeout: 30,
      TimeLimit: call.maxMinutes * 60,
    });
  } catch (error) {
    if (!(error instanceof TelnyxError) || error.status === 408 || error.status >= 500) return unknown();
    await recordOutboundSendResult(call.sendJobId!, recipientId, 'failed', null);
    await endNewsroomCall(callId, { status: 'failed', note: error.message });
    return { placed: false, reason: 'provider', message: error.message, retry: false };
  }
  const data = unwrap(result);
  const providerCallId = String(data.call_sid ?? data.CallSid ?? data.sid ?? '') || null;
  await updateNewsroomCall(callId, {
    providerCallId,
    ...(data.account_sid ? { providerAccountId: String(data.account_sid) } : {}),
  });
  await recordOutboundSendResult(call.sendJobId!, recipientId, 'sent', providerCallId)
    .catch((error) => console.error('[newsroom-calls] send record failed', error instanceof Error ? error.message : 'error'));
  return { placed: true };
}

/** End a call that is running now. */
export async function hangUpNewsroomCall(call: NewsroomCallRow): Promise<boolean> {
  if (!call.providerCallId || !call.providerAccountId) return false;
  await telnyx('POST', `/texml/Accounts/${encodeURIComponent(call.providerAccountId)}/Calls/${encodeURIComponent(call.providerCallId)}`, { Status: 'completed' });
  return true;
}

// ─── What Telnyx reports back ─────────────────────────────────────────────────

export async function handleNewsroomVariables(body: Json): Promise<{ dynamic_variables: NewsroomCallVariables }> {
  const payload = (body.data?.payload ?? body.payload ?? body) as Json;
  const call = await activeNewsroomCallTo(String(payload.telnyx_end_user_target ?? ''), payload.assistant_id ? String(payload.assistant_id) : null);
  const from = call ? (await loadNewsroomCallSettings()).callers[call.caller as NewsroomCallerId]?.fromNumber : null;
  return { dynamic_variables: call && from ? variablesFor(call, from) : { ...NEWSROOM_DEFAULT_VARIABLES } };
}

export async function handleNewsroomStatus(callId: string, body: Json): Promise<void> {
  const call = await getNewsroomCall(callId);
  if (!call) return;
  const sid = body.CallSid ? String(body.CallSid) : null;
  const account = body.AccountSid ? String(body.AccountSid) : null;
  if ((sid && !call.providerCallId) || (account && !call.providerAccountId)) {
    await updateNewsroomCall(callId, {
      providerCallId: call.providerCallId ?? sid,
      providerAccountId: call.providerAccountId ?? account,
    });
  }
  const status = newsroomStatusFromProvider(body.CallStatus, body.AnsweredBy);
  if (!status) return;
  const running = call.status === 'dialing' || call.status === 'talking';
  if (status === 'talking' || (status === 'machine' && String(body.CallStatus).toLowerCase() !== 'completed')) {
    if (!running) return;
    await updateNewsroomCall(callId, {
      status: 'talking',
      answeredAt: call.answeredAt ?? new Date(),
      ...(status === 'machine' ? { note: MACHINE_NOTE } : {}),
    });
    if (status === 'machine') {
      await hangUpNewsroomCall({ ...call, providerCallId: call.providerCallId ?? sid, providerAccountId: call.providerAccountId ?? account })
        .catch(() => console.warn('[newsroom-calls] could not hang up on a machine; the assistant stops by itself'));
    }
    return;
  }
  const reported = Number(body.CallDuration ?? body.Duration);
  const seconds = Number.isFinite(reported) && reported >= 0
    ? Math.round(reported)
    : call.answeredAt ? Math.max(1, Math.round((Date.now() - call.answeredAt.getTime()) / 1000)) : 0;
  const machine = status === 'machine' || (status === 'done' && call.note === MACHINE_NOTE);
  await endNewsroomCall(callId, {
    status: machine ? 'machine' : status === 'done' && seconds === 0 ? 'no_answer' : status,
    seconds: status === 'no_answer' ? 0 : seconds,
    note: machine ? MACHINE_NOTE : null,
  });
}

export async function handleNewsroomConversation(callId: string, body: Json): Promise<void> {
  const payload = (body.data?.payload ?? body.payload ?? body) as Json;
  const conversationId = payload.conversation_id ?? payload.ConversationId ?? payload.ConversationSid;
  if (typeof conversationId === 'string' && conversationId && await getNewsroomCall(callId)) {
    await updateNewsroomCall(callId, { conversationId });
  }
}

/** The caller's do_not_call tool. The transcript is read for the same thing afterwards. */
export async function handleNewsroomStop(body: Json): Promise<boolean> {
  const args = (body.arguments && typeof body.arguments === 'object' ? body.arguments : body) as Json;
  const id = String(args.call_id ?? '');
  const call = /^[0-9a-f-]{36}$/i.test(id) ? await getNewsroomCall(id) : null;
  if (!call) return false;
  await recordNewsroomOptOut(call, String(args.their_words ?? 'stop'));
  return true;
}

async function readTranscript(call: NewsroomCallRow): Promise<void> {
  const setup = (await loadNewsroomCallSettings()).callers[call.caller as NewsroomCallerId];
  let conversationId = call.conversationId;
  if (!conversationId && setup && call.dialedAt) {
    const found = await telnyx('GET', `/ai/conversations?${new URLSearchParams({
      'metadata->assistant_id': `eq.${setup.assistantId}`,
      'metadata->telnyx_end_user_target': `eq.${call.phoneE164}`,
      created_at: `gte.${call.dialedAt.toISOString()}`,
      order: 'created_at.asc',
      limit: '1',
    })}`);
    conversationId = (found.data as Json[] | undefined)?.[0]?.id ?? null;
  }
  if (!conversationId) {
    await saveNewsroomTranscript(call.id, { transcript: null });
    return;
  }
  const messages: Json[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const body = await telnyx('GET', `/ai/conversations/${encodeURIComponent(conversationId)}/messages?${new URLSearchParams({ 'page[size]': '100', 'page[number]': String(page) })}`);
    messages.push(...((body.data as Json[] | undefined) ?? []));
    if (page >= Number(body.meta?.total_pages ?? 1)) break;
  }
  const at = (row: Json): number => Date.parse(row.sent_at ?? row.created_at ?? '') || 0;
  const transcript: TranscriptLine[] = messages
    .filter((row) => (row.role === 'user' || row.role === 'assistant') && typeof row.text === 'string' && row.text.trim())
    .sort((a, b) => at(a) - at(b))
    .map((row) => ({ who: row.role === 'user' ? 'person' as const : 'caller' as const, text: String(row.text).trim() }));
  const insights = await telnyx('GET', `/ai/conversations/${encodeURIComponent(conversationId)}/conversations-insights`).catch(() => ({} as Json));
  const summary = ((insights.data as Json[] | undefined) ?? [])
    .flatMap((row) => (row.conversation_insights as Json[] | undefined) ?? [])
    .map((row) => (typeof row.result === 'string' ? row.result.trim() : ''))
    .find(Boolean) ?? null;
  await saveNewsroomTranscript(call.id, { transcript: transcript.length > 0 ? transcript : null, summary, conversationId });
  const words = call.note === MACHINE_NOTE ? null : transcriptOptOut(transcript);
  if (words) await recordNewsroomOptOut(call, words);
}

// ─── Campaigns ────────────────────────────────────────────────────────────────

/** Stop a campaign for good: nobody else on it gets called. */
export async function stopNewsroomCampaign(campaign: NewsroomCampaignRow, note: string): Promise<number> {
  await setNewsroomCampaignStatus(campaign.id, ['ready', 'running', 'paused'], 'stopped', note);
  const cancelled = await cancelQueuedNewsroomCalls(campaign.id);
  if (campaign.sendJobId) {
    const engine = await getSendSafeguard();
    await engine.stopCampaign(newsroomCampaignKey(campaign.id));
  }
  return cancelled;
}

export const newsroomCampaignKey = (campaignId: string): string => `newsroom-calls:${campaignId}`;

async function workCampaign(campaign: NewsroomCampaignRow): Promise<void> {
  const engine = await getSendSafeguard();
  const job = campaign.sendJobId ? (await engine.describe(campaign.sendJobId)).job : null;
  if (!job || job.status === 'stopped' || job.status === 'voided') {
    await stopNewsroomCampaign(campaign, 'Stopped in Pending sends.');
    return;
  }
  const rows = await listNewsroomCalls({ campaignId: campaign.id, limit: 1000 });
  if (!rows.some((row) => ['queued', 'dialing', 'talking'].includes(row.status))) {
    await setNewsroomCampaignStatus(campaign.id, ['running'], 'done');
    return;
  }
  const lastThree = rows.filter((row) => row.dialedAt && row.endedAt).slice(0, 3);
  if (lastThree.length === 3 && lastThree.every((row) => row.status === 'failed')) {
    await setNewsroomCampaignStatus(campaign.id, ['running'], 'paused', `The last three calls failed. ${lastThree[0]!.note ?? ''}`.trim());
    return;
  }
  for (const call of await nextNewsroomCalls(campaign.id, campaign.atOnce)) {
    const result = await placeNewsroomCall(call.id);
    if (result.placed && campaign.statusNote) await noteNewsroomCampaign(campaign.id, null);
    if (result.placed || !result.retry || result.reason === 'outside_calling_hours') continue;
    if (result.reason === 'at_once') return;
    if (result.reason === 'day_cap') {
      await noteNewsroomCampaign(campaign.id, `${result.message} It goes on when there is room again.`);
      return;
    }
    await setNewsroomCampaignStatus(campaign.id, ['running'], 'paused', result.message);
    return;
  }
}

/** One round of work: late endings, transcripts, then the next calls. */
export async function runNewsroomCallsOnce(): Promise<void> {
  await runWithSendCaller('background-job', async () => {
    for (const call of await overdueNewsroomCalls()) {
      await endNewsroomCall(call.id, {
        status: 'unknown', keepCost: true, note: call.note ?? 'We never heard how this call ended. It will not be tried again.',
      });
    }
    for (const call of await newsroomCallsNeedingTranscript()) {
      await readTranscript(call).catch(async (error) => {
        console.warn('[newsroom-calls] transcript not read', error instanceof Error ? error.message : 'error');
        await saveNewsroomTranscript(call.id, { transcript: null });
      });
    }
    for (const campaign of await runningNewsroomCampaigns()) {
      await workCampaign(campaign).catch((error) => console.error('[newsroom-calls] campaign round failed', error instanceof Error ? error.message : 'error'));
    }
  });
}

/** Starts the rounds. With no caller set up and no campaign running, it does nothing. */
export function startNewsroomCallRunner(everyMs = 5_000): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    runNewsroomCallsOnce()
      .catch((error) => console.error('[newsroom-calls] round failed', error instanceof Error ? error.message : 'error'))
      .finally(() => { busy = false; });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
