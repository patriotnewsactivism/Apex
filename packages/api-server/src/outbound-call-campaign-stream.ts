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

// Uses the global WebSocket available in Node 22+ (production runs Node 22).
const WS_OPEN = 1;

type MediaSocket = {
  readyState: number;
  send: (data: string) => void;
};

export interface StreamTranscriptHandlers {
  onPartial: (callControlId: string, text: string) => void;
  onFinal: (callControlId: string, text: string) => void;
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
  lastVoiceAtMs: number;
  speechActive: boolean;
  keepAlive: ReturnType<typeof setInterval> | null;
  playToken: number;
  playQueue: Buffer[];
  playTimer: ReturnType<typeof setInterval> | null;
  playCarry: Buffer;
  playing: boolean;
  onPlayEnd: (() => void) | null;
  lastLinearSample: number;
  utteranceFadedIn: boolean;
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
      pendingAudio: [], segments: [], interim: '', lastVoiceAtMs: 0, speechActive: false, keepAlive: null,
      playToken: 0, playQueue: [], playTimer: null, playCarry: Buffer.alloc(0), playing: false, onPlayEnd: null, lastLinearSample: 0, utteranceFadedIn: false,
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
  const endpointing = Number(process.env.OUTBOUND_STREAM_ENDPOINTING_MS) || 300;
  const params = new URLSearchParams({
    model: process.env.OUTBOUND_STREAM_STT_MODEL || 'nova-3',
    encoding: 'mulaw',
    sample_rate: '8000',
    channels: '1',
    interim_results: 'true',
    endpointing: String(endpointing),
    utterance_end_ms: '1000',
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
    console.warn(`[campaign] Deepgram stream ${reason} for ${s.callControlId}; falling back to Telnyx transcription.`);
  };
  ws.addEventListener('close', (ev) => fail(`closed (${ev.code}${ev.reason ? ': ' + ev.reason : ''})`));
  ws.addEventListener('error', () => fail('error'));
}

function flushUtterance(s: StreamSession): void {
  const text = [...s.segments, s.interim].join(' ').replace(/\s+/g, ' ').trim();
  s.segments = [];
  s.interim = '';
  s.speechActive = false;
  if (text) handlers?.onFinal(s.callControlId, text);
}

export function handleDeepgramMessage(s: Pick<StreamSession, 'callControlId' | 'segments' | 'interim' | 'speechActive' | 'lastVoiceAtMs'> & Partial<StreamSession>, msg: Record<string, unknown>): void {
  const full = s as StreamSession;
  if (msg.type === 'SpeechStarted') {
    full.speechActive = true;
    handlers?.onSpeechStarted(full.callControlId);
    return;
  }
  if (msg.type === 'UtteranceEnd') {
    if (full.segments.length || full.interim) flushUtterance(full);
    return;
  }
  if (msg.type !== 'Results') return;
  const channel = msg.channel as { alternatives?: Array<{ transcript?: string }> } | undefined;
  const transcript = String(channel?.alternatives?.[0]?.transcript ?? '').trim();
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
  if (speechFinal && (full.segments.length || full.interim)) flushUtterance(full);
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
  sessions.delete(callControlId);
}

// ── Playback into the Telnyx bidirectional stream ──────────────────────────

const FRAME_BYTES = 160; // 20 ms of 8 kHz mu-law (1 byte per sample, never splits s16le)
const FADE_SAMPLES = 64; // 8 ms fade-in / fade-out at 8 kHz (within 5-10 ms target)
const JOIN_RAMP_SAMPLES = 16; // 2 ms smoothing ramp if chunk boundary jumps > 2000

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
    // find highest set bit
  }
  const mantissa = (pcm >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

/** Apply a linear fade-in (default 8 ms at 8 kHz) to a mu-law buffer in place. */
export function applyMulawFadeIn(buf: Buffer, fadeSamples = FADE_SAMPLES): Buffer {
  const out = Buffer.from(buf);
  const n = Math.min(fadeSamples, out.length);
  for (let i = 0; i < n; i++) {
    const gain = i / n;
    out[i] = linearToMulaw(mulawToLinear(out[i]!) * gain);
  }
  return out;
}

/** Apply a linear fade-out (default 8 ms at 8 kHz) to the tail of a mu-law buffer. */
export function applyMulawFadeOut(buf: Buffer, fadeSamples = FADE_SAMPLES): Buffer {
  const out = Buffer.from(buf);
  const n = Math.min(fadeSamples, out.length);
  const start = out.length - n;
  for (let i = 0; i < n; i++) {
    const gain = (n - 1 - i) / n;
    out[start + i] = linearToMulaw(mulawToLinear(out[start + i]!) * gain);
  }
  return out;
}

/**
 * Smooth a streaming chunk boundary when the step between prevLastSample and
 * nextChunk[0] would cause an audible click (> 2000 in 16-bit PCM).
 */
export function smoothMulawChunkJoin(prevLastSample: number, nextChunk: Buffer, rampSamples = JOIN_RAMP_SAMPLES): Buffer {
  if (!nextChunk.length) return nextChunk;
  const firstSample = mulawToLinear(nextChunk[0]!);
  if (Math.abs(firstSample - prevLastSample) <= 2000) return nextChunk;
  const out = Buffer.from(nextChunk);
  const n = Math.min(rampSamples, out.length);
  for (let i = 0; i < n; i++) {
    const t = (i + 1) / (n + 1);
    const target = mulawToLinear(out[i]!);
    const blended = prevLastSample * (1 - t) + target * t;
    out[i] = linearToMulaw(blended);
  }
  return out;
}

function makeFadeToSilenceFrame(startSample: number, fadeSamples = FADE_SAMPLES): Buffer {
  const frame = Buffer.alloc(FRAME_BYTES, 0xff);
  const n = Math.min(fadeSamples, FRAME_BYTES);
  for (let i = 0; i < n; i++) {
    const gain = (n - 1 - i) / n;
    frame[i] = linearToMulaw(startSample * gain);
  }
  return frame;
}

function sendFrame(s: StreamSession, frame: Buffer): void {
  if (!s.socket || s.socket.readyState !== 1) return;
  if (frame.length > 0) s.lastLinearSample = mulawToLinear(frame[frame.length - 1]!);
  s.socket.send(JSON.stringify({ event: 'media', media: { payload: frame.toString('base64') } }));
}

function pump(s: StreamSession, token: number, generationDone: boolean): void {
  if (s.playToken !== token) return;
  let buf = s.playCarry;
  while (buf.length < FRAME_BYTES && s.playQueue.length) {
    const next = s.playQueue.shift() as Buffer;
    const prev = buf.length > 0 ? mulawToLinear(buf[buf.length - 1]!) : s.lastLinearSample;
    const smoothed = smoothMulawChunkJoin(prev, next);
    buf = Buffer.concat([buf, smoothed]);
  }
  if (buf.length >= FRAME_BYTES) {
    let frame = buf.subarray(0, FRAME_BYTES);
    const rest = buf.subarray(FRAME_BYTES);
    // If this is the very last full frame of the utterance, fade out its tail.
    if (generationDone && s.playQueue.length === 0 && rest.length === 0) {
      frame = applyMulawFadeOut(frame);
    }
    sendFrame(s, frame);
    s.playCarry = rest;
  } else {
    s.playCarry = buf;
  }
}

export function stopStreamPlayback(callControlId: string | null | undefined): void {
  if (!callControlId) return;
  const s = sessions.get(callControlId);
  if (!s) return;
  const wasPlaying = s.playing;
  const lastSample = s.lastLinearSample;
  s.playToken += 1;
  if (s.playTimer) clearInterval(s.playTimer);
  s.playTimer = null;
  s.playQueue = [];
  s.playCarry = Buffer.alloc(0);
  s.playing = false;
  s.onPlayEnd = null;
  s.lastLinearSample = 0;
  s.utteranceFadedIn = false;
  if (s.socket && s.socket.readyState === 1) {
    try {
      // Short 8 ms fade-out before clearing on barge-in to prevent a hard click.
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
  isCancelled?: () => boolean;
}

/**
 * Generate speech over the Cartesia websocket and play it into the call as chunks arrive.
 * Requests native 8 kHz pcm_mulaw (no resampling), applies an 8 ms fade-in/fade-out,
 * smooths chunk boundaries, and never injects hard silence mid-utterance on underrun.
 */
export function speakViaStream(callControlId: string, opts: StreamSpeakOptions): Promise<boolean> {
  const s = sessions.get(callControlId);
  if (!s || !streamPlaybackReady(callControlId)) return Promise.resolve(false);
  stopStreamPlayback(callControlId);
  const token = ++s.playToken;
  s.playing = true;
  s.lastLinearSample = 0;
  s.utteranceFadedIn = false;
  return new Promise<boolean>((resolve) => {
    let started = false;
    let generationDone = false;
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    let ws: globalThis.WebSocket;
    try {
      ws = new WebSocket(`wss://api.cartesia.ai/tts/websocket?api_key=${encodeURIComponent(process.env.CARTESIA_API_KEY as string)}&cartesia_version=${encodeURIComponent(opts.cartesiaVersion)}`);
    } catch {
      s.playing = false;
      finish(false);
      return;
    }
    const startPump = () => {
      if (s.playTimer) clearInterval(s.playTimer);
      s.playTimer = setInterval(() => {
        if (s.playToken !== token) return;
        pump(s, token, generationDone);
        const drained = s.playQueue.length === 0 && s.playCarry.length === 0;
        if (generationDone && drained) {
          if (s.playTimer) clearInterval(s.playTimer);
          s.playTimer = null;
          s.playing = false;
          s.lastLinearSample = 0;
          const end = s.onPlayEnd;
          s.onPlayEnd = null;
          end?.();
        } else if (generationDone && s.playQueue.length === 0 && s.playCarry.length > 0) {
          // Last partial frame: apply fade-out before padding with mu-law silence (0xff).
          const faded = applyMulawFadeOut(s.playCarry);
          sendFrame(s, Buffer.concat([faded, Buffer.alloc(FRAME_BYTES - faded.length, 0xff)]));
          s.playCarry = Buffer.alloc(0);
          s.lastLinearSample = 0;
        }
        // On mid-utterance underrun (!generationDone && playCarry < FRAME_BYTES), hold playCarry
        // instead of padding with hard 0xff silence so we never introduce a mid-word click.
      }, 20);
    };
    s.onPlayEnd = () => opts.onEnd?.();
    const firstAudioTimeout = setTimeout(() => {
      if (!started) {
        try { ws.close(); } catch { /* ignore */ }
        if (s.playToken === token) s.playing = false;
        finish(false);
      }
    }, 1500);
    ws.addEventListener('open', () => {
      if (s.playToken !== token || opts.isCancelled?.()) {
        try { ws.close(); } catch { /* ignore */ }
        finish(started);
        return;
      }
      ws.send(JSON.stringify({
        model_id: opts.modelId,
        transcript: opts.text.slice(0, 1500),
        voice: { mode: 'id', id: opts.voiceId },
        language: 'en',
        context_id: `apex-${token}-${Date.now()}`,
        output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
        generation_config: {
          speed: opts.speed,
          volume: opts.volume,
          ...(opts.emotion ? { emotion: opts.emotion } : {}),
        },
      }));
    });
    ws.addEventListener('message', (raw) => {
      if (s.playToken !== token || opts.isCancelled?.()) {
        try { ws.close(); } catch { /* ignore */ }
        finish(started);
        return;
      }
      let msg: { type?: string; data?: string };
      try { msg = JSON.parse((typeof raw.data === 'string' ? raw.data : Buffer.from(raw.data as ArrayBuffer).toString())); } catch { return; }
      if (msg.type === 'chunk' && msg.data) {
        let chunk: Buffer = Buffer.from(msg.data, 'base64');
        if (!s.utteranceFadedIn && chunk.length > 0) {
          chunk = applyMulawFadeIn(chunk);
          s.utteranceFadedIn = true;
        }
        s.playQueue.push(chunk);
        if (!started) {
          started = true;
          clearTimeout(firstAudioTimeout);
          startPump();
          opts.onFirstAudio?.();
          finish(true);
        }
      } else if (msg.type === 'done') {
        generationDone = true;
        if (!started) {
          clearTimeout(firstAudioTimeout);
          s.playing = false;
          finish(false);
        }
        try { ws.close(); } catch { /* ignore */ }
      } else if (msg.type === 'error') {
        generationDone = true;
        if (!started) {
          clearTimeout(firstAudioTimeout);
          s.playing = false;
          finish(false);
        }
        try { ws.close(); } catch { /* ignore */ }
      }
    });
    ws.addEventListener('error', () => {
      if (!started) {
        clearTimeout(firstAudioTimeout);
        if (s.playToken === token) s.playing = false;
        finish(false);
      } else {
        generationDone = true;
      }
    });
    ws.addEventListener('close', () => {
      if (started) generationDone = true;
      else {
        clearTimeout(firstAudioTimeout);
        finish(false);
      }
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
