import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
  applyWebinarBuilderOps,
  buildWebinarBuilderSystemPrompt,
  buildWebinarPresenterMessages,
  buildWebinarPresenterSystemPrompt,
  cleanPresenterSpeech,
  normalizeWebinarCatalog,
  normalizeWebinarDraft,
  parseWebinarBuilderReply,
  resolveWebinarAvatar,
  MARCUS_COLE_CARTESIA_VOICE_ID,
  MARCUS_COLE_WEBINAR_PERSONA_ID,
  BUILDMYBOT_SALES_FACTS,
  isDonVipWebinar,
  scoreLeadInterest,
  buildLeadSummary,
  type LeadTurn,
} from '@workspace/core';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebinarBuilderRouter } from '../routes/webinar-builder.js';
import { createAnamSessionToken } from '../routes/anam-session.js';

const base = () => normalizeWebinarDraft({
  title: 'Never Miss a Lead',
  slides: [
    { id: 'a', title: 'Hook', kicker: '', durationSeconds: 60, bullets: [], narration: 'Hi' },
    { id: 'b', title: 'Problem', kicker: '', durationSeconds: 60, bullets: [], narration: '' },
    { id: 'c', title: 'Pricing', kicker: '', durationSeconds: 60, bullets: [], narration: '' },
  ],
});

describe('webinar builder ops', () => {
  it('sets title, adds/moves/removes/updates blocks with 1-based numbers', () => {
    const { draft, applied, rejected } = applyWebinarBuilderOps(base(), [
      { op: 'set_title', title: 'Stop Losing After-Hours Customers' },
      { op: 'add_block', position: 2, block: { blockType: 'media', title: 'Demo', mediaUrl: 'https://example.com/demo.mp4', mediaKind: 'video' } },
      { op: 'move_block', from: 4, to: 1 },
      { op: 'remove_block', slide: 3 },
      { op: 'update_block', slide: 1, patch: { blockType: 'pricing', narration: 'Starter is $29.' } },
      { op: 'set_cta', label: 'Start free', url: 'https://buildmybot.app' },
    ]);
    expect(rejected).toEqual([]);
    expect(applied).toHaveLength(6);
    expect(draft.title).toBe('Stop Losing After-Hours Customers');
    expect(draft.slides.map((s) => s.title)).toEqual(['Pricing', 'Hook', 'Problem']);
    expect(draft.slides[0]!.blockType).toBe('pricing');
    expect(draft.slides[0]!.narration).toBe('Starter is $29.');
    expect(draft.ctaLabel).toBe('Start free');
  });

  it('rejects bad ops without throwing', () => {
    const { draft, rejected } = applyWebinarBuilderOps(base(), [
      { op: 'remove_block', slide: 9 },
      { op: 'set_avatar', avatar: 'tavus-someone' },
      { op: 'set_title', title: 'x' },
      { op: 'launch_rockets' },
    ]);
    expect(rejected).toHaveLength(4);
    expect(draft.slides).toHaveLength(3);
    expect(draft.hostAvatar).toBe('marcus-cole');
  });

  it('swaps avatars to a preset or a pasted Anam avatar', () => {
    let r = applyWebinarBuilderOps(base(), [{ op: 'set_avatar', avatar: 'don-matthews' }]);
    expect(r.draft.hostAvatar).toBe('don-matthews');
    r = applyWebinarBuilderOps(base(), [{ op: 'set_avatar', avatar: 'anam:abc-123', hostName: 'Ava' }]);
    expect(r.draft.hostAvatar).toBe('anam:abc-123');
    expect(r.draft.hostName).toBe('Ava');
  });

  it('parses fenced, bare, and non-JSON model replies', () => {
    expect(parseWebinarBuilderReply('\u0060\u0060\u0060json\n{"reply":"ok","ops":[{"op":"set_title","title":"abc"}]}\n\u0060\u0060\u0060').ops).toHaveLength(1);
    expect(parseWebinarBuilderReply('Sure! {"reply":"done","ops":[]}').reply).toBe('done');
    expect(parseWebinarBuilderReply('just text')).toEqual({ reply: 'just text', ops: [] });
  });

  it('salvages complete ops from a truncated model reply', () => {
    const cut = '{"reply":"Built 8 slides.","ops":[{"op":"set_title","title":"Never Miss a Call"},{"op":"add_block","block":{"title":"Hook","narration":"He said \\"hi\\" {ok}"}},{"op":"add_block","block":{"title":"Pri';
    const parsed = parseWebinarBuilderReply(cut);
    expect(parsed.reply).toBe('Built 8 slides.');
    expect(parsed.ops).toHaveLength(2);
    expect((parsed.ops[1] as { block: { narration: string } }).block.narration).toBe('He said "hi" {ok}');
  });

  it('keeps block fields through catalog normalization', () => {
    const entry = normalizeWebinarCatalog({ title: 'Webinar', slides: [{ id: 'x', title: 'CTA', kicker: '', durationSeconds: 30, bullets: [], narration: '', blockType: 'cta', ctaLabel: 'Start', ctaUrl: 'https://buildmybot.app' }] });
    expect(entry.slides[0]).toMatchObject({ blockType: 'cta', ctaLabel: 'Start', ctaUrl: 'https://buildmybot.app' });
  });
});

