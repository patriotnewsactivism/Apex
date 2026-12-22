// Webinar builder admin routes: AI walkthrough assistant + sales presenter
// rehearsal + avatar presets. Stateless: the portal sends its draft and gets
// the edited draft back; saving goes through the existing catalog routes.
// No DB writes, no external sends, no avatar/TTS spend here.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Router } from 'express';
import { createAnamSessionToken, webinarAvatarProvider } from './anam-session.js';
import { z } from 'zod';
import {
  applyWebinarBuilderOps,
  buildWebinarBuilderSystemPrompt,
  buildWebinarPresenterSystemPrompt,
  buildWebinarPresenterMessages,
  cleanPresenterSpeech,
  normalizeWebinarDraft,
  parseWebinarBuilderReply,
  resolveWebinarAvatar,
  WEBINAR_AVATAR_PRESETS,
  BUILDMYBOT_FACTS_SOURCE,
  buildLeadSummary,
  scoreLeadInterest,
  type LeadScorePoint,
  type LeadSummary,
  type LLMMessage,
  type PresenterHistoryTurn,
  type WebinarDraft,
} from '@workspace/core';

export type WebinarBuilderCompletion = (
  messages: LLMMessage[],
  conversationId: string,
) => Promise<{ content: string; model?: string; servedModel?: string; costUsd?: number | null }>;

const historySchema = z.array(z.object({
  role: z.enum(['user', 'assistant', 'presenter', 'viewer']),
  text: z.string().max(4000),
  ignored: z.boolean().optional(),
})).max(80).optional();

const assistSchema = z.object({
  draft: z.record(z.unknown()).optional(),
  message: z.string().trim().min(1).max(4000),
  history: historySchema,
});

const rehearseSchema = z.object({
  draft: z.record(z.unknown()),
  slideIndex: z.number().int().min(0).max(39).default(0),
  message: z.string().trim().max(1200).optional(),
  history: historySchema,
  mode: z.enum(['rehearsal', 'live']).optional(),
  brief: z.boolean().optional(),
  autoAdvance: z.boolean().optional(),
  /** The viewer stayed silent after the presenter's question. */
  ignored: z.boolean().optional(),
});

const leadSummarySchema = z.object({
  history: historySchema,
  scoreHistory: z.array(z.object({ turn: z.number(), score: z.number(), rating: z.enum(['high', 'medium', 'low']), reason: z.string().max(400) })).max(200).optional(),
  sessionId: z.string().max(120).optional(),
  attendeeId: z.string().max(120).optional(),
});

const ttsSchema = z.object({
  text: z.string().trim().min(1).max(1500),
  avatar: z.string().max(120).optional(),
});

export type WebinarLeadSummaryStore = (summary: LeadSummary, ref: { sessionId?: string; attendeeId?: string }) => Promise<{ stored: boolean; where: string }>;

export interface WebinarBuilderOptions {
  /** Persists end-of-session lead summaries with the session/attendee record. */
  storeLeadSummary?: WebinarLeadSummaryStore;
  /** Disk cache for presenter TTS so each line is synthesized once. */
  ttsCacheDir?: string;
  request?: typeof fetch;
  /** Hard cap on characters this router may send to the TTS provider (process lifetime). */
  ttsMaxCharacters?: number;
}

const MAX_BUILD_ROUNDS = 4;

export function presenterHistory(history: Array<{ role: string; text: string; ignored?: boolean }> | undefined): PresenterHistoryTurn[] {
  return (history ?? []).map((t) => ({
    role: t.role === 'presenter' || t.role === 'assistant' ? 'presenter' as const : 'viewer' as const,
    text: t.text,
    ...(t.ignored ? { ignored: true } : {}),
  }));
}

