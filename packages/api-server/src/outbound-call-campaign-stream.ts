// Low-latency audio path for Daniel's outbound campaign calls.
//
// Telnyx already opens a media websocket to APEX for listen-in. When streaming
// is enabled (DEEPGRAM_API_KEY present and OUTBOUND_DANIEL_STREAMING !== 'off'):
//  - streaming_start asks for a bidirectional PCMU stream;
//  - the caller's inbound audio is forwarded to Deepgram live (nova-3),
//    whose endpointing reports end of speech about 0.3-0.7 s after the caller
//    stops, versus about 1.6-2.6 s for Telnyx transcription finals;
//  - Daniel's replies are generated over the Cartesia websocket and written
//    back into the call as they arrive, so playback starts on the first chunk.
// Telnyx transcription and playback_start stay as the fallback.

import { classifyTurnCompleteness } from './outbound-call-campaign-brain.js';

// Uses the global WebSocket available in Node 22+ (production runs Node 22).
const WS_OPEN = 1;

export interface StreamPlayStopInfo {
  completed: boolean;
  sentMs: number;
  receivedMs: number;
  playedRatio: number;
}

type MediaSocket = {
  readyState: number;
  send: (data: string) => void;
};

export interface StreamTranscriptHandlers {
  onPartial: (callControlId: string, text: string) => void;
  onFinal: (callControlId: string, text: string, confidence?: number) => void;
  onSpeechStarted: (callControlId: string) => void;
}

type StreamSession = {
  callControlId: string;
  socket: MediaSocket | null;
  bidirectional: boolean;
  deepgram: globalThis.WebSocket | null;
  deepgramReady: boolean;
  deepgramFailed: boolean;
  pendingAudio: Buffer[];
  segments: string[];
  interim: string;
  lastConfidence?: number;
  lastVoiceAtMs: number;
  speechActive: boolean;
  keepAlive: ReturnType<typeof setInterval> | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  playToken: number;
  playQueue: Buffer[];
  playTimer: ReturnType<typeof setTimeout> | null;
  playCarry: Buffer;
  playing: boolean;
  onPlayEnd: (() => void) | null;
  onPlayStop: ((info: StreamPlayStopInfo) => void) | null;
  playReceivedBytes: number;
  playSentBytes: number;
  lastLinearSample: number;
  utteranceFadedIn: boolean;
  nextFrameAtMs: number;
  ttsWs: globalThis.WebSocket | null;
  ttsConnecting: Promise<globalThis.WebSocket | null> | null;
  ttsContextId: string | null;
  ttsSink: ((msg: { type?: string; data?: string; context_id?: string }) => void) | null;
  ttsClosed: ((ws: globalThis.WebSocket) => void) | null;

};

const sessions = new Map<string, StreamSession>();
let handlers: StreamTranscriptHandlers | null = null;

export function setStreamTranscriptHandlers(next: StreamTranscriptHandlers | null): void {
  handlers = next;
}

export function streamingConfigured(): boolean {
  return process.env.OUTBOUND_DANIEL_STREAMING !== 'off' && Boolean(process.env.DEEPGRAM_API_KEY);
}

export function streamingTtsConfigured(): boolean {
  return process.env.OUTBOUND_DANIEL_STREAMING_TTS !== 'off' && Boolean(process.env.CARTESIA_API_KEY);
}

function getOrCreate(callControlId: string): StreamSession {
  let s = sessions.get(callControlId);
  if (!s) {
    s = {
      callControlId, socket: null, bidirectional: false, deepgram: null, deepgramReady: false, deepgramFailed: false,
      pendingAudio: [], segments: [], interim: '', lastVoiceAtMs: 0, speechActive: false, keepAlive: null, flushTimer: null,
      playToken: 0, playQueue: [], playTimer: null, playCarry: Buffer.alloc(0), playing: false, onPlayEnd: null, onPlayStop: null, playReceivedBytes: 0, playSentBytes: 0, lastLinearSample: 0, utteranceFadedIn: false, nextFrameAtMs: 0,
      ttsWs: null, ttsConnecting: null, ttsContextId: null, ttsSink: null, ttsClosed: null,

    };
    sessions.set(callControlId, s);
  }
  return s;
}

export function markBidirectional(callControlId: string): void {
  getOrCreate(callControlId).bidirectional = true;
}