describe('avatar presets', () => {
  it('defaults to Marcus Cole with his ElevenLabs voice of record', () => {
    const r = resolveWebinarAvatar('', 'Don', { ANAM_AVATAR_ID: 'marcus-avatar' });
    expect(r.preset.id).toBe('marcus-cole');
    expect(r.hostName).toBe('Marcus Cole');
    expect(r.anamAvatarId).toBe('marcus-avatar');
    expect(r.preset.brandVoice?.voiceId).toBe(MARCUS_COLE_CARTESIA_VOICE_ID);
    expect(r.preset.brandVoice?.provider).toBe('cartesia');
  });
  it('reports unconfigured presets and custom IDs', () => {
    expect(resolveWebinarAvatar('don-matthews', '', {}).configured).toBe(false);
    expect(resolveWebinarAvatar('anam:xyz', '', {}).anamAvatarId).toBe('xyz');
  });
});

describe('sales presenter prompt', () => {
  it('is grounded in the fact pack, sells, handles objections, and is honest about being AI', () => {
    const prompt = buildWebinarPresenterSystemPrompt(base(), 'Marcus Cole', 'rehearsal');
    expect(prompt).toContain('$29');
    expect(prompt).toContain('$99');
    expect(prompt).toContain('14-day money-back');
    expect(prompt).toMatch(/why not just use ChatGPT/i);
    expect(prompt).toMatch(/you are an AI presenter/i);
    expect(prompt).toMatch(/Never invent/);
    expect(prompt).toContain('REHEARSAL');
    expect(prompt).not.toMatch(/tavus/i);
    expect(prompt).toMatch(/only Executive and Enterprise include the voice\/phone agent/i);
    expect(prompt).not.toMatch(/17%|1352|346-646|annual discount is|billed annually/);
    expect(prompt).toMatch(/NO FREE TRIAL/);
    expect(prompt).toMatch(/do NOT push checkout/);
  });
  it('uses the VIP offer instead of unrelated BuildMyBot plans for live or rehearsal', () => {
    const vip = normalizeWebinarDraft({...base(), title: 'Don VIP', ctaUrl: 'https://vip.donmatthews.live/#join'});
    expect(isDonVipWebinar(vip)).toBe(true);
    expect(isDonVipWebinar(normalizeWebinarDraft({...base(), ctaUrl:'https://vip.donmatthews.live.example.org/'}))).toBe(false);
    for (const mode of ['live', 'rehearsal'] as const) {
      const p = buildWebinarPresenterSystemPrompt(vip, 'Don Matthews', mode);
      expect(p).toContain('$450');
      expect(p).toContain('$286');
      expect(p).toContain('CaseBuddy Personal');
      expect(p).toContain('We The People News');
      expect(p).not.toContain('14-day money-back');
      expect(p).not.toContain('Executive: $199');
      expect(p).not.toContain('standalone BuildMyBot plans:');
    }
  });
  it('resolves a matching custom Don avatar to the configured Don voice', () => {
    const avatar = resolveWebinarAvatar('anam:don-avatar','Don Matthews',{ANAM_AVATAR_ID_DON_MATTHEWS:'don-avatar',ANAM_VOICE_ID_DON_MATTHEWS:'don-voice',ANAM_VOICE_ID:'marcus-voice'});
    expect(avatar.anamVoiceId).toBe('don-voice');
    expect(avatar.preset.id).toBe('don-matthews');
    expect(resolveWebinarAvatar('anam:unrelated','Other',{ANAM_AVATAR_ID_DON_MATTHEWS:'don-avatar',ANAM_VOICE_ID_DON_MATTHEWS:'don-voice'}).anamVoiceId).toBeNull();
  });
  it('builds present and reply turns with history', () => {
    const present = buildWebinarPresenterMessages(base(), 'Marcus Cole', 0, [], null);
    expect(present.at(-1)!.content).toMatch(/block #1 of 3/);
    const reply = buildWebinarPresenterMessages(base(), 'Marcus Cole', 2, [{ role: 'presenter', text: 'Hello' }, { role: 'viewer', text: 'Hi' }], "that's too expensive");
    expect(reply.map((m) => m.role)).toEqual(['system', 'assistant', 'user', 'user']);
    expect(reply.at(-1)!.content).toContain("that's too expensive");
  });
  it('builder prompt lists the draft and only allowed facts', () => {
    const p = buildWebinarBuilderSystemPrompt(base());
    expect(p).toContain('#2 [slide] Problem');
    expect(p).toContain(BUILDMYBOT_SALES_FACTS.slice(0, 40));
  });
  it('cleans markdown and stage directions from spoken lines', () => {
    expect(cleanPresenterSpeech('**Hi** there [smiles] (pause) friend')).toBe('Hi there friend');
    expect(cleanPresenterSpeech('Start your free trial today. Free trial!')).toBe('Start your free plan today. Free plan!');
    expect(cleanPresenterSpeech('Call +1 346-646-1352 or (346) 646-0065 now')).toBe('Call buildmybot.app or buildmybot.app now');
  });
});

describe('builder routes', () => {
  let server: Server;
  let url = '';
  const calls: Array<{ messages: Array<{ role: string; content: string }>; id: string }> = [];
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/builder', createWebinarBuilderRouter(async (messages, id) => {
      calls.push({ messages: messages as never, id });
      if (id === 'webinar-builder') {
        return { content: '{"reply":"Built it.","ops":[{"op":"set_title","title":"AI Receptionist Live"},{"op":"add_block","block":{"blockType":"cta","title":"Start free"}}]}', model: 'test/model' };
      }
      return { content: '**Great question.** Starter is $29 a month.', model: 'test/model' };
    }, { ANAM_AVATAR_ID: 'a1' }));
    server = app.listen(0);
    url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });
  afterAll(() => { server.close(); });

  it('lists avatars with configuration state', async () => {
    const body = await (await fetch(url + '/builder/avatars')).json() as { avatars: Array<{ id: string; configured: boolean }> };
    expect(body.avatars.find((a) => a.id === 'marcus-cole')?.configured).toBe(true);
    expect(body.avatars.find((a) => a.id === 'don-matthews')?.configured).toBe(false);
  });

  it('assist applies model ops to the draft', async () => {
    const res = await fetch(url + '/builder/assist', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft: base(), message: 'make it about the receptionist and add a signup button at the end' }) });
    const body = await res.json() as { reply: string; draft: { title: string; slides: Array<{ blockType: string }> }; applied: string[] };
    expect(res.status).toBe(200);
    expect(body.reply).toBe('Built it.');
    expect(body.draft.title).toBe('AI Receptionist Live');
    expect(body.draft.slides.at(-1)!.blockType).toBe('cta');
    expect(calls.at(-1)!.messages.at(-1)!.content).toContain('receptionist');
  });

  it('rehearse returns cleaned presenter speech', async () => {
    const res = await fetch(url + '/builder/rehearse', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft: base(), slideIndex: 2, message: "that's too expensive" }) });
    const body = await res.json() as { say: string; presenter: { name: string } };
    expect(body.say).toBe('Great question. Starter is $29 a month.');
    expect(body.presenter.name).toBe('Marcus Cole');
  });

  it('rejects empty assistant messages', async () => {
    const res = await fetch(url + '/builder/assist', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: '' }) });
    expect(res.status).toBe(400);
  });
});

