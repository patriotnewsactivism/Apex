// Provider-free checks for Daniel's brain helpers and a replay of the Dec 30 test call.
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'apex-daniel-brain-'));
try {
  writeFileSync(join(dir, 'brain.ts'), readFileSync(join(root, 'packages/api-server/src/outbound-call-campaign-brain.ts'), 'utf8').replace("'@workspace/core'", "'./outbound-call-campaign-helpers.ts'").replace("'./outbound-call-campaign-qa-rules.js'", "'./outbound-call-campaign-qa-rules.ts'"));
  copyFileSync(join(root, 'packages/api-server/src/outbound-call-campaign-qa-rules.ts'), join(dir, 'outbound-call-campaign-qa-rules.ts'));
  copyFileSync(join(root, 'packages/core/src/outbound-call-campaign-helpers.ts'), join(dir, 'outbound-call-campaign-helpers.ts'));
  const b = await import(join(dir, 'brain.ts'));
  assert.equal(b.classifyTurnCompleteness("he's not available right now"), 'complete');
  assert.equal(b.classifyTurnCompleteness("I just said it's Tim."), 'complete');
  assert.equal(b.classifyTurnCompleteness('uh...'), 'incomplete');
  assert.equal(b.classifyTurnCompleteness('Well, I think we'), 'incomplete');
  assert.equal(b.classifyTurnCompleteness('uh... one second'), 'hold');
  assert.equal(b.classifyTurnCompleteness('Hold on a sec'), 'hold');
  // Complete sentences settle at 500 ms even if cadence-style values are large; capped at 750.
  assert.equal(b.danielTurnDelayMs('Yes, this is Nick.', 500), 500);
  assert.equal(b.danielTurnDelayMs('Yes, this is Nick.', 3000), 750);
  assert.ok(b.danielTurnDelayMs('uh...', 500) > b.danielTurnDelayMs('Yes.', 500));
  assert.ok(b.danielTurnDelayMs('uh... one second', 500) >= 2500);
  const history = "Them: Hello?\nAgent: Hey, this is Daniel with Don Matthews Design, I'm looking for Nick.\nThem: uh... one second\nAgent: Who up there handles everything in regards to y'all's website?\nThem: he's not available right now\nAgent: Gotcha. What's their name?";
  assert.equal(b.repeatsEarlierLine("Gotcha. What's their name?", history), true);
  assert.equal(b.repeatsEarlierLine("No problem. What's the best time to reach Nick?", history), false);
  assert.equal(b.cleanSpokenReply('Daniel: "Sure, no problem." (pause)'), 'Sure, no problem.');
  assert.match(b.cleanSpokenReply('See donmatthews.live for examples.'), /don matthews dot live/);
  const msgs = b.buildBrainMessages({ transcript: history, lastUtterance: 'uh...', lead: { businessName: 'Red Stick Painting', decisionMakerName: 'not found' }, scriptedReply: "Gotcha. What's their name?" });
  assert.equal(msgs[0].role, 'system');
  assert.match(msgs[0].content, /Decision maker name: not known/);
  assert.match(msgs[0].content, /donmatthews\.live/);
  assert.equal(msgs.filter((m) => m.role === 'assistant').length, 3);
  assert.equal(msgs[msgs.length - 1].content, 'uh...');

  // Fallback when no key: null reply, never throws.
  delete process.env.GROQ_API_KEY;
  const off = await b.generateBrainReply({ transcript: history, lastUtterance: 'uh...', lead: { businessName: 'X' }, scriptedReply: 'x' });
  assert.equal(off.reply, null);

  // Mocked Groq: repeated line is rejected, timeout falls back.
  process.env.GROQ_API_KEY = 'synthetic';
  b.setBrainFetchForTests(async () => Response.json({ choices: [{ message: { content: "Gotcha. What's their name?" } }] }));
  const rep = await b.generateBrainReply({ transcript: history, lastUtterance: 'uh...', lead: { businessName: 'X' }, scriptedReply: 'x' });
  assert.equal(rep.reply, null); assert.equal(rep.reason, 'repeat');
  b.setBrainFetchForTests(async () => Response.json({ choices: [{ message: { content: 'No worries. When is a good time to reach Nick?' } }] }));
  const ok = await b.generateBrainReply({ transcript: history, lastUtterance: "he's not available right now", lead: { businessName: 'X' }, scriptedReply: 'x' });
  assert.equal(ok.reply, 'No worries.');
  process.env.OUTBOUND_BRAIN_TIMEOUT_MS = '300';
  b.setBrainFetchForTests((_u, opts) => new Promise((_res, rej) => { opts.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))); setTimeout(() => rej(new Error('test watchdog')), 3000); }));
  const slow = await b.generateBrainReply({ transcript: history, lastUtterance: 'hi there', lead: { businessName: 'X' }, scriptedReply: 'x' });
  assert.equal(slow.reply, null); assert.equal(slow.reason, 'timeout');
  console.log('PASS: Daniel brain helpers, end-of-turn classification, repeat guard, fallback on missing key, repeat and timeout.');
} finally { rmSync(dir, { recursive: true, force: true }); }
