import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  LISTEN_CHUNK_MS,
  LISTEN_CHUNK_SAMPLES,
  LISTEN_MAX_TRACK_SAMPLES,
  LISTEN_SAMPLE_RATE,
  ListenCallMixer,
  addListenClient,
  bindListenControlId,
  clearListenCall,
  ingestListenMedia,
  linearToMulawByte,
  mulawByteToLinear,
} from '../outbound-call-campaign-listen.js';

function makeMulawTone(samples: number, amplitude: number): Buffer {
  const buf = Buffer.alloc(samples);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / LISTEN_SAMPLE_RATE));
    buf[i] = linearToMulawByte(val);
  }
  return buf;
}

describe('outbound-call-campaign-listen', () => {
  afterEach(() => {
    clearListenCall('call-1', 'ccid-1');
    clearListenCall('call-2', 'ccid-2');
  });

  it('roundtrips mu-law samples within G.711 quantization tolerance', () => {
    for (const sample of [-20000, -4000, -500, 0, 500, 4000, 20000]) {
      const encoded = linearToMulawByte(sample);
      const decoded = mulawByteToLinear(encoded);
      expect(Math.abs(decoded - sample)).toBeLessThanOrEqual(Math.max(128, Math.abs(sample) * 0.08));
    }
  });

  it('mixes inbound + outbound 20 ms frames into 60 ms (480-byte) mono mu-law chunks with clamping', () => {
    const mixer = new ListenCallMixer();
    // Push 3 x 20 ms = 60 ms on both tracks with loud amplitudes that would overflow Int16 if unclamped.
    const loudPos = Buffer.alloc(160, linearToMulawByte(24000));
    const loudOut = Buffer.alloc(160, linearToMulawByte(24000));
    for (let i = 0; i < 3; i += 1) {
      mixer.pushMulaw('inbound', loudPos);
      mixer.pushMulaw('outbound', loudOut);
    }

    const chunk = mixer.mixChunk();
    expect(chunk).not.toBeNull();
    expect(chunk!.length).toBe(LISTEN_CHUNK_SAMPLES);
    // Clamped sum should stay positive near +32k, never wrap negative.
    for (let i = 0; i < chunk!.length; i += 1) {
      expect(mulawByteToLinear(chunk![i]!)).toBeGreaterThan(28000);
    }
    // Queues are now drained.
    expect(mixer.mixChunk()).toBeNull();
  });

  it('emits single-track audio immediately without blocking on a silent track', () => {
    const mixer = new ListenCallMixer();
    mixer.pushMulaw('inbound', makeMulawTone(480, 10000));
    const chunk = mixer.mixChunk();
    expect(chunk).not.toBeNull();
    expect(chunk!.length).toBe(480);
    let energy = 0;
    for (let i = 0; i < chunk!.length; i += 1) {
      energy += Math.abs(mulawByteToLinear(chunk![i]!));
    }
    expect(energy / chunk!.length).toBeGreaterThan(3000);
  });

  it('caps track queue depth so server-side latency never drifts on bursts', () => {
    const mixer = new ListenCallMixer();
    // Push 1000 ms (8000 samples) at once.
    mixer.pushMulaw('inbound', makeMulawTone(8000, 8000));
    expect(mixer.inboundBuffered).toBe(LISTEN_MAX_TRACK_SAMPLES);
  });

  it('skips DB lookup when no listeners exist and caches callControlId -> callId across frames', async () => {
    const resolveCallId = vi.fn(async () => 'call-1');
    const frame = JSON.stringify({
      event: 'media',
      media: { track: 'inbound', payload: makeMulawTone(160, 6000).toString('base64') },
    });

    // No listeners -> zero DB calls.
    ingestListenMedia('ccid-1', frame, resolveCallId);
    expect(resolveCallId).toHaveBeenCalledTimes(0);

    // Attach a listener -> sends config message immediately.
    const received: Array<Buffer | string> = [];
    const stop = addListenClient('call-1', (data) => received.push(data));
    expect(received.length).toBe(1);
    expect(JSON.parse(received[0] as string)).toEqual({
      type: 'config',
      codec: 'pcmu',
      sampleRate: LISTEN_SAMPLE_RATE,
      channels: 1,
      chunkMs: LISTEN_CHUNK_MS,
    });

    // First frame resolves once; subsequent 50 frames hit the synchronous cache.
    ingestListenMedia('ccid-1', frame, resolveCallId);
    await Promise.resolve();
    await Promise.resolve();
    for (let i = 0; i < 50; i += 1) {
      ingestListenMedia('ccid-1', frame, resolveCallId);
    }
    expect(resolveCallId).toHaveBeenCalledTimes(1);

    // Wait for at least one 60 ms batch tick.
    await new Promise((r) => setTimeout(r, LISTEN_CHUNK_MS + 35));
    const binaryChunks = received.filter((item): item is Buffer => Buffer.isBuffer(item));
    expect(binaryChunks.length).toBeGreaterThanOrEqual(1);
    expect(binaryChunks[0]!.length).toBe(LISTEN_CHUNK_SAMPLES);

    stop();
  });

  it('resolves synchronously with zero DB calls when callControlId is pre-bound', () => {
    const resolveCallId = vi.fn(async () => 'call-2');
    const stop = addListenClient('call-2', () => undefined);
    bindListenControlId('ccid-2', 'call-2');
    const frame = JSON.stringify({
      event: 'media',
      media: { track: 'outbound', payload: makeMulawTone(160, 5000).toString('base64') },
    });
    ingestListenMedia('ccid-2', frame, resolveCallId);
    expect(resolveCallId).toHaveBeenCalledTimes(0);
    stop();
  });
});
