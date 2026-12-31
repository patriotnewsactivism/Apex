import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const appendEvent = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../outbound-call-campaign-store.js', () => ({ appendEvent }));

import {
  brainEnabled,
  brainProvider,
  brainTimeoutMs,
  generateBrainReply,
  generateQaCompletion,
  setBrainFetchForTests,
  type BrainInput,
} from '../outbound-call-campaign-brain.js';
import { clearLiveCoach, liveCoachNotes, queueLiveCoach } from '../outbound-call-campaign-live-coach.js';

const OR = 'https://openrouter.ai/api/v1/chat/completions';
const GROQ = 'https://api.groq.com/openai/v1/chat/completions';
const P20 = 'openai/gpt-oss-20b';
const P120 = 'openai/gpt-oss-120b';
const REPLY = 'We can help you get your website loading again before the new year.';
const input: BrainInput = {
  transcript: 'Agent: Hi, this is Daniel with Don Matthews Design. Is Joelene available?',
  lastUtterance: 'Yes, speaking.',
  lead: { businessName: 'Example Tax Services', decisionMakerName: 'Joelene' },
  scriptedReply: 'Would you like your website fixed?',
};
const messages = [{ role: 'user' as const, content: 'Review this call.' }];

type Call = { url: string; auth: string | null; body: Record<string, any> };
let calls: Call[];
const ok = (content = REPLY) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const status = (code: number) => new Response('{}', { status: code });

function mock(...responses: Array<Response | Error>) {
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      auth: new Headers(init?.headers).get('Authorization'),
      body: JSON.parse(String(init?.body)),
    });
    const next = responses.shift();
    if (!next) throw new Error('Unexpected request');
    if (next instanceof Error) throw next;
    return next;
  });
  setBrainFetchForTests(fn as typeof fetch);
  return fn;
}
const route = () => calls.map((c) => [c.url, c.body.model]);