describe('builder batching', () => {
  it('continues while the model says more, bounded', async () => {
    const replies = [
      '{"reply":"Started.","ops":[{"op":"add_block","block":{"title":"One"}},{"op":"add_block","block":{"title":"Two"}}],"more":true}',
      '{"reply":"Rest.","ops":[{"op":"add_block","block":{"title":"Three"}},{"op":"add_block","block":{"blockType":"cta","title":"Start free"}}]}',
    ];
    let n = 0;
    const app = express();
    app.use(express.json());
    app.use('/b', createWebinarBuilderRouter(async () => ({ content: replies[n++] ?? '{"reply":"x","ops":[]}' }), {}));
    const srv = app.listen(0);
    const u = 'http://127.0.0.1:' + (srv.address() as AddressInfo).port;
    const body = await (await fetch(u + '/b/assist', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft: { title: 'Webinar' }, message: 'build it' }) })).json() as { reply: string; draft: { slides: Array<{ title: string }> } };
    srv.close();
    expect(n).toBe(2);
    expect(body.reply).toBe('Rest.');
    expect(body.draft.slides.map((s) => s.title)).toEqual(['One', 'Two', 'Three', 'Start free']);
  });
});

describe('anam per-webinar overrides', () => {
  it('uses the selected avatar, name and presenter prompt', async () => {
    let sent: { personaConfig: Record<string, string> } | null = null;
    const fake = (async (_u: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ sessionToken: 'tok' }), { status: 200 });
    }) as typeof fetch;
    await createAnamSessionToken({ ANAM_API_KEY: 'k', ANAM_AVATAR_ID: 'env-avatar' }, fake, { avatarId: 'picked', personaName: 'Don Matthews', systemPrompt: 'SELL', initialMessage: 'Welcome!' });
    expect(sent!.personaConfig).toMatchObject({ avatarId: 'picked', name: 'Don Matthews', systemPrompt: 'SELL', initialMessage: 'Welcome!' });
    await createAnamSessionToken({ ANAM_API_KEY: 'k', ANAM_AVATAR_ID: 'env-avatar' }, fake);
    expect(sent!.personaConfig.avatarId).toBe('env-avatar');
  });
});