/** True when Deepgram is connected and driving this call's turns. */
export function streamSttActive(callControlId: string | null | undefined): boolean {
  if (!callControlId) return false;
  const s = sessions.get(callControlId);
  return Boolean(s && s.deepgramReady && !s.deepgramFailed);
}

/** True when replies can be written straight into the call's media stream. */
export function streamPlaybackReady(callControlId: string | null | undefined): boolean {
  if (!callControlId || !streamingTtsConfigured()) return false;
  const s = sessions.get(callControlId);
  return Boolean(s && s.bidirectional && s.socket && s.socket.readyState === 1);
}

export function streamSpeechActive(callControlId: string | null | undefined): boolean {
  if (!callControlId) return false;
  return Boolean(sessions.get(callControlId)?.speechActive);
}

function deepgramUrl(): string {
  const endpointing = Number(process.env.OUTBOUND_STREAM_ENDPOINTING_MS) || 380;
  // Deepgram rejects utterance_end_ms below 1000 (handshake fails, socket closes 1006,
  // and every call falls back to slow Telnyx transcription). Clamp to its minimum.
  const utteranceEnd = Math.max(1000, Number(process.env.OUTBOUND_STREAM_UTTERANCE_END_MS) || 1000);
  const params = new URLSearchParams({
    model: process.env.OUTBOUND_STREAM_STT_MODEL || 'nova-3',
    encoding: 'mulaw',
    sample_rate: '8000',
    channels: '1',
    interim_results: 'true',
    endpointing: String(endpointing),
    utterance_end_ms: String(utteranceEnd),
    vad_events: 'true',
    smart_format: 'true',
    language: 'en-US',
  });
  return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
}

function connectDeepgram(s: StreamSession): void {
  if (s.deepgram || s.deepgramFailed || !streamingConfigured()) return;
  let ws: globalThis.WebSocket;
  try {
    ws = new WebSocket(deepgramUrl(), ['token', process.env.DEEPGRAM_API_KEY as string]);
  } catch {
    s.deepgramFailed = true;
    return;
  }
  s.deepgram = ws;
  ws.addEventListener('open', () => {
    if (s.deepgram !== ws) return;
    s.deepgramReady = true;
    for (const chunk of s.pendingAudio) ws.send(chunk);
    s.pendingAudio = [];
    s.keepAlive = setInterval(() => {
      if (ws.readyState === WS_OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
    }, 5000);
    s.keepAlive.unref?.();
  });
  ws.addEventListener('message', (raw) => {
    if (s.deepgram !== ws) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse((typeof raw.data === 'string' ? raw.data : Buffer.from(raw.data as ArrayBuffer).toString())) as Record<string, unknown>; } catch { return; }
    handleDeepgramMessage(s, msg);
  });
  const fail = (reason: string) => {
    if (s.deepgram !== ws) return;
    s.deepgramReady = false;
    s.deepgramFailed = true;
    if (s.keepAlive) clearInterval(s.keepAlive);
  if (s.flushTimer) { clearTimeout(s.flushTimer); s.flushTimer = null; }
    console.warn(`[campaign] Deepgram stream ${reason} for ${s.callControlId}; falling back to Telnyx transcription.`);
  };
  ws.addEventListener('close', (ev) => fail(`closed (${ev.code}${ev.reason ? ': ' + ev.reason : ''})`));
  ws.addEventListener('error', () => fail('error'));
}

function flushUtterance(s: StreamSession): void {
  if (s.flushTimer) { clearTimeout(s.flushTimer); s.flushTimer = null; }
  const text = [...s.segments, s.interim].join(' ').replace(/\s+/g, ' ').trim();
  const confidence = s.lastConfidence;
  s.segments = [];
  s.interim = '';
  s.lastConfidence = undefined;
  s.speechActive = false;
  if (text) handlers?.onFinal(s.callControlId, text, confidence);
}

