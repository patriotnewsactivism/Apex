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
      playToken: 0, playQueue: [], playTimer: null, playCarry: Buffer.alloc(0), playing: false, onPlayEnd: null,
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

const FRAME_BYTES = 160; // 20 ms of 8 kHz mu-law

function sendFrame(s: StreamSession, frame: Buffer): void {
  if (!s.socket || s.socket.readyState !== 1) return;
  s.socket.send(JSON.stringify({ event: 'media', media: { payload: frame.toString('base64') } }));
}

function pump(s: StreamSession, token: number): void {
  if (s.playToken !== token) return;
  let buf = s.playCarry;
  while (buf.length < FRAME_BYTES && s.playQueue.length) buf = Buffer.concat([buf, s.playQueue.shift() as Buffer]);
  if (buf.length >= FRAME_BYTES) {
    sendFrame(s, buf.subarray(0, FRAME_BYTES));
    s.playCarry = buf.subarray(FRAME_BYTES);
  } else {
    s.playCarry = buf;
  }
}

export function stopStreamPlayback(callControlId: string | null | undefined): void {
  if (!callControlId) return;
  const s = sessions.get(callControlId);
  if (!s) return;
  s.playToken += 1;
  if (s.playTimer) clearInterval(s.playTimer);
  s.playTimer = null;
  s.playQueue = [];
  s.playCarry = Buffer.alloc(0);
  s.playing = false;
  s.onPlayEnd = null;
  if (s.socket && s.socket.readyState === 1) {
    try { s.socket.send(JSON.stringify({ event: 'clear' })); } catch { /* ignore */ }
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
 * Resolves true once playback has started (first audio sent), false if streaming failed
 * before any audio was sent (caller should fall back to playback_start).
 */
export function speakViaStream(callControlId: string, opts: StreamSpeakOptions): Promise<boolean> {
  const s = sessions.get(callControlId);
  if (!s || !streamPlaybackReady(callControlId)) return Promise.resolve(false);
  stopStreamPlayback(callControlId);
  const token = ++s.playToken;
  s.playing = true;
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
        pump(s, token);
        const drained = s.playQueue.length === 0 && s.playCarry.length === 0;
        if (generationDone && drained) {
          if (s.playTimer) clearInterval(s.playTimer);
          s.playTimer = null;
          s.playing = false;
          const end = s.onPlayEnd;
          s.onPlayEnd = null;
          end?.();
        } else if (generationDone && s.playQueue.length === 0 && s.playCarry.length > 0) {
          // Last partial frame: pad with mu-law silence and send it.
          sendFrame(s, Buffer.concat([s.playCarry, Buffer.alloc(FRAME_BYTES - s.playCarry.length, 0xff)]));
          s.playCarry = Buffer.alloc(0);
        } else if (!generationDone && drained && s.playCarry.length > 0) {
          // Underrun: pad the tail of a partial frame with mu-law silence.
          sendFrame(s, Buffer.concat([s.playCarry, Buffer.alloc(FRAME_BYTES - s.playCarry.length, 0xff)]));
          s.playCarry = Buffer.alloc(0);
        }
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
        s.playQueue.push(Buffer.from(msg.data, 'base64'));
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
