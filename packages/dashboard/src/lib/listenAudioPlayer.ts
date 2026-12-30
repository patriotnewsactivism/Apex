// Smooth, low-CPU browser audio player for APEX live call listen-in.
//
// Primary path: AudioWorkletNode with an off-main-thread ring buffer, adaptive
// 150-250 ms pre-buffer, and single cheap linear interpolation resample from
// 8 kHz mono mu-law to the browser AudioContext's native sample rate.
//
// Fallback path (when AudioWorklet is unavailable): scheduled AudioBufferSourceNode
// queue with an adaptive 180-250 ms jitter buffer (never calling src.start() at t=0).

export const DEFAULT_LISTEN_SAMPLE_RATE = 8000;
export const MIN_PREBUFFER_MS = 150;
export const INITIAL_PREBUFFER_MS = 180;
export const MAX_PREBUFFER_MS = 250;
export const MAX_BUFFER_MS = 420;

const MULAW_FLOAT_TABLE = new Float32Array(256);
for (let i = 0; i < 256; i += 1) {
  const mu = ~i & 0xff;
  const sign = mu & 0x80;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  const sample = (((mantissa << 3) + 0x84) << exponent) - 0x84;
  MULAW_FLOAT_TABLE[i] = (sign ? -sample : sample) / 32768;
}

/** Decode raw 8 kHz G.711 mu-law bytes into normalized Float32 samples via lookup table. */
export function decodeMulawBytes(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    out[i] = MULAW_FLOAT_TABLE[bytes[i]!]!;
  }
  return out;
}

/** Decode base64-encoded G.711 mu-law payload into normalized Float32 samples. */
export function decodeMulawBase64(payload: string): Float32Array<ArrayBuffer> {
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return decodeMulawBytes(bytes);
}