export function handleDeepgramMessage(s: Pick<StreamSession, 'callControlId' | 'segments' | 'interim' | 'speechActive' | 'lastVoiceAtMs'> & Partial<StreamSession>, msg: Record<string, unknown>): void {
  const full = s as StreamSession;
  if (msg.type === 'SpeechStarted') {
    if (full.flushTimer) { clearTimeout(full.flushTimer); full.flushTimer = null; }
    full.speechActive = true;
    handlers?.onSpeechStarted(full.callControlId);
    return;
  }
  if (msg.type === 'UtteranceEnd') {
    if (full.segments.length || full.interim) flushUtterance(full);
    return;
  }
  if (msg.type !== 'Results') return;
  const channel = msg.channel as { alternatives?: Array<{ transcript?: string; confidence?: number }> } | undefined;
  const alt = channel?.alternatives?.[0];
  const transcript = String(alt?.transcript ?? '').trim();
  if (typeof alt?.confidence === 'number' && Number.isFinite(alt.confidence)) {
    full.lastConfidence = alt.confidence;
  }
  const isFinal = Boolean(msg.is_final);
  const speechFinal = Boolean(msg.speech_final);
  if (transcript) {
    full.speechActive = true;
    if (isFinal) {
      full.segments.push(transcript);
      full.interim = '';
    } else {
      full.interim = transcript;
    }
    const current = [...full.segments, full.interim].join(' ').trim();
    if (!speechFinal && current) handlers?.onPartial(full.callControlId, current);
  }
  if (speechFinal && (full.segments.length || full.interim)) {
    flushUtterance(full);
  } else if (isFinal && full.segments.length) {
    // Deepgram sometimes emits is_final without speech_final and waits 1000 ms for UtteranceEnd.
    // Flush complete sentences quickly (100 ms) while holding longer on trailing incomplete words.
    const pending = [...full.segments, full.interim].join(' ').trim();
    const kind = classifyTurnCompleteness(pending);
    const flushMs = kind === 'complete' ? 100 : kind === 'hold' ? 450 : 380;
    if (full.flushTimer) clearTimeout(full.flushTimer);
    full.flushTimer = setTimeout(() => {
      full.flushTimer = null;
      if (full.segments.length || full.interim) flushUtterance(full);
    }, flushMs);
  } else if (transcript) {
    // Safety flush: a SpeechStarted between segments clears flushTimer, and if only
    // interims follow the caller's words used to sit un-flushed until the 1 s
    // UtteranceEnd (or never). Debounce 500 ms so buffered speech always reaches Daniel.
    if (full.flushTimer) clearTimeout(full.flushTimer);
    full.flushTimer = setTimeout(() => {
      full.flushTimer = null;
      if (full.segments.length || full.interim) flushUtterance(full);
    }, 500);
  }
}

/** Called for every Telnyx media websocket message. */
export function handleCampaignMediaMessage(callControlId: string, payload: string): void {
  const s = sessions.get(callControlId);
  if (!s || !streamingConfigured()) return;
  let msg: { event?: string; media?: { track?: string; payload?: string } };
  try { msg = JSON.parse(payload); } catch { return; }
  if (msg.event !== 'media' || !msg.media?.payload) return;
  const track = msg.media.track;
  if (track && track !== 'inbound' && track !== 'inbound_track') return;
  connectDeepgram(s);
  if (s.deepgramFailed) return;
  const audio = Buffer.from(msg.media.payload, 'base64');
  if (s.deepgramReady && s.deepgram && s.deepgram.readyState === WS_OPEN) s.deepgram.send(audio);
  else if (s.pendingAudio.length < 250) s.pendingAudio.push(audio);
}

export function attachCampaignMediaSocket(callControlId: string, socket: MediaSocket): void {
  const s = getOrCreate(callControlId);
  s.socket = socket;
}

export function detachCampaignMediaSocket(callControlId: string, socket: MediaSocket): void {
  const s = sessions.get(callControlId);
  if (s && s.socket === socket) s.socket = null;
}

export function closeCampaignStream(callControlId: string | null | undefined): void {
  if (!callControlId) return;
  const s = sessions.get(callControlId);
  if (!s) return;
  stopStreamPlayback(callControlId);
  if (s.keepAlive) clearInterval(s.keepAlive);
  const dg = s.deepgram;
  s.deepgram = null;
  try { if (dg && dg.readyState === WS_OPEN) dg.send(JSON.stringify({ type: 'CloseStream' })); dg?.close(); } catch { /* ignore */ }
  const tts = s.ttsWs;
  s.ttsWs = null;
  s.ttsSink = null;
  s.ttsClosed = null;
  s.ttsContextId = null;
  try { tts?.close(); } catch { /* ignore */ }
  sessions.delete(callControlId);
}