beforeEach(() => {
  calls = [];
  for (const name of ['OPENROUTER_API_KEY','GROQ_API_KEY','OUTBOUND_BRAIN_PROVIDER','OUTBOUND_BRAIN_MODEL',
    'OUTBOUND_BRAIN_TIMEOUT_MS','OUTBOUND_DANIEL_BRAIN','OUTBOUND_DANIEL_QA','OUTBOUND_DANIEL_LIVE_COACH','OUTBOUND_DANIEL_TRANSFER']) {
    vi.stubEnv(name, undefined);
  }
  appendEvent.mockClear();
});
afterEach(() => {
  clearLiveCoach('test-call');
  setBrainFetchForTests(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Daniel's OpenRouter provider", () => {
  it('defaults to OpenRouter when its key is set, otherwise Groq', async () => {
    expect(brainProvider()).toBe('groq');
    expect(brainEnabled()).toBe(false);
    expect(await generateBrainReply(input)).toMatchObject({ reply: null, provider: 'none', reason: 'disabled_or_no_key' });

    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    expect(brainProvider()).toBe('groq');
    vi.stubEnv('OPENROUTER_API_KEY', '  ');
    expect(brainProvider()).toBe('groq');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    expect(brainProvider()).toBe('openrouter');
    expect(brainEnabled()).toBe(true);

    vi.stubEnv('OUTBOUND_BRAIN_PROVIDER', 'groq');
    expect(brainProvider()).toBe('groq');
    vi.stubEnv('OUTBOUND_BRAIN_PROVIDER', ' OpenRouter ');
    expect(brainProvider()).toBe('openrouter');
    vi.stubEnv('OUTBOUND_DANIEL_BRAIN', 'off');
    expect(brainEnabled()).toBe(false);
  });

  it('sends an OpenAI-compatible request with fast-provider routing using only the OpenRouter key', async () => {
    vi.stubEnv('OUTBOUND_BRAIN_PROVIDER', 'openrouter');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    mock(ok());
    expect(await generateBrainReply(input)).toMatchObject({ reply: REPLY, provider: 'openrouter:' + P20 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: OR,
      auth: 'Bearer test-openrouter',
      body: {
        model: P20,
        max_tokens: 120,
        temperature: 0.5,
        provider: { order: ['groq', 'cerebras', 'deepinfra'], allow_fallbacks: true },
        reasoning: { effort: 'low', exclude: true },
      },
    });
    expect(calls[0]!.body.messages[0].role).toBe('system');
  });

  it('preserves the direct Groq request', async () => {
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('OUTBOUND_BRAIN_PROVIDER', 'groq');
    mock(ok());
    expect(await generateBrainReply(input)).toMatchObject({ provider: 'groq:' + P20 });
    expect(calls[0]).toMatchObject({ url: GROQ, auth: 'Bearer test-groq', body: { model: P20, reasoning_effort: 'low' } });
    expect(calls[0]!.body.provider).toBeUndefined();
  });

  it('uses the model override and keeps the 120b fallback', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('OUTBOUND_BRAIN_MODEL', ' google/gemini-2.5-flash-lite ');
    mock(status(500), ok());
    expect(await generateBrainReply(input)).toMatchObject({ reply: REPLY, provider: 'openrouter:' + P120 });
    expect(route()).toEqual([[OR, 'google/gemini-2.5-flash-lite'], [OR, P120]]);
    expect(calls[0]!.body.reasoning).toEqual({ effort: 'none', exclude: true });
    expect(calls[0]!.body.provider).toEqual({ sort: 'latency', allow_fallbacks: true });
    expect(calls[1]!.body.provider).toEqual({ order: ['groq', 'cerebras', 'deepinfra'], allow_fallbacks: true });
  });

  it.each([
    ['openrouter', OR, GROQ, 'groq'],
    ['groq', GROQ, OR, 'openrouter'],
  ])('falls through from %s to the other provider on 429', async (selected, first, second, other) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    vi.stubEnv('OUTBOUND_BRAIN_PROVIDER', selected);
    mock(status(429), ok());
    expect(await generateBrainReply(input)).toMatchObject({ reply: REPLY, provider: other + ':' + P20 });
    expect(route()).toEqual([[first, P20], [second, P20]]);
    expect(calls[1]!.auth).toBe(other === 'groq' ? 'Bearer test-groq' : 'Bearer test-openrouter');
  });

  it('handles a rate-limit error embedded in an OpenRouter response', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    mock(new Response(JSON.stringify({ error: { code: 429, message: 'Rate limited' } }), { status: 200 }), ok());
    expect(await generateBrainReply(input)).toMatchObject({ provider: 'groq:' + P20 });
    expect(route()).toEqual([[OR, P20], [GROQ, P20]]);
  });

  it('does not loop when both providers return 429', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    mock(status(429), status(429), status(429));
    expect(await generateBrainReply(input)).toMatchObject({ reply: null, reason: 'error', provider: 'groq' });
    expect(route()).toEqual([[OR, P20], [GROQ, P20], [GROQ, P120]]);
  });

  it('keeps the same-provider 120b fallback on 429 when only one key exists', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    mock(status(429), ok());
    expect(await generateBrainReply(input)).toMatchObject({ provider: 'openrouter:' + P120 });
    expect(route()).toEqual([[OR, P20], [OR, P120]]);
  });

  it('keeps non-rate-limit errors on the selected provider', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    mock(status(503), ok(''));
    expect(await generateBrainReply(input)).toMatchObject({ reply: null, reason: 'empty' });
    expect(route()).toEqual([[OR, P20], [OR, P120]]);
  });

  it('keeps the 500 ms timeout and stops on timeout', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    expect(brainTimeoutMs()).toBe(500);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const error = new Error('timed out');
    error.name = 'TimeoutError';
    mock(error);
    expect(await generateBrainReply(input)).toMatchObject({ reply: null, reason: 'timeout', provider: 'openrouter' });
    expect(calls).toHaveLength(1);
    expect(timeout).toHaveBeenCalledWith(expect.any(Number));
    expect(timeout.mock.calls[0]![0]).toBeLessThanOrEqual(500);
    expect(timeout.mock.calls[0]![0]).toBeGreaterThan(300);
    vi.stubEnv('OUTBOUND_BRAIN_TIMEOUT_MS', '800');
    expect(brainTimeoutMs()).toBe(800);
  });

  it('reports disabled when the explicitly selected provider has no key', async () => {
    vi.stubEnv('OUTBOUND_BRAIN_PROVIDER', 'openrouter');
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    const fn = mock();
    expect(await generateBrainReply(input)).toMatchObject({ provider: 'none', reason: 'disabled_or_no_key' });
    await expect(generateQaCompletion(messages, (raw) => raw)).rejects.toThrow('OpenRouter key is not configured');
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('Daniel QA on OpenRouter', () => {
  it('uses OpenRouter for post-call review and live coaching with only its key', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    mock(ok('review'), ok('coach'));
    expect(await generateQaCompletion(messages, (raw) => raw)).toEqual({ result: 'review', model: P20 });
    expect(await generateQaCompletion(messages, (raw) => raw, 3000, { signal: new AbortController().signal }))
      .toEqual({ result: 'coach', model: P20 });
    expect(route()).toEqual([[OR, P20], [OR, P20]]);
    expect(calls.map((c) => c.body.max_tokens)).toEqual([1400, 400]);
    expect(calls.every((c) => c.auth === 'Bearer test-openrouter' && c.body.temperature === 0.2)).toBe(true);
  });

  it.each([false, true])('falls through on 429 for QA (live=%s)', async (live) => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    mock(status(429), status(500), ok('reviewed'));
    const result = await generateQaCompletion(messages, (raw) => raw, 3000,
      live ? { signal: new AbortController().signal } : undefined);
    expect(result).toEqual({ result: 'reviewed', model: P120 });
    expect(route()).toEqual([[OR, P20], [GROQ, P20], [GROQ, P120]]);
  });

  it('falls through from Groq to OpenRouter for QA', async () => {
    vi.stubEnv('OUTBOUND_BRAIN_PROVIDER', 'groq');
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    vi.stubEnv('GROQ_API_KEY', 'test-groq');
    mock(status(429), ok('reviewed'));
    expect(await generateQaCompletion(messages, (raw) => raw)).toEqual({ result: 'reviewed', model: P20 });
    expect(route()).toEqual([[GROQ, P20], [OR, P20]]);
  });

  it('schedules live coaching without a Groq key', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter');
    mock(ok(JSON.stringify({ corrections: ['Ask when the owner will be available for a callback.'] })));
    const runtime = {};
    queueLiveCoach(runtime, {
      id: 'test-call', campaignId: 'test-campaign', leadId: null, agentId: 'RT01',
      spokenName: 'Daniel', voicemailLeft: false, transcript: 'Them: The owner is not here.',
    } as unknown as Parameters<typeof queueLiveCoach>[1], REPLY, false);
    await vi.waitFor(() => expect(liveCoachNotes('test-call')).toHaveLength(1));
    expect(route()).toEqual([[OR, P20]]);
    expect(appendEvent).toHaveBeenCalled();
  });
});
