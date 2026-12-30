// Provider-free checks for Daniel's streaming STT message handling and stream-path end-of-turn timing.
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'apex-daniel-stream-'));
try {
  copyFileSync(join(root, 'packages/api-server/src/outbound-call-campaign-stream.ts'), join(dir, 'stream.ts'));
  writeFileSync(join(dir, 'brain.ts'), readFileSync(join(root, 'packages/api-server/src/outbound-call-campaign-brain.ts'), 'utf8').replace("'@workspace/core'", "'./outbound-call-campaign-helpers.ts'").replace("'./outbound-call-campaign-qa-rules.js'", "'./outbound-call-campaign-qa-rules.ts'"));
  copyFileSync(join(root, 'packages/api-server/src/outbound-call-campaign-qa-rules.ts'), join(dir, 'outbound-call-campaign-qa-rules.ts'));
  copyFileSync(join(root, 'packages/core/src/outbound-call-campaign-helpers.ts'), join(dir, 'outbound-call-campaign-helpers.ts'));
  const st = await import(join(dir, 'stream.ts'));
  const brain = await import(join(dir, 'brain.ts'));
  const events = [];
  st.setStreamTranscriptHandlers({
    onPartial: (_id, text) => events.push(['partial', text]),
    onFinal: (_id, text) => events.push(['final', text]),
    onSpeechStarted: () => events.push(['speech']),
  });
  const s = { callControlId: 'c1', segments: [], interim: '', speechActive: false, lastVoiceAtMs: 0 };
  const res = (transcript, is_final, speech_final) => ({ type: 'Results', is_final, speech_final, channel: { alternatives: [{ transcript }] } });
  st.handleDeepgramMessage(s, { type: 'SpeechStarted' });
  st.handleDeepgramMessage(s, res('He is not', false, false));
  st.handleDeepgramMessage(s, res('He is not in', true, false));
  st.handleDeepgramMessage(s, res('right now.', true, true));
  assert.deepEqual(events, [['speech'], ['partial', 'He is not'], ['partial', 'He is not in'], ['final', 'He is not in right now.']]);
  events.length = 0;
  st.handleDeepgramMessage(s, res('One second.', true, false));
  st.handleDeepgramMessage(s, { type: 'UtteranceEnd' });
  assert.deepEqual(events, [['partial', 'One second.'], ['final', 'One second.']]);
  // Stream path: complete sentence settles 150 ms after Deepgram endpoint (~0.6 s after speech ends).
  assert.equal(brain.danielTurnDelayMs('He is not in right now.', 500, true), 150);
  assert.equal(brain.danielTurnDelayMs('He is not in right now.', 500, false), 500);
  assert.ok(brain.danielTurnDelayMs('uh...', 500, true) > 150);
  assert.ok(brain.danielTurnDelayMs('one second', 500, true) >= 2000);
  // Disabled unless a Deepgram key exists.
  delete process.env.DEEPGRAM_API_KEY;
  assert.equal(st.streamingConfigured(), false);
  assert.equal(st.streamSttActive('c1'), false);
  assert.equal(st.streamPlaybackReady('c1'), false);
  console.log('PASS: streaming STT partial/final/utterance-end handling, stream-path end-of-turn timing, disabled without key.');
} finally { rmSync(dir, { recursive: true, force: true }); }
