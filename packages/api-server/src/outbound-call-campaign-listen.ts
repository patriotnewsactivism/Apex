// Smooth, low-bandwidth browser listen-in audio mixer & batcher.
//
// Telnyx streams outbound calls with `both_tracks` as separate 20 ms (160-byte)
// 8 kHz mu-law JSON+base64 frames (~100 messages/sec per call). Forwarding raw
// frames straight to the browser after an async DB lookup per packet caused
// out-of-order jitter, overlapping unmixed tracks, and 100/sec main-thread
// AudioBuffer allocations.
//
// This module:
//  1. Caches callControlId -> callId in memory (zero per-packet DB queries,
//     and zero work at all when no browser listener is attached).
//  2. Decodes inbound + outbound 8 kHz mu-law tracks, mixes them to a single
//     8 kHz mono stream with Int16 clamping, and emits compact 60 ms (480-byte)
//     binary mu-law WebSocket frames (~16.7 frames/sec, 8 KB/s, no JSON/base64).
//  3. Does NOT touch the Telnyx phone-call audio path.

export const LISTEN_SAMPLE_RATE = 8000;
export const LISTEN_CHUNK_MS = 60;
export const LISTEN_CHUNK_SAMPLES = (LISTEN_SAMPLE_RATE * LISTEN_CHUNK_MS) / 1000; // 480 samples
export const LISTEN_MAX_TRACK_SAMPLES = LISTEN_CHUNK_SAMPLES * 4; // 240 ms cap per track

export type ListenTrack = 'inbound' | 'outbound';
export type ListenClientSend = (data: Buffer | string) => void;

export interface ListenStreamConfigMessage {
  type: 'config';
  codec: 'pcmu';
  sampleRate: number;
  channels: 1;
  chunkMs: number;
}

// Precomputed ITU-T G.711 mu-law -> signed 16-bit linear PCM lookup table.
const MULAW_TO_LINEAR = new Int16Array(256);
for (let i = 0; i < 256; i += 1) {
  const u = ~i & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const magnitude = (((mantissa << 3) + 0x84) << exponent) - 0x84;
  MULAW_TO_LINEAR[i] = sign ? -magnitude : magnitude;
}

/** Decode a single ITU-T G.711 mu-law byte to signed 16-bit linear PCM. */
export function mulawByteToLinear(byte: number): number {
  return MULAW_TO_LINEAR[byte & 0xff]!;
}

/** Encode a signed 16-bit linear PCM sample to ITU-T G.711 mu-law. */
export function linearToMulawByte(sample: number): number {
  const BIAS = 0x84;
  const CLIP = 32635;
  let sign = 0;
  let s = sample;
  if (s < 0) {
    sign = 0x80;
    s = -s;
  }
  if (s > CLIP) s = CLIP;
  s += BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (s & expMask) === 0 && exponent > 0; exponent -= 1, expMask >>= 1) {
    // find highest set bit
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** Simple bounded FIFO of signed 16-bit PCM samples for one call track. */
class TrackQueue {
  private buf: Int16Array;
  private readIdx = 0;
  private writeIdx = 0;
  private count = 0;
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.buf = new Int16Array(capacity);
  }

  get length(): number {
    return this.count;
  }

  pushMulaw(bytes: Uint8Array): void {
    const n = bytes.length;
    if (n === 0) return;
    // If pushing would exceed capacity, drop oldest samples to bound latency.
    const overflow = this.count + n - this.capacity;
    if (overflow > 0) {
      const drop = Math.min(overflow, this.count);
      this.readIdx = (this.readIdx + drop) % this.capacity;
      this.count -= drop;
    }
    const startOffset = n > this.capacity ? n - this.capacity : 0;
    for (let i = startOffset; i < n; i += 1) {
      this.buf[this.writeIdx] = MULAW_TO_LINEAR[bytes[i]!]!;
      this.writeIdx = (this.writeIdx + 1) % this.capacity;
      this.count += 1;
    }
  }

  shiftOrZero(): number {
    if (this.count === 0) return 0;
    const v = this.buf[this.readIdx]!;
    this.readIdx = (this.readIdx + 1) % this.capacity;
    this.count -= 1;
    return v;
  }

  clear(): void {
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;
  }
}

/** Mixes inbound + outbound 8 kHz mu-law tracks into steady 60 ms mono mu-law chunks. */
export class ListenCallMixer {
  private readonly inbound: TrackQueue;
  private readonly outbound: TrackQueue;
  private readonly chunkSamples: number;
  private readonly chunkMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(chunkSamples = LISTEN_CHUNK_SAMPLES, chunkMs = LISTEN_CHUNK_MS, maxTrackSamples = LISTEN_MAX_TRACK_SAMPLES) {
    this.chunkSamples = chunkSamples;
    this.chunkMs = chunkMs;
    this.inbound = new TrackQueue(maxTrackSamples);
    this.outbound = new TrackQueue(maxTrackSamples);
  }

  pushMulaw(track: ListenTrack, bytes: Uint8Array): void {
    if (track === 'outbound') this.outbound.pushMulaw(bytes);
    else this.inbound.pushMulaw(bytes);
  }

  get inboundBuffered(): number {
    return this.inbound.length;
  }

  get outboundBuffered(): number {
    return this.outbound.length;
  }

