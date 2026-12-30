import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WORKLET_PROCESSOR_NAME,
  WORKLET_PROCESSOR_SOURCE,
  decodeMulawBytes,
} from '../src/lib/listenAudioPlayer.ts';

function linearToMulaw(sample) {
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
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp -= 1, mask >>= 1) {
    // find highest set bit
  }
  const man = (s >> (exp + 3)) & 0x0f;
  return ~(sign | (exp << 4) | man) & 0xff;
}

function makeToneBytes(samples, amplitude = 12000) {
  const bytes = new Uint8Array(samples);
  for (let i = 0; i < samples; i += 1) {
    bytes[i] = linearToMulaw(Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 8000)));
  }
  return bytes;
}

function instantiateWorklet(outputSampleRate = 48000) {
  let registeredName = null;
  let RegisteredClass = null;

  class MockAudioWorkletProcessor {
    constructor() {
      this.port = { onmessage: null, postMessage() {} };
    }
  }

  const factory = new Function(
    'AudioWorkletProcessor',
    'registerProcessor',
    'sampleRate',
    WORKLET_PROCESSOR_SOURCE,
  );
  factory(
    MockAudioWorkletProcessor,
    (name, ctor) => {
      registeredName = name;
      RegisteredClass = ctor;
    },
    outputSampleRate,
  );

  assert.equal(registeredName, WORKLET_PROCESSOR_NAME);
  assert.ok(RegisteredClass, 'Worklet processor class should be registered');
  return new RegisteredClass();
}

test('decodeMulawBytes decodes silence and tone cleanly', () => {
  const silence = decodeMulawBytes(new Uint8Array([0xff, 0x7f]));
  assert.ok(Math.abs(silence[0]) < 0.001);
  assert.ok(Math.abs(silence[1]) < 0.001);

  const tone = decodeMulawBytes(makeToneBytes(480, 16000));
  assert.equal(tone.length, 480);
  const peak = Math.max(...Array.from(tone, (v) => Math.abs(v)));
  assert.ok(peak > 0.35 && peak <= 1.0, `Expected peak in (0.35, 1], got ${peak}`);
});

test('AudioWorklet ring-buffer player pre-buffers 180 ms, resamples 8 kHz -> 48 kHz smoothly, adapts on underrun, and clears on mute', () => {
  const proc = instantiateWorklet(48000);
  const out = new Float32Array(128);

  // Feed 2 x 60 ms = 120 ms (< 180 ms initial target) -> should stay in buffering & output silence.
  proc.port.onmessage({ data: makeToneBytes(480).buffer });
  proc.port.onmessage({ data: makeToneBytes(480).buffer });
  proc.process([], [[out]]);
  assert.equal(proc.state, 'buffering');
  assert.equal(out.every((v) => v === 0), true);

  // Feed 3rd 60 ms chunk -> 180 ms buffered -> switches to playing and outputs smooth audio.
  proc.port.onmessage({ data: makeToneBytes(480).buffer });
  let maxSample = 0;
  let nanCount = 0;
  for (let q = 0; q < 20; q += 1) {
    out.fill(0);
    proc.process([], [[out]]);
    for (let i = 0; i < out.length; i += 1) {
      if (!Number.isFinite(out[i])) nanCount += 1;
      maxSample = Math.max(maxSample, Math.abs(out[i]));
    }
  }
  assert.equal(proc.state, 'playing');
  assert.equal(nanCount, 0);
  assert.ok(maxSample > 0.2, `Expected audible output, got max ${maxSample}`);

  // Drain buffer completely to trigger an underrun -> targetMs should adapt upward (180 -> 205, <= 250).
  for (let q = 0; q < 100; q += 1) {
    proc.process([], [[out]]);
    if (proc.state === 'buffering') break;
  }
  assert.equal(proc.state, 'buffering');
  assert.equal(proc.targetMs, 205);

  // Push huge backlog (1000 ms) -> should trim down to targetMs so latency stays bounded.
  proc.port.onmessage({ data: makeToneBytes(8000).buffer });
  assert.ok(proc.available <= Math.round((proc.maxBufferMs / 1000) * 8000));

  // Mute -> clears buffer immediately and outputs silence.
  proc.port.onmessage({ data: { type: 'mute', muted: true } });
  assert.equal(proc.available, 0);
  out.fill(1);
  proc.process([], [[out]]);
  assert.equal(out.every((v) => v === 0), true);
});

test('LiveCallMuteControls wires binary WebSocket listen-in to smooth ListenAudioPlayer', () => {
  const controls = readFileSync(new URL('../src/components/LiveCallMuteControls.tsx', import.meta.url), 'utf8');
  assert.match(controls, /createListenAudioPlayer/);
  assert.match(controls, /ws\.binaryType\s*=\s*'arraybuffer'/);
  assert.match(controls, /pushBinaryMulaw/);
  assert.doesNotMatch(controls, /src\.start\(\)/);
});