export const WORKLET_PROCESSOR_NAME = 'apex-listen-ring-player';
export const WORKLET_PROCESSOR_SOURCE = "const MULAW = new Float32Array(256);\nfor (let i = 0; i < 256; i += 1) {\n  const mu = ~i & 0xff;\n  const sign = mu & 0x80;\n  const exp = (mu >> 4) & 0x07;\n  const man = mu & 0x0f;\n  const s = (((man << 3) + 0x84) << exp) - 0x84;\n  MULAW[i] = (sign ? -s : s) / 32768;\n}\n\nclass ApexListenRingPlayer extends AudioWorkletProcessor {\n  constructor() {\n    super();\n    this.capacity = 16384; // ~2.05 s at 8 kHz\n    this.ring = new Float32Array(this.capacity);\n    this.readIdx = 0;\n    this.writeIdx = 0;\n    this.available = 0;\n    this.srcRate = 8000;\n    this.minTargetMs = 150;\n    this.targetMs = 180;\n    this.maxTargetMs = 250;\n    this.maxBufferMs = 420;\n    this.state = 'buffering';\n    this.muted = false;\n    this.prevSample = 0;\n    this.currSample = 0;\n    this.frac = 0;\n    this.lastOut = 0;\n    this.fadeInLeft = 0;\n    this.cleanQuanta = 0;\n\n    this.port.onmessage = (event) => {\n      const data = event.data;\n      if (data instanceof ArrayBuffer) {\n        if (!this.muted) this.pushMulaw(new Uint8Array(data));\n        return;\n      }\n      if (ArrayBuffer.isView(data)) {\n        if (!this.muted) this.pushMulaw(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));\n        return;\n      }\n      if (!data || typeof data !== 'object') return;\n      if (data.type === 'config' && typeof data.sampleRate === 'number' && data.sampleRate > 0) {\n        this.srcRate = data.sampleRate;\n      } else if (data.type === 'mute') {\n        this.muted = Boolean(data.muted);\n        if (this.muted) this.resetBuffer();\n      } else if (data.type === 'reset') {\n        this.resetBuffer();\n      }\n    };\n  }\n\n  resetBuffer() {\n    this.readIdx = 0;\n    this.writeIdx = 0;\n    this.available = 0;\n    this.state = 'buffering';\n    this.prevSample = 0;\n    this.currSample = 0;\n    this.frac = 0;\n    this.lastOut = 0;\n    this.fadeInLeft = 0;\n  }\n\n  pushMulaw(bytes) {\n    const n = bytes.length;\n    if (n === 0) return;\n    const cap = this.capacity;\n    const overflow = this.available + n - cap;\n    if (overflow > 0) {\n      const drop = Math.min(overflow, this.available);\n      this.readIdx = (this.readIdx + drop) % cap;\n      this.available -= drop;\n    }\n    const start = n > cap ? n - cap : 0;\n    for (let i = start; i < n; i += 1) {\n      this.ring[this.writeIdx] = MULAW[bytes[i]];\n      this.writeIdx = (this.writeIdx + 1) % cap;\n      this.available += 1;\n    }\n    const maxSamples = Math.round((this.maxBufferMs / 1000) * this.srcRate);\n    if (this.available > maxSamples) {\n      const targetSamples = Math.round((this.targetMs / 1000) * this.srcRate);\n      const trim = this.available - targetSamples;\n      if (trim > 0) {\n        this.readIdx = (this.readIdx + trim) % cap;\n        this.available -= trim;\n        this.fadeInLeft = 32;\n      }\n    }\n  }\n\n  shiftSample() {\n    if (this.available === 0) return 0;\n    const v = this.ring[this.readIdx];\n    this.readIdx = (this.readIdx + 1) % this.capacity;\n    this.available -= 1;\n    return v;\n  }\n\n  process(_inputs, outputs) {\n    const out = outputs[0] && outputs[0][0];\n    if (!out) return true;\n    const len = out.length;\n    if (this.muted) {\n      out.fill(0);\n      this.lastOut = 0;\n      return true;\n    }\n    const targetSamples = Math.round((this.targetMs / 1000) * this.srcRate);\n    if (this.state === 'buffering') {\n      if (this.available < targetSamples) {\n        out.fill(0);\n        this.lastOut = 0;\n        return true;\n      }\n      this.state = 'playing';\n      this.prevSample = 0;\n      this.currSample = this.shiftSample();\n      this.frac = 0;\n      this.fadeInLeft = 32;\n    }\n\n    const step = this.srcRate / sampleRate;\n    for (let i = 0; i < len; i += 1) {\n      this.frac += step;\n      while (this.frac >= 1) {\n        this.frac -= 1;\n        if (this.available === 0) {\n          const rem = len - i;\n          const startVal = this.lastOut;\n          for (let j = 0; j < rem; j += 1) {\n            out[i + j] = startVal * (1 - (j + 1) / (rem + 1));\n          }\n          this.lastOut = 0;\n          this.state = 'buffering';\n          this.targetMs = Math.min(this.maxTargetMs, this.targetMs + 25);\n          this.cleanQuanta = 0;\n          return true;\n        }\n        this.prevSample = this.currSample;\n        this.currSample = this.shiftSample();\n      }\n      let sample = this.prevSample + (this.currSample - this.prevSample) * this.frac;\n      if (this.fadeInLeft > 0) {\n        sample *= (33 - this.fadeInLeft) / 33;\n        this.fadeInLeft -= 1;\n      }\n      out[i] = sample;\n      this.lastOut = sample;\n    }\n\n    this.cleanQuanta += 1;\n    if (this.targetMs > this.minTargetMs && this.cleanQuanta * len >= sampleRate * 10) {\n      this.targetMs = Math.max(this.minTargetMs, this.targetMs - 10);\n      this.cleanQuanta = 0;\n    }\n    return true;\n  }\n}\n\nregisterProcessor('apex-listen-ring-player', ApexListenRingPlayer);";

export type ListenPlayerMode = 'worklet' | 'fallback';

export interface ListenAudioPlayer {
  readonly mode: ListenPlayerMode;
  pushBinaryMulaw(buffer: ArrayBuffer): void;
  pushTextMessage(raw: string): void;
  setMuted(muted: boolean): void;
  close(): Promise<void>;
}

/**
 * Create a smooth listen-in audio player. Prefers AudioWorklet (off-main-thread
 * ring buffer + adaptive 150-250 ms pre-buffer + single linear resample) and falls
 * back to a timestamp-scheduled AudioBufferSourceNode jitter queue when AudioWorklet
 * is unavailable.
 */