describe('saved VIP persona identity', () => {
  it('loads the configured source and uses its exact assets with a webinar-only prompt', async () => {
    let sent: { personaConfig: Record<string, unknown> } | null = null;
    const fake = (async (u: string | URL | Request, init?: RequestInit) => {
      if (String(u).endsWith('/v1/personas/exact-persona')) {
        return new Response(JSON.stringify({ id: 'exact-persona', name: 'Don Matthews',
          avatar: { id: 'real-avatar' }, voice: { id: 'real-voice' }, llmId: 'real-llm',
          avatarModel: 'cara-4.1-express', directorNotes: { expressivity: 0.65 }, toolIds: ['private-tool'] }));
      }
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ sessionToken: 'tok' }));
    }) as typeof fetch;
    await createAnamSessionToken({ ANAM_API_KEY: 'k', ANAM_AVATAR_ID: 'wrong-avatar', ANAM_VOICE_ID: 'wrong-voice' }, fake, {
      sourcePersonaId: 'exact-persona', systemPrompt: 'VIP', initialMessage: 'Welcome!',
    });
    expect(sent!.personaConfig).toMatchObject({ type: 'ephemeral', personaId: 'exact-persona', avatarId: 'real-avatar',
      voiceId: 'real-voice', llmId: 'real-llm', systemPrompt: 'VIP', skipGreeting: false, initialMessage: 'Welcome!',
      avatarModel: 'cara-4.1-express', directorNotes: { expressivity: 0.65 } });
    expect(sent!.personaConfig).not.toHaveProperty('toolIds');
  });
});