function avatarImageEnv(id: string): string {
  return 'WEBINAR_AVATAR_IMAGE_' + id.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

export function createWebinarBuilderRouter(
  complete: WebinarBuilderCompletion,
  env: Record<string, string | undefined> = process.env,
  options: WebinarBuilderOptions = {},
) {
  const router = Router();
  const request = options.request ?? fetch;
  let ttsCharsUsed = 0;
  const ttsDir = options.ttsCacheDir ?? env.WEBINAR_TTS_CACHE_DIR ?? join(process.cwd(), 'data', 'webinar-tts');

  router.get('/avatars', (_req, res) => {
    res.json({
      avatars: WEBINAR_AVATAR_PRESETS.map((preset) => {
        const resolved = resolveWebinarAvatar(preset.id === 'custom' ? 'anam:' : preset.id, null, env);
        return {
          id: preset.id,
          label: preset.label,
          hostName: preset.hostName,
          provider: preset.provider,
          description: preset.description,
          isDefault: Boolean(preset.isDefault),
          configured: preset.id === 'custom' ? true : resolved.configured,
          brandVoice: preset.brandVoice ?? null,
          imageUrl: env[avatarImageEnv(preset.id)] || null,
        };
      }),
      factsSource: BUILDMYBOT_FACTS_SOURCE,
    });
  });

  router.post('/assist', async (req, res) => {
    const parsed = assistSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const draft = normalizeWebinarDraft((parsed.data.draft ?? {}) as Partial<WebinarDraft>);
    const messages: LLMMessage[] = [{ role: 'system', content: buildWebinarBuilderSystemPrompt(draft) }];
    for (const turn of (parsed.data.history ?? []).slice(-12)) {
      messages.push({ role: turn.role === 'assistant' || turn.role === 'presenter' ? 'assistant' : 'user', content: turn.text });
    }
    messages.push({ role: 'user', content: parsed.data.message });
    // Models with small output caps build in batches of <=4 blocks; keep
    // going (bounded) while the model says "more" or its reply was cut off.
    let current = draft;
    const applied: string[] = [];
    const rejected: string[] = [];
    let reply = '';
    let model: string | null = null;
    let costUsd = 0;
    let sawCost = false;
    for (let round = 0; round < MAX_BUILD_ROUNDS; round += 1) {
      let response;
      try {
        response = await complete(messages, 'webinar-builder');
      } catch (error) {
        if (round === 0) {
          return res.status(502).json({ error: 'The AI assistant is unavailable right now: ' + (error instanceof Error ? error.message : String(error)) });
        }
        break;
      }
      model = response.servedModel ?? response.model ?? model;
      if (typeof response.costUsd === 'number') { costUsd += response.costUsd; sawCost = true; }
      const parsed = parseWebinarBuilderReply(response.content);
      const result = applyWebinarBuilderOps(current, parsed.ops);
      current = result.draft;
      applied.push(...result.applied);
      rejected.push(...result.rejected);
      reply = parsed.reply || reply;
      const keepGoing = (parsed.more || (parsed.truncated && parsed.ops.length > 0)) && result.applied.length > 0;
      if (!keepGoing) break;
      messages[0] = { role: 'system', content: buildWebinarBuilderSystemPrompt(current) };
      messages.push({ role: 'assistant', content: JSON.stringify({ reply: parsed.reply, ops: parsed.ops.length + ' ops applied' }) });
      messages.push({
        role: 'user',
        content: 'Continue the original request. The draft above now has ' + current.slides.length + ' blocks and already includes everything applied so far. Add ONLY what is still missing (at most 4 blocks), never duplicate a topic that is already covered, and respect the size he asked for. If nothing is missing, reply with "ops": [] and "more": false. Your "reply" should summarize the whole finished build for Matthew.',
      });
    }
    return res.json({
      reply,
      draft: current,
      applied,
      rejected,
      model,
      costUsd: sawCost ? costUsd : null,
    });
  });

  router.post('/rehearse', async (req, res) => {
    const parsed = rehearseSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const draft = normalizeWebinarDraft(parsed.data.draft as Partial<WebinarDraft>);
    const avatar = resolveWebinarAvatar(draft.hostAvatar, draft.hostName, env);
    const messages = buildWebinarPresenterMessages(
      draft,
      avatar.hostName,
      parsed.data.slideIndex,
      presenterHistory(parsed.data.history),
      parsed.data.ignored ? null : (parsed.data.message ?? null),
      parsed.data.mode ?? 'rehearsal',
      { brief: parsed.data.brief, autoAdvance: parsed.data.autoAdvance },
    ) as LLMMessage[];
    // Live lead-interest score over the whole conversation incl. this turn.
    const turns = presenterHistory(parsed.data.history);
    if (parsed.data.ignored) turns.push({ role: 'viewer', text: '', ignored: true });
    else if (parsed.data.message) turns.push({ role: 'viewer', text: parsed.data.message });
    const lead = scoreLeadInterest(turns);
    let response;
    try {
      response = await complete(messages, 'webinar-rehearsal');
    } catch (error) {
      return res.status(502).json({ error: 'The AI presenter is unavailable right now: ' + (error instanceof Error ? error.message : String(error)) });
    }
    const say = cleanPresenterSpeech(response.content);
    return res.json({
      say,
      askedQuestion: /\?/.test(say),
      lead,
      slideIndex: Math.min(parsed.data.slideIndex, Math.max(0, draft.slides.length - 1)),
      presenter: { name: avatar.hostName, avatar: avatar.preset.id, configured: avatar.configured },
      model: response.servedModel ?? response.model ?? null,
      costUsd: response.costUsd ?? null,
    });
  });

  router.post('/lead-summary', async (req, res) => {
    const parsed = leadSummarySchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const summary = buildLeadSummary(presenterHistory(parsed.data.history), (parsed.data.scoreHistory ?? []) as LeadScorePoint[]);
    let storage: { stored: boolean; where: string } = { stored: false, where: 'not stored (no session)' };
    if (options.storeLeadSummary && (parsed.data.sessionId || parsed.data.attendeeId)) {
      try {
        storage = await options.storeLeadSummary(summary, { sessionId: parsed.data.sessionId, attendeeId: parsed.data.attendeeId });
      } catch (error) {
        storage = { stored: false, where: 'store failed: ' + (error instanceof Error ? error.message : String(error)) };
      }
    }
    return res.json({ summary, storage });
  });

  // Presenter voice. Marcus Cole = Cartesia voice 483cb366-bcaa-407d-a934-6361eca15f44
  // (the voice his Anam avatar uses) at natural pitch/speed: no speed, pitch,
  // tempo or stretch processing. Each distinct line is synthesized once and
  // served from the disk cache afterwards.
  // Animated talking avatar for the hands-free stage. Marcus Cole streams the saved
  // "Marcus Cole webinar" persona (432b475d-...) by default. Minting a token does not
  // start a paid stream; the browser starts streaming only when the run starts.
  // Any failure returns available:false so the stage falls back to the still image + TTS.
  router.post('/avatar-session', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as { avatar?: unknown; draft?: unknown };
    const avatarId = typeof body.avatar === 'string' ? body.avatar : null;
    if (webinarAvatarProvider(env) !== 'anam') return res.json({ available: false, reason: 'Anam host is not enabled.' });
    if (!env.ANAM_API_KEY) return res.json({ available: false, reason: 'ANAM_API_KEY is not configured.' });
    const avatar = resolveWebinarAvatar(avatarId, null, env);
    const sourcePersonaId = avatar.preset.id === 'marcus-cole' && !/^anam:/i.test(String(avatarId ?? '')) ? avatar.anamPersonaId ?? null : null;
    if (!sourcePersonaId && !avatar.anamAvatarId) return res.json({ available: false, reason: 'No Anam avatar configured for this presenter.' });
    let systemPrompt: string | null = null;
    try {
      if (body.draft && typeof body.draft === 'object') {
        const draft = normalizeWebinarDraft(body.draft as Partial<WebinarDraft>);
        if (draft.slides.length > 0) systemPrompt = buildWebinarPresenterSystemPrompt(draft, avatar.hostName, 'live');
      }
    } catch { systemPrompt = null; }
    try {
      const sessionToken = await createAnamSessionToken(env, request, {
        avatarId: avatar.anamAvatarId,
        voiceId: avatar.anamVoiceId,
        sourcePersonaId,
        personaName: avatar.hostName,
        systemPrompt,
        skipGreeting: true,
      });
      return res.json({ available: true, sessionToken, personaId: sourcePersonaId, presenterName: avatar.hostName });
    } catch (error) {
      console.warn('[webinar] stage avatar session failed:', error instanceof Error ? error.message : String(error));
      return res.json({ available: false, reason: 'Video avatar unavailable; using the still image and voice.' });
    }
  });

  router.post('/tts', async (req, res) => {
    const parsed = ttsSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const avatar = resolveWebinarAvatar(parsed.data.avatar, null, env);
    const voice = avatar.preset.brandVoice;
    if (!voice?.voiceId) return res.status(409).json({ error: 'No presenter voice configured for this avatar.' });
    const cartesia = voice.provider === 'cartesia';
    const model = cartesia ? (env.WEBINAR_CARTESIA_MODEL || voice.modelId || 'sonic-3.6') : (env.WEBINAR_TTS_MODEL || 'eleven_turbo_v2_5');
    const key = createHash('sha256').update(voice.provider + '|' + voice.voiceId + '|' + model + '|' + parsed.data.text).digest('hex').slice(0, 32);
    const file = join(ttsDir, key + '.mp3');
    res.setHeader('Content-Type', 'audio/mpeg');
    try {
      const cached = await readFile(file);
      res.setHeader('X-TTS-Cache', 'hit');
      return res.send(cached);
    } catch { /* miss */ }
    const apiKey = cartesia ? env.CARTESIA_API_KEY : env.ELEVENLABS_API_KEY;
    if (!apiKey) return res.status(503).json({ error: (cartesia ? 'CARTESIA_API_KEY' : 'ELEVENLABS_API_KEY') + ' is not configured.' });
    const cap = options.ttsMaxCharacters ?? Number(env.WEBINAR_TTS_MAX_CHARACTERS || 0);
    if (cap > 0 && ttsCharsUsed + parsed.data.text.length > cap) {
      return res.status(429).json({ error: 'Presenter voice budget reached (' + ttsCharsUsed + '/' + cap + ' characters); captions only.' });
    }
    ttsCharsUsed += parsed.data.text.length;
    const response = cartesia
      ? await request('https://api.cartesia.ai/tts/bytes', {
          method: 'POST',
          headers: { 'X-API-Key': apiKey, 'Cartesia-Version': env.CARTESIA_API_VERSION || '2025-04-16', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model_id: model,
            transcript: parsed.data.text,
            voice: { mode: 'id', id: voice.voiceId },
            output_format: { container: 'mp3', sample_rate: 44100, bit_rate: 128000 },
            language: 'en',
          }),
          signal: AbortSignal.timeout(60000),
        })
      : await request('https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(voice.voiceId) + '?output_format=mp3_44100_128', {
          method: 'POST',
          headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
          body: JSON.stringify({ text: parsed.data.text, model_id: model }),
          signal: AbortSignal.timeout(60000),
        });
    if (!response.ok) return res.status(502).json({ error: (cartesia ? 'Cartesia' : 'ElevenLabs') + ' TTS failed (' + response.status + ').' });
    const audio = Buffer.from(await response.arrayBuffer());
    await mkdir(ttsDir, { recursive: true });
    await writeFile(file, audio);
    res.setHeader('X-TTS-Cache', 'miss');
    res.setHeader('X-TTS-Characters', String(parsed.data.text.length));
    return res.send(audio);
  });

  return router;
}