export async function createListenAudioPlayer(options: { initialMuted?: boolean } = {}): Promise<ListenAudioPlayer> {
  const audio = new AudioContext();
  if (audio.state === 'suspended') {
    await audio.resume().catch(() => undefined);
  }
  const gain = audio.createGain();
  let muted = Boolean(options.initialMuted);
  gain.gain.value = muted ? 0 : 1;
  gain.connect(audio.destination);

  let sampleRate = DEFAULT_LISTEN_SAMPLE_RATE;

  if (audio.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
    let blobUrl: string | null = null;
    try {
      const blob = new Blob([WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' });
      blobUrl = URL.createObjectURL(blob);
      await audio.audioWorklet.addModule(blobUrl);
      const worklet = new AudioWorkletNode(audio, WORKLET_PROCESSOR_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      worklet.connect(gain);
      if (muted) worklet.port.postMessage({ type: 'mute', muted: true });

      const pushBinaryMulaw = (buffer: ArrayBuffer) => {
        if (muted || buffer.byteLength === 0) return;
        worklet.port.postMessage(buffer, [buffer]);
      };

      const pushTextMessage = (raw: string) => {
        try {
          const msg = JSON.parse(raw) as {
            type?: string;
            sampleRate?: number;
            event?: string;
            media?: { payload?: string };
          };
          if (msg.type === 'config' && typeof msg.sampleRate === 'number' && msg.sampleRate > 0) {
            sampleRate = msg.sampleRate;
            worklet.port.postMessage({ type: 'config', sampleRate });
            return;
          }
          if (msg.event === 'media' && msg.media?.payload && !muted) {
            const binary = atob(msg.media.payload);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
            worklet.port.postMessage(bytes.buffer, [bytes.buffer]);
          }
        } catch {
          // Ignore malformed control frames.
        }
      };

      return {
        mode: 'worklet',
        pushBinaryMulaw,
        pushTextMessage,
        setMuted(nextMuted: boolean) {
          muted = nextMuted;
          gain.gain.value = nextMuted ? 0 : 1;
          worklet.port.postMessage({ type: 'mute', muted: nextMuted });
        },
        async close() {
          worklet.port.postMessage({ type: 'reset' });
          try {
            worklet.disconnect();
            gain.disconnect();
          } catch {
            /* already disconnected */
          }
          await audio.close().catch(() => undefined);
        },
      };
    } catch {
      // Fall through to scheduled AudioBufferSourceNode fallback.
    } finally {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    }
  }

  // Fallback path: scheduled AudioBufferSourceNode with adaptive 180-250 ms jitter buffer.
  const sources = new Set<AudioBufferSourceNode>();
  let nextPlayTime = 0;
  let targetMs = INITIAL_PREBUFFER_MS;

  const stopAllFallbackSources = () => {
    for (const src of sources) {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
    }
    sources.clear();
    nextPlayTime = 0;
  };

  const scheduleSamples = (samples: Float32Array<ArrayBuffer>) => {
    if (muted || samples.length === 0) return;
    const now = audio.currentTime;
    const maxAhead = MAX_BUFFER_MS / 1000;
    if (nextPlayTime > now + maxAhead) {
      return;
    }
    if (nextPlayTime < now + 0.015) {
      if (nextPlayTime > 0) {
        targetMs = Math.min(MAX_PREBUFFER_MS, targetMs + 25);
      }
      nextPlayTime = now + targetMs / 1000;
    }
    const buffer = audio.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples, 0);
    const src = audio.createBufferSource();
    src.buffer = buffer;
    src.connect(gain);
    sources.add(src);
    src.onended = () => {
      sources.delete(src);
    };
    src.start(nextPlayTime);
    nextPlayTime += buffer.duration;
  };

  return {
    mode: 'fallback',
    pushBinaryMulaw(buffer: ArrayBuffer) {
      if (muted || buffer.byteLength === 0) return;
      scheduleSamples(decodeMulawBytes(new Uint8Array(buffer)));
    },
    pushTextMessage(raw: string) {
      try {
        const msg = JSON.parse(raw) as {
          type?: string;
          sampleRate?: number;
          event?: string;
          media?: { payload?: string };
        };
        if (msg.type === 'config' && typeof msg.sampleRate === 'number' && msg.sampleRate > 0) {
          sampleRate = msg.sampleRate;
          return;
        }
        if (msg.event === 'media' && msg.media?.payload && !muted) {
          scheduleSamples(decodeMulawBase64(msg.media.payload));
        }
      } catch {
        // Ignore malformed control frames.
      }
    },
    setMuted(nextMuted: boolean) {
      muted = nextMuted;
      gain.gain.value = nextMuted ? 0 : 1;
      if (nextMuted) stopAllFallbackSources();
    },
    async close() {
      stopAllFallbackSources();
      try {
        gain.disconnect();
      } catch {
        /* already disconnected */
      }
      await audio.close().catch(() => undefined);
    },
  };
}