describe('lead interest scoring', () => {
  const P = (text: string): LeadTurn => ({ role: 'presenter', text });
  const V = (text: string, ignored = false): LeadTurn => ({ role: 'viewer', text, ignored });
  it('starts low, climbs with detail, objections and buying signals', () => {
    const turns: LeadTurn[] = [P('How many calls do you miss a week?')];
    expect(scoreLeadInterest(turns).rating).toBe('low');
    turns.push(V("I'm a plumber, two trucks, I miss like 10 calls a week under a sink"));
    const mid = scoreLeadInterest(turns);
    expect(mid.rating).toBe('medium');
    expect(mid.reason).toMatch(/business details/);
    expect(mid.facts).toMatchObject({ businessType: 'plumber', teamSize: 'two trucks' });
    turns.push(P('Does that make sense?'), V('', true));
    expect(scoreLeadInterest(turns).facts.questionsIgnored).toBe(1);
    turns.push(P('Pricing?'), V("that's too expensive, money's tight"), P('Free plan...?'), V('ok what plan would you put me on and how do I start?'));
    const hot = scoreLeadInterest(turns);
    expect(hot.rating).toBe('high');
    expect(hot.facts.objections).toContain('price');
    expect(hot.facts.buyingSignals).toContain('asked how to start');
  });
  it('summarizes with plan recommendation and next step', () => {
    const s = buildLeadSummary([P('Calls?'), V('plumber, we miss 10 calls a week'), P('Price?'), V('too expensive'), P('?'), V('which plan should I start on?')]);
    expect(s.recommendedPlan).toMatch(/Free/);
    expect(s.recommendedPlan).toMatch(/Executive/);
    expect(s.nextStep.length).toBeGreaterThan(10);
  });
  it('silent attendee stays low', () => {
    expect(scoreLeadInterest([P('Q?'), V('', true), P('Q?'), V('', true)]).rating).toBe('low');
  });
});