// ── Playback into the Telnyx bidirectional stream ──────────────────────────

const FRAME_BYTES = 160; // 20 ms of 8 kHz mu-law (1 byte/sample)
const FRAME_MS = 20;
const PREBUFFER_BYTES = FRAME_BYTES; // 20 ms: start playing on the very first TTS chunk
const INITIAL_PRIME_FRAMES = 2; // 40 ms initial cushion in Telnyx's RTP playout buffer
const MAX_CATCHUP_FRAMES = 3; // cap burst after event-loop pause
const FADE_SAMPLES = 64; // 8 ms fade-in / fade-out at 8 kHz
const JOIN_RAMP_SAMPLES = 16; // 2 ms smoothing ramp on chunk boundary jumps > 2000


/** Decode ITU-T G.711 mu-law byte to signed 16-bit linear PCM. */
export function mulawToLinear(byte: number): number {
  const u = ~byte & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const magnitude = (((mantissa << 3) + 0x84) << exponent) - 0x84;
  return sign ? -magnitude : magnitude;
}

/** Encode signed 16-bit linear PCM sample to ITU-T G.711 mu-law byte. */
export function linearToMulaw(sample: number): number {
  const BIAS = 0x84;
  const CLIP = 32635;
  let pcm = Math.max(-32768, Math.min(32767, Math.round(sample)));
  const sign = pcm < 0 ? 0x80 : 0;
  if (pcm < 0) pcm = -pcm;
  if (pcm > CLIP) pcm = CLIP;
  pcm += BIAS;
  let exponent = 7;
  for (let expMask = 0x4000; (pcm & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // highest set bit

  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}


export function applyMulawFadeIn(buf: Buffer, fadeSamples = FADE_SAMPLES): Buffer {
  const out = Buffer.from(buf);
  const n = Math.min(fadeSamples, out.length);
  for (let i = 0; i < n; i++) {
    out[i] = linearToMulaw(mulawToLinear(out[i]!) * (i / n));

  }
  return out;
}


export function applyMulawFadeOut(buf: Buffer, fadeSamples = FADE_SAMPLES): Buffer {
  const out = Buffer.from(buf);
  const n = Math.min(fadeSamples, out.length);
  const start = out.length - n;
  for (let i = 0; i < n; i++) {
    out[start + i] = linearToMulaw(mulawToLinear(out[start + i]!) * ((n - 1 - i) / n));

  }
  return out;
}


export function smoothMulawChunkJoin(prevLastSample: number, nextChunk: Buffer, rampSamples = JOIN_RAMP_SAMPLES): Buffer {
  if (!nextChunk.length) return nextChunk;
  const firstSample = mulawToLinear(nextChunk[0]!);
  if (Math.abs(firstSample - prevLastSample) <= 2000) return nextChunk;
  const out = Buffer.from(nextChunk);
  const n = Math.min(rampSamples, out.length);
  for (let i = 0; i < n; i++) {
    const t = (i + 1) / (n + 1);
    out[i] = linearToMulaw(prevLastSample * (1 - t) + mulawToLinear(out[i]!) * t);

  }
  return out;
}

/**
 * Pure drift-compensated RTP pacer step: computes how many 20 ms frames are due
 * at `nowMs` relative to `nextFrameAtMs`, advancing `nextFrameAtMs` by exact
 * 20 ms increments so average rate stays exactly 50.000 fps (8000 Hz) with 0 drift.
 */
export function computePacerFramesDue(
  nowMs: number,
  nextFrameAtMs: number,
  frameMs = FRAME_MS,
  maxCatchup = MAX_CATCHUP_FRAMES,
): { due: number; nextFrameAtMs: number; delayMs: number } {
  if (nowMs < nextFrameAtMs) {
    return { due: 0, nextFrameAtMs, delayMs: Math.max(1, Math.round(nextFrameAtMs - nowMs)) };
  }
  const behind = Math.floor((nowMs - nextFrameAtMs) / frameMs) + 1;
  const due = Math.min(maxCatchup, behind);
  // If we fell far behind (e.g. > 200 ms stall), resync clock so we don't burst endlessly
  const next = behind > maxCatchup * 3 ? nowMs + frameMs : nextFrameAtMs + due * frameMs;
  return { due, nextFrameAtMs: next, delayMs: Math.max(1, Math.round(next - nowMs)) };
}


function makeFadeToSilenceFrame(startSample: number, fadeSamples = FADE_SAMPLES): Buffer {
  const frame = Buffer.alloc(FRAME_BYTES, 0xff);
  const n = Math.min(fadeSamples, FRAME_BYTES);
  for (let i = 0; i < n; i++) {
    frame[i] = linearToMulaw(startSample * ((n - 1 - i) / n));
  }
  return frame;
}

function queuedBytes(s: StreamSession): number {
  let n = s.playCarry.length;
  for (const b of s.playQueue) n += b.length;
  return n;
}


function sendFrame(s: StreamSession, frame: Buffer): void {
  if (!s.socket || s.socket.readyState !== 1) return;
  if (frame.length > 0) s.lastLinearSample = mulawToLinear(frame[frame.length - 1]!);
  s.socket.send(JSON.stringify({ event: 'media', media: { payload: frame.toString('base64') } }));
}

function pumpOneFrame(s: StreamSession, token: number, generationDone: boolean): boolean {
  if (s.playToken !== token) return false;

  let buf = s.playCarry;
  while (buf.length < FRAME_BYTES && s.playQueue.length) {
    const next = s.playQueue.shift() as Buffer;
    const prev = buf.length > 0 ? mulawToLinear(buf[buf.length - 1]!) : s.lastLinearSample;
    buf = Buffer.concat([buf, smoothMulawChunkJoin(prev, next)]);

  }
  if (buf.length >= FRAME_BYTES) {
    let frame = buf.subarray(0, FRAME_BYTES);
    const rest = buf.subarray(FRAME_BYTES);
    if (generationDone && s.playQueue.length === 0 && rest.length === 0) {
      frame = applyMulawFadeOut(frame);
    }
    sendFrame(s, frame);
    s.playSentBytes += frame.length;
    s.playCarry = rest;
    return true;
  }
  s.playCarry = buf;
  if (generationDone && s.playQueue.length === 0 && s.playCarry.length > 0) {
    const faded = applyMulawFadeOut(s.playCarry);
    sendFrame(s, Buffer.concat([faded, Buffer.alloc(FRAME_BYTES - faded.length, 0xff)]));
    s.playSentBytes += faded.length;
    s.playCarry = Buffer.alloc(0);
    s.lastLinearSample = 0;
    return true;
  }
  return false;
}

export function stopStreamPlayback(callControlId: string | null | undefined): void {
  if (!callControlId) return;
  const s = sessions.get(callControlId);
  if (!s) return;
  const wasPlaying = s.playing;
  const lastSample = s.lastLinearSample;
  s.playToken += 1;
  if (s.ttsContextId && s.ttsWs && s.ttsWs.readyState === WS_OPEN) {
    try { s.ttsWs.send(JSON.stringify({ context_id: s.ttsContextId, cancel: true })); } catch { /* ignore */ }
  }
  s.ttsContextId = null;
  s.ttsSink = null;
  if (s.playTimer) clearTimeout(s.playTimer);
  s.playTimer = null;
  s.playQueue = [];
  s.playCarry = Buffer.alloc(0);
  const stopCb = wasPlaying ? s.onPlayStop : null;
  const sentMs = Math.round(s.playSentBytes / 8);
  const receivedMs = Math.round(s.playReceivedBytes / 8);
  const playedRatio = s.playReceivedBytes > 0 ? Math.min(1, s.playSentBytes / s.playReceivedBytes) : 0;
  s.playing = false;
  s.onPlayEnd = null;
  s.onPlayStop = null;
  s.playReceivedBytes = 0;
  s.playSentBytes = 0;
  s.lastLinearSample = 0;
  if (stopCb) {
    console.warn(`[campaign] stream playback interrupted for ${callControlId} (sentMs=${sentMs}, receivedMs=${receivedMs}, ratio=${playedRatio.toFixed(2)})`);
    stopCb({ completed: false, sentMs, receivedMs, playedRatio });
  }
  s.utteranceFadedIn = false;
  s.nextFrameAtMs = 0;
  if (s.socket && s.socket.readyState === 1) {
    try {

      if (wasPlaying && Math.abs(lastSample) > 256) {
        sendFrame(s, makeFadeToSilenceFrame(lastSample));
      }
      s.socket.send(JSON.stringify({ event: 'clear' }));
    } catch { /* ignore */ }
  }
}

export interface StreamSpeakOptions {
  text: string;
  voiceId: string;
  modelId: string;
  speed: number;
  volume: number;
  emotion?: string;
  cartesiaVersion: string;
  onFirstAudio?: () => void;
  onEnd?: () => void;
  onStop?: (info: StreamPlayStopInfo) => void;
  isCancelled?: () => boolean;
}

/**
 * Generate speech over Cartesia WS and pace 20 ms 8 kHz mu-law frames into Telnyx
 * using a 100 ms pre-buffer + drift-compensated monotonic clock (0 cumulative drift).

 */
type CartesiaMsg = { type?: string; data?: string; context_id?: string };

function openCartesiaSocket(version: string): Promise<globalThis.WebSocket | null> {
  return new Promise((resolve) => {
    let ws: globalThis.WebSocket;
    try {
      ws = new WebSocket(`wss://api.cartesia.ai/tts/websocket?api_key=${encodeURIComponent(process.env.CARTESIA_API_KEY as string)}&cartesia_version=${encodeURIComponent(version)}`);
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      resolve(null);
    }, 2500);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function bindCartesiaSocket(s: StreamSession, ws: globalThis.WebSocket): void {
  ws.addEventListener('message', (raw) => {
    if (s.ttsWs !== ws) return;
    let msg: CartesiaMsg;
    try { msg = JSON.parse((typeof raw.data === 'string' ? raw.data : Buffer.from(raw.data as ArrayBuffer).toString())) as CartesiaMsg; } catch { return; }
    if (msg.context_id && s.ttsContextId && msg.context_id !== s.ttsContextId) return;
    s.ttsSink?.(msg);
  });
  const dropped = () => {
    if (s.ttsWs === ws) s.ttsWs = null;
    s.ttsClosed?.(ws);
  };
  ws.addEventListener('close', dropped);
  ws.addEventListener('error', dropped);
}

async function ensureCartesiaSocket(s: StreamSession, version: string): Promise<globalThis.WebSocket | null> {
  if (s.ttsWs && s.ttsWs.readyState === WS_OPEN) return s.ttsWs;
  if (s.ttsConnecting) return s.ttsConnecting;
  s.ttsConnecting = openCartesiaSocket(version).then((ws) => {
    s.ttsConnecting = null;
    if (!ws) return null;
    s.ttsWs = ws;
    bindCartesiaSocket(s, ws);
    return ws;
  });
  return s.ttsConnecting;
}

/** Open the per-call Cartesia websocket before the opener so the first utterance skips the handshake. */
export function prewarmCartesiaTts(callControlId: string | null | undefined, cartesiaVersion: string): void {
  if (!callControlId || !streamingTtsConfigured()) return;
  const s = getOrCreate(callControlId);
  void ensureCartesiaSocket(s, cartesiaVersion).catch(() => undefined);
}

export function speakViaStream(callControlId: string, opts: StreamSpeakOptions): Promise<boolean> {
  const s = sessions.get(callControlId);
  if (!s || !streamPlaybackReady(callControlId)) return Promise.resolve(false);
  stopStreamPlayback(callControlId);
  const token = ++s.playToken;
  s.playing = true;
  s.playReceivedBytes = 0;
  s.playSentBytes = 0;
  s.lastLinearSample = 0;
  s.utteranceFadedIn = false;
  return new Promise<boolean>((resolve) => {
    let started = false;
    let pacerStarted = false;
    let generationDone = false;
    let settled = false;
    let retried = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    const contextId = `apex-${token}-${Date.now()}`;
    s.ttsContextId = contextId;

    const tick = () => {
      if (s.playToken !== token) return;
      const now = performance.now();
      const step = computePacerFramesDue(now, s.nextFrameAtMs);
      s.nextFrameAtMs = step.nextFrameAtMs;
      for (let i = 0; i < step.due; i++) {
        if (!pumpOneFrame(s, token, generationDone)) break;
      }
      const drained = s.playQueue.length === 0 && s.playCarry.length === 0;
      if (generationDone && drained) {
        s.playTimer = null;
        s.playing = false;
        s.lastLinearSample = 0;
        const sentMs = Math.round(s.playSentBytes / 8);
        const receivedMs = Math.round(s.playReceivedBytes / 8);
        const end = s.onPlayEnd;
        const stopCb = s.onPlayStop;
        s.onPlayEnd = null;
        s.onPlayStop = null;
        stopCb?.({ completed: true, sentMs, receivedMs, playedRatio: 1 });
        end?.();
        return;
      }
      s.playTimer = setTimeout(tick, step.delayMs);
    };
    const maybeStartPacer = () => {
      if (pacerStarted || s.playToken !== token) return;
      if (!generationDone && queuedBytes(s) < PREBUFFER_BYTES) return;
      pacerStarted = true;
      for (let i = 0; i < INITIAL_PRIME_FRAMES; i++) {
        if (!pumpOneFrame(s, token, generationDone)) break;
      }
      s.nextFrameAtMs = performance.now() + FRAME_MS;
      s.playTimer = setTimeout(tick, FRAME_MS);
    };
    s.onPlayEnd = () => opts.onEnd?.();
    s.onPlayStop = (info) => opts.onStop?.(info);

    const request = {
      model_id: opts.modelId,
      transcript: opts.text.slice(0, 1500),
      voice: { mode: 'id', id: opts.voiceId },
      language: 'en',
      context_id: contextId,
      output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
      generation_config: {
        speed: opts.speed,
        volume: opts.volume,
        ...(opts.emotion ? { emotion: opts.emotion } : {}),
      },
    };

    const firstAudioTimeout = setTimeout(() => {
      if (!started) {
        if (s.playToken === token) s.playing = false;
        finish(false);
      }
    }, 1800);

    const failBeforeStart = () => {
      if (started) {
        generationDone = true;
        maybeStartPacer();
        return;
      }
      clearTimeout(firstAudioTimeout);
      if (s.playToken === token) s.playing = false;
      finish(false);
    };

    const attach = (ws: globalThis.WebSocket) => {
      if (s.playToken !== token || opts.isCancelled?.()) {
        finish(started);
        return;
      }
      s.ttsSink = (msg) => {
        if (s.playToken !== token || opts.isCancelled?.()) return;
        if (msg.type === 'chunk' && msg.data) {
          let chunk: Buffer = Buffer.from(msg.data, 'base64');
          if (!s.utteranceFadedIn && chunk.length > 0) {
            chunk = applyMulawFadeIn(chunk);
            s.utteranceFadedIn = true;
          }
          s.playReceivedBytes += chunk.length;
          s.playQueue.push(chunk);
          if (!started) {
            if (!s.socket || s.socket.readyState !== 1) {
              failBeforeStart();
              return;
            }
            started = true;
            clearTimeout(firstAudioTimeout);
            opts.onFirstAudio?.();
            finish(true);
          }
          maybeStartPacer();
        } else if (msg.type === 'done' || msg.type === 'error') {
          if (msg.type === 'error') {
            console.warn(`[campaign] Cartesia TTS error for ${callControlId}:`, msg);
          }
          generationDone = true;
          maybeStartPacer();
          if (!started) failBeforeStart();
        }
      };
      s.ttsClosed = (closed) => {
        if (closed !== ws) return;
        if (!started && !retried && s.playToken === token && !opts.isCancelled?.()) {
          retried = true;
          void ensureCartesiaSocket(s, opts.cartesiaVersion).then((next) => {
            if (!next) { failBeforeStart(); return; }
            attach(next);
          });
          return;
        }
        if (started) {
          if (!generationDone) {
            console.warn(`[campaign] Cartesia TTS socket closed mid-utterance for ${callControlId} (sentMs=${Math.round(s.playSentBytes / 8)}, receivedMs=${Math.round(s.playReceivedBytes / 8)})`);
          }
          generationDone = true;
          maybeStartPacer();
        } else {
          failBeforeStart();
        }
      };
      try {
        ws.send(JSON.stringify(request));
      } catch {
        failBeforeStart();
      }
    };

    void ensureCartesiaSocket(s, opts.cartesiaVersion).then((ws) => {
      if (!ws) { failBeforeStart(); return; }
      attach(ws);
    });
  });
}

export function streamIsPlaying(callControlId: string | null | undefined): boolean {
  if (!callControlId) return false;
  return Boolean(sessions.get(callControlId)?.playing);
}

/** Test helper. */
export function resetStreamsForTests(): void {
  for (const id of [...sessions.keys()]) closeCampaignStream(id);
  sessions.clear();
}