  /**
   * Pull one chunk (default 480 samples = 60 ms) by summing inbound + outbound
   * with 16-bit clamping and encoding back to compact 8 kHz mono mu-law.
   * Returns null if neither track has audio queued.
   */
  mixChunk(): Buffer | null {
    const avail = Math.max(this.inbound.length, this.outbound.length);
    if (avail === 0) return null;
    const out = Buffer.allocUnsafe(this.chunkSamples);
    for (let i = 0; i < this.chunkSamples; i += 1) {
      let mixed = this.inbound.shiftOrZero() + this.outbound.shiftOrZero();
      if (mixed > 32767) mixed = 32767;
      else if (mixed < -32768) mixed = -32768;
      out[i] = linearToMulawByte(mixed);
    }
    return out;
  }

  start(onChunk: (chunk: Buffer) => void): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const chunk = this.mixChunk();
      if (chunk) onChunk(chunk);
    }, this.chunkMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.inbound.clear();
    this.outbound.clear();
  }
}

interface ListenChannel {
  clients: Set<ListenClientSend>;
  mixer: ListenCallMixer;
}

const channels = new Map<string, ListenChannel>();
const controlIdToCallId = new Map<string, { callId: string | null; expiresAt: number }>();
const pendingLookups = new Set<string>();

const POSITIVE_CACHE_TTL_MS = 10 * 60_000;
const NEGATIVE_CACHE_TTL_MS = 5_000;

export function listenConfigMessage(): string {
  const msg: ListenStreamConfigMessage = {
    type: 'config',
    codec: 'pcmu',
    sampleRate: LISTEN_SAMPLE_RATE,
    channels: 1,
    chunkMs: LISTEN_CHUNK_MS,
  };
  return JSON.stringify(msg);
}

export function hasActiveListenClients(): boolean {
  return channels.size > 0;
}

export function bindListenControlId(callControlId: string | null | undefined, callId: string): void {
  if (!callControlId) return;
  controlIdToCallId.set(callControlId, { callId, expiresAt: Date.now() + POSITIVE_CACHE_TTL_MS });
}

export function forgetListenControlId(callControlId: string | null | undefined): void {
  if (!callControlId) return;
  controlIdToCallId.delete(callControlId);
  pendingLookups.delete(callControlId);
}

export function clearListenCall(callId: string, callControlId?: string | null): void {
  const channel = channels.get(callId);
  if (channel) {
    channel.mixer.stop();
    channels.delete(callId);
  }
  if (callControlId) forgetListenControlId(callControlId);
  for (const [ccid, entry] of controlIdToCallId.entries()) {
    if (entry.callId === callId) controlIdToCallId.delete(ccid);
  }
}

export function addListenClient(callId: string, send: ListenClientSend): () => void {
  let channel = channels.get(callId);
  if (!channel) {
    const mixer = new ListenCallMixer();
    channel = { clients: new Set(), mixer };
    channels.set(callId, channel);
    const activeChannel = channel;
    mixer.start((chunk) => {
      for (const clientSend of activeChannel.clients) {
        try {
          clientSend(chunk);
        } catch {
          // Ignore broken socket; close handler will detach it.
        }
      }
    });
  }
  channel.clients.add(send);
  try {
    send(listenConfigMessage());
  } catch {
    // Ignore if socket closed immediately.
  }

  return () => {
    const current = channels.get(callId);
    if (!current) return;
    current.clients.delete(send);
    if (current.clients.size === 0) {
      current.mixer.stop();
      channels.delete(callId);
    }
  };
}

function pushTelnyxPayloadToChannel(channel: ListenChannel, payload: string): void {
  let msg: { event?: string; media?: { track?: string; payload?: string } };
  try {
    msg = JSON.parse(payload);
  } catch {
    return;
  }
  if (msg.event !== 'media' || !msg.media?.payload) return;
  const rawTrack = msg.media.track;
  const track: ListenTrack = rawTrack === 'outbound' || rawTrack === 'outbound_track' ? 'outbound' : 'inbound';
  const bytes = Buffer.from(msg.media.payload, 'base64');
  if (bytes.length === 0) return;
  channel.mixer.pushMulaw(track, bytes);
}

/**
 * Route an incoming Telnyx media websocket frame to any active browser listeners
 * for that call, using an in-memory callControlId -> callId cache so media frames
 * never block on Postgres queries.
 */
export function ingestListenMedia(
  callControlId: string,
  payload: string,
  resolveCallId: (callControlId: string) => Promise<string | null>,
): void {
  if (channels.size === 0) return;
  const now = Date.now();
  const cached = controlIdToCallId.get(callControlId);
  if (cached && cached.expiresAt > now) {
    if (!cached.callId) return;
    const channel = channels.get(cached.callId);
    if (channel) pushTelnyxPayloadToChannel(channel, payload);
    return;
  }
  if (pendingLookups.has(callControlId)) return;
  pendingLookups.add(callControlId);
  void resolveCallId(callControlId)
    .then((callId) => {
      controlIdToCallId.set(callControlId, {
        callId,
        expiresAt: Date.now() + (callId ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
      });
      if (!callId) return;
      const channel = channels.get(callId);
      if (channel) pushTelnyxPayloadToChannel(channel, payload);
    })
    .catch(() => undefined)
    .finally(() => {
      pendingLookups.delete(callControlId);
    });
}