describe('lead summary + tts routes', () => {
  it('stores the summary via the hook and caches TTS per line', async () => {
    const stored: unknown[] = [];
    let ttsCalls = 0;
    let ttsUrl = '';
    const fakeFetch = (async (u: string | URL | Request) => { ttsCalls += 1; ttsUrl = String(u); return new Response(new Uint8Array([1, 2, 3]), { status: 200 }); }) as typeof fetch;
    const app = express();
    app.use(express.json());
    app.use('/b', createWebinarBuilderRouter(async () => ({ content: 'x' }), { CARTESIA_API_KEY: 'k' }, {
      ttsCacheDir: mkdtempSync(join(tmpdir(), 'tts-')),
      request: fakeFetch,
      storeLeadSummary: async (summary, ref) => { stored.push({ summary, ref }); return { stored: true, where: 'test' }; },
    }));
    const srv = app.listen(0);
    const u = 'http://127.0.0.1:' + (srv.address() as AddressInfo).port;
    const post = (p: string, b: unknown) => fetch(u + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    const s = await (await post('/b/lead-summary', { history: [{ role: 'presenter', text: 'Q?' }, { role: 'viewer', text: 'how do I start?' }], sessionId: 's1' })).json() as { summary: { rating: string }; storage: { stored: boolean } };
    expect(s.storage.stored).toBe(true);
    expect(stored).toHaveLength(1);
    const a1 = await post('/b/tts', { text: 'Hello there.', avatar: 'marcus-cole' });
    const a2 = await post('/b/tts', { text: 'Hello there.', avatar: 'marcus-cole' });
    srv.close();
    expect(a1.headers.get('x-tts-cache')).toBe('miss');
    expect(a2.headers.get('x-tts-cache')).toBe('hit');
    expect(ttsCalls).toBe(1);
    expect(ttsUrl).toContain('api.cartesia.ai/tts/bytes');
  });
});

describe('Marcus Cole webinar persona (animated talking avatar)', () => {
  it('defaults Marcus to the saved "Marcus Cole webinar" persona, overridable or off by env', () => {
    expect(MARCUS_COLE_WEBINAR_PERSONA_ID).toBe('432b475d-5026-4699-a9bc-6869787b76dc');
    expect(resolveWebinarAvatar('', '', {}).anamPersonaId).toBe(MARCUS_COLE_WEBINAR_PERSONA_ID);
    expect(resolveWebinarAvatar('marcus-cole', '', {}).configured).toBe(true);
    expect(resolveWebinarAvatar('marcus-cole', '', { ANAM_PERSONA_ID_MARCUS_WEBINAR: 'other-persona' }).anamPersonaId).toBe('other-persona');
    expect(resolveWebinarAvatar('marcus-cole', '', { ANAM_PERSONA_ID_MARCUS_WEBINAR: 'off' }).anamPersonaId).toBeNull();
    expect(resolveWebinarAvatar('don-matthews', '', {}).anamPersonaId ?? null).toBeNull();
    expect(resolveWebinarAvatar('anam:xyz', '', {}).anamPersonaId ?? null).toBeNull();
  });

  it('skipGreeting override lets the stage drive speech', async () => {
    let sent: { personaConfig: Record<string, unknown> } | null = null;
    const fake = (async (u: string | URL | Request, init?: RequestInit) => {
      if (String(u).includes('/v1/personas/')) return new Response(JSON.stringify({ id: MARCUS_COLE_WEBINAR_PERSONA_ID, name: 'Marcus Cole webinar',
        avatar: { id: 'ef49736a' }, voice: { id: '22229e1c' }, llmId: 'llm', avatarModel: 'cara-4.1-express' }));
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ sessionToken: 'tok' }));
    }) as typeof fetch;
    await createAnamSessionToken({ ANAM_API_KEY: 'k' }, fake, { sourcePersonaId: MARCUS_COLE_WEBINAR_PERSONA_ID, skipGreeting: true });
    expect(sent!.personaConfig).toMatchObject({ personaId: MARCUS_COLE_WEBINAR_PERSONA_ID, avatarId: 'ef49736a', voiceId: '22229e1c', skipGreeting: true });
  });

  async function serve(env: Record<string, string | undefined>, request: typeof fetch) {
    const app = express();
    app.use(express.json());
    app.use('/b', createWebinarBuilderRouter(async () => ({ content: 'x' }), env, { request }));
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as AddressInfo).port;
    return { srv, post: (body: unknown) => fetch('http://127.0.0.1:' + port + '/b/avatar-session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) };
  }

  it('stage avatar-session mints a token from the Marcus webinar persona without tools', async () => {
    const seen: string[] = [];
    let sent: { personaConfig: Record<string, unknown> } | null = null;
    const fake = (async (u: string | URL | Request, init?: RequestInit) => {
      seen.push(String(u));
      if (String(u).includes('/v1/personas/')) return new Response(JSON.stringify({ id: MARCUS_COLE_WEBINAR_PERSONA_ID, name: 'Marcus Cole webinar',
        avatar: { id: 'ef49736a' }, voice: { id: '22229e1c' }, llmId: 'llm', avatarModel: 'cara-4.1-express', toolIds: ['private'] }));
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ sessionToken: 'stage-tok' }));
    }) as typeof fetch;
    const { srv, post } = await serve({ ANAM_API_KEY: 'k', ANAM_AVATAR_ID: 'env-avatar' }, fake);
    try {
      const res = await post({ avatar: 'marcus-cole' });
      expect(await res.json()).toMatchObject({ available: true, sessionToken: 'stage-tok', personaId: MARCUS_COLE_WEBINAR_PERSONA_ID });
      expect(seen[0]).toContain('/v1/personas/' + MARCUS_COLE_WEBINAR_PERSONA_ID);
      expect(sent!.personaConfig).toMatchObject({ personaId: MARCUS_COLE_WEBINAR_PERSONA_ID, avatarId: 'ef49736a', skipGreeting: true });
      expect(sent!.personaConfig).not.toHaveProperty('toolIds');
    } finally { srv.close(); }
  });

  it('stage avatar-session falls back cleanly when Anam is not configured or fails', async () => {
    let calls = 0;
    const failing = (async () => { calls += 1; return new Response('nope', { status: 500 }); }) as typeof fetch;
    const a = await serve({}, failing);
    try { expect(await (await a.post({ avatar: 'marcus-cole' })).json()).toMatchObject({ available: false }); expect(calls).toBe(0); } finally { a.srv.close(); }
    const b = await serve({ ANAM_API_KEY: 'k' }, failing);
    try { expect(await (await b.post({ avatar: 'marcus-cole' })).json()).toMatchObject({ available: false }); } finally { b.srv.close(); }
    const c = await serve({ ANAM_API_KEY: 'k', AVATAR_PROVIDER: 'tavus' }, failing);
    try { expect(await (await c.post({ avatar: 'marcus-cole' })).json()).toMatchObject({ available: false }); } finally { c.srv.close(); }
  });
});
