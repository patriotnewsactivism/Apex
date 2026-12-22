// Webinar builder + AI sales presenter — pure logic.
//
// The APEX back portal edits a webinar draft (title, content blocks, avatar,
// CTA). An AI walkthrough assistant turns Matthew's plain-language requests
// into structured edit operations that are applied here deterministically, so
// the model never writes the catalog row directly. The AI presenter prompt is
// built from the draft plus a reviewed BuildMyBot fact pack, so the sales
// pitch only uses claims the product and pricing actually back up.
//
// Everything here is deterministic and unit-tested; routes own LLM calls and
// persistence.

import { webinarSlugify, type WebinarCatalogInput, type WebinarSlide } from './webinar-platform.js';

// ── Content blocks ───────────────────────────────────────────────────────────

export type WebinarBlockType = 'slide' | 'text' | 'media' | 'cta' | 'pricing';
export const WEBINAR_BLOCK_TYPES: readonly WebinarBlockType[] = ['slide', 'text', 'media', 'cta', 'pricing'];

export function webinarBlockType(value: unknown): WebinarBlockType {
  const v = String(value ?? '').trim().toLowerCase();
  return (WEBINAR_BLOCK_TYPES as readonly string[]).includes(v) ? (v as WebinarBlockType) : 'slide';
}

/** A fresh block with sensible defaults for its type. */
export function newWebinarBlock(type: WebinarBlockType, partial: Partial<WebinarSlide> = {}): WebinarSlide {
  const defaults: Record<WebinarBlockType, Partial<WebinarSlide>> = {
    slide: { title: 'New slide', kicker: 'Section', bullets: [] },
    text: { title: 'Talking point', kicker: 'Story', bullets: [] },
    media: { title: 'Demo video', kicker: 'Watch', mediaKind: 'video', bullets: [] },
    cta: { title: 'Start on the Free plan', kicker: 'Next step', ctaLabel: 'Start on the Free plan', ctaUrl: 'https://buildmybot.app', bullets: [] },
    pricing: { title: 'Plans and pricing', kicker: 'Pricing', bullets: [] },
  };
  const base = { ...defaults[type], ...partial };
  return {
    id: webinarSlugify(String(partial.id ?? partial.title ?? base.title ?? type)),
    title: String(base.title ?? 'Untitled'),
    kicker: String(base.kicker ?? ''),
    durationSeconds: Number(base.durationSeconds ?? 60) || 60,
    bullets: Array.isArray(base.bullets) ? base.bullets.map(String) : [],
    narration: String(base.narration ?? ''),
    blockType: type,
    ...(base.mediaUrl ? { mediaUrl: String(base.mediaUrl) } : {}),
    ...(base.mediaKind ? { mediaKind: base.mediaKind } : {}),
    ...(base.ctaLabel ? { ctaLabel: String(base.ctaLabel) } : {}),
    ...(base.ctaUrl ? { ctaUrl: String(base.ctaUrl) } : {}),
    ...(base.engagementPrompt ? { engagementPrompt: String(base.engagementPrompt) } : {}),
  };
}

// ── Selectable presenter avatars ─────────────────────────────────────────────
// Reuses the Anam integration already wired for the webinar room. A preset's
// avatar ID comes from an env var (no IDs in code); "custom" stores a pasted
// Anam avatar ID on the webinar as hostAvatar = "anam:<id>". No Tavus.

export interface WebinarAvatarPreset {
  id: string;
  label: string;
  hostName: string;
  provider: 'anam';
  /** Env var holding this preset's Anam avatar ID. */
  avatarIdEnv?: string;
  /** Env var holding this preset's Anam voice ID (optional). */
  voiceIdEnv?: string;
  /** Env var holding this preset's saved Anam persona ID (optional). */
  personaIdEnv?: string;
  /** Saved Anam persona used when the env var is unset. */
  defaultPersonaId?: string;
  /** Brand voice of record for the presenter (used by TTS fallbacks). */
  brandVoice?: { provider: 'cartesia' | 'elevenlabs'; voiceId: string; modelId?: string; note: string };
  description: string;
  isDefault?: boolean;
}

export const MARCUS_COLE_ELEVENLABS_VOICE_ID = 'vct5dOzOK7dvAdTTdERx';
/** Marcus Cole's Cartesia voice (Matthew, Dec 15 2026). Webinar TTS uses this, not ElevenLabs. */
export const MARCUS_COLE_CARTESIA_VOICE_ID = '483cb366-bcaa-407d-a934-6361eca15f44';
/** Don Matthews's verified Cartesia voice of record (Anam Don Matthews - Green Screen). */
/**
 * Anam persona "Marcus Cole webinar" (Matthew, Dec 22 2026): avatar ef49736a… "Marcus Cole"
 * (cara-4.1-express) with its attached Cartesia voice. Used as the saved source persona so the
 * webinar shows Marcus as an animated talking avatar. Override with ANAM_PERSONA_ID_MARCUS_WEBINAR;
 * set it to "off" to disable the saved persona and use ANAM_AVATAR_ID / ANAM_VOICE_ID instead.
 */
export const MARCUS_COLE_WEBINAR_PERSONA_ID = '432b475d-5026-4699-a9bc-6869787b76dc';
export const DON_MATTHEWS_CARTESIA_VOICE_ID = 'fdcfd8ce-093c-4c84-8463-2c201de10066';

export const WEBINAR_AVATAR_PRESETS: readonly WebinarAvatarPreset[] = [
  {
    id: 'marcus-cole',
    label: 'Marcus Cole (default)',
    hostName: 'Marcus Cole',
    provider: 'anam',
    avatarIdEnv: 'ANAM_AVATAR_ID',
    voiceIdEnv: 'ANAM_VOICE_ID',
    personaIdEnv: 'ANAM_PERSONA_ID_MARCUS_WEBINAR',
    defaultPersonaId: MARCUS_COLE_WEBINAR_PERSONA_ID,
    brandVoice: {
      provider: 'cartesia',
      voiceId: MARCUS_COLE_CARTESIA_VOICE_ID,
      modelId: 'sonic-3.6',
      note: 'Official Marcus Cole voice. Natural pitch and speed only: no pitch, tempo, or time-stretch processing.',
    },
    description: 'AI anchor avatar. Uses the Anam avatar already configured for the webinar room.',
    isDefault: true,
  },
  {
    id: 'don-matthews',
    label: 'Don Matthews',
    hostName: 'Don Matthews',
    provider: 'anam',
    avatarIdEnv: 'ANAM_AVATAR_ID_DON_MATTHEWS',
    voiceIdEnv: 'ANAM_VOICE_ID_DON_MATTHEWS',
    brandVoice: { provider: 'cartesia', voiceId: DON_MATTHEWS_CARTESIA_VOICE_ID, modelId: 'sonic-3.6', note: 'Official Don Matthews voice, natural pitch and speed.' },
    description: 'Don Matthews avatar. Set ANAM_AVATAR_ID_DON_MATTHEWS to enable.',
  },
  {
    id: 'custom',
    label: 'Custom Anam avatar (paste ID)',
    hostName: 'Your AI presenter',
    provider: 'anam',
    description: 'Any Anam avatar: paste its avatar ID in the portal.',
  },
];

export const DEFAULT_WEBINAR_AVATAR_ID = 'marcus-cole';

export interface ResolvedWebinarAvatar {
  preset: WebinarAvatarPreset;
  hostName: string;
  /** Anam avatar ID to stream, or null when not configured. */
  anamAvatarId: string | null;
  anamVoiceId: string | null;
  /** Saved Anam persona to stream (Marcus Cole webinar persona by default), or null. */
  anamPersonaId?: string | null;
  configured: boolean;
}

/** hostAvatar is a preset id ("marcus-cole"), "anam:<avatarId>", or empty (default). */
export function resolveWebinarAvatar(
  hostAvatar: string | null | undefined,
  hostName: string | null | undefined,
  env: Record<string, string | undefined> = {},
): ResolvedWebinarAvatar {
  const raw = String(hostAvatar ?? '').trim();
  if (/^anam:/i.test(raw)) {
    const id = raw.slice(5).trim() || null;
    // Keep a custom avatar associated with Don's own configured voice instead of the legacy Marcus fallback.
    const donAvatarId = String(env.ANAM_AVATAR_ID_DON_MATTHEWS ?? '').trim();
    const isDon = Boolean(id && donAvatarId && id === donAvatarId);
    const preset = WEBINAR_AVATAR_PRESETS.find((p) => p.id === (isDon ? 'don-matthews' : 'custom'))!;
    return {
      preset,
      hostName: String(hostName ?? '').trim() || preset.hostName,
      anamAvatarId: id,
      anamVoiceId: isDon ? String(env.ANAM_VOICE_ID_DON_MATTHEWS ?? '').trim() || null : null,
      anamPersonaId: null,
      configured: Boolean(id),
    };
  }
  const preset = WEBINAR_AVATAR_PRESETS.find((p) => p.id === raw)
    ?? WEBINAR_AVATAR_PRESETS.find((p) => p.id === DEFAULT_WEBINAR_AVATAR_ID)!;
  const anamAvatarId = preset.avatarIdEnv ? String(env[preset.avatarIdEnv] ?? '').trim() || null : null;
  const anamVoiceId = preset.voiceIdEnv ? String(env[preset.voiceIdEnv] ?? '').trim() || null : null;
  const personaEnv = preset.personaIdEnv ? String(env[preset.personaIdEnv] ?? '').trim() : '';
  const anamPersonaId = personaEnv.toLowerCase() === 'off' ? null : (personaEnv || preset.defaultPersonaId || null);
  const name = String(hostName ?? '').trim();
  return {
    preset,
    // A legacy default host name ("Don") never overrides the preset's name.
    hostName: name && name !== 'Don' ? name : preset.hostName,
    anamAvatarId,
    anamVoiceId,
    anamPersonaId,
    configured: Boolean(anamAvatarId || anamPersonaId),
  };
}

// ── Reviewed BuildMyBot fact pack ────────────────────────────────────────────
// Source: patriotnewsactivism/buildmybot2 constants.ts PLANS and the landing
// page FAQ (main @ c038169, 2026-12-11), plus the in-app sales playbook.
// Update here when pricing changes; the presenter may only claim what is here.

export const BUILDMYBOT_FACTS_SOURCE = 'buildmybot2 main @ c038169 constants.ts PLANS + live buildmybot.app /pricing and /voice-agent, verified 2026-12-15 (Atlas fact sheet BuildMyBot-Plans-Fact-Sheet-2026-12-15)';

export const BUILDMYBOT_SALES_FACTS = [
  'WHAT IT IS: BuildMyBot (buildmybot.app) lets a business build and deploy its own AI website chat agent in minutes with no code. It is trained on the business\'s own website pages and PDFs, answers visitors 24/7, and captures leads.',
  'PLANS (all billed monthly; there is NO annual billing option and NO annual discount):',
  '- Free: $0, no credit card. 1 bot, 250 conversations/month, website widget, basic FAQs and lead capture.',
  '- Starter: $29/month. 1 bot, 750 conversations/month, website + landing page embeds, training on multiple pages and PDFs, office-hours and scheduling rules, website chat lead-capture alerts, basic analytics, email support.',
  '- Professional: $99/month (most popular). 5 bots for multiple brands, 5,000 conversations/month, multi-language option, lead management dashboard, API access and webhooks, priority support.',
  '- Executive: $199/month. 10 bots, 30,000 conversations/month, and the AI voice/phone agent with 250 phone minutes/month included, then $0.50/min. IMPORTANT: voice plans are not on sale on the public pricing page yet ("voice coming soon"). You may describe Executive accurately, but do NOT push checkout for it; offer to put the prospect on the voice agent list instead.',
  '- Enterprise exists for large organizations; do not pitch it in this webinar.',
  'GUARANTEE: every paid plan includes a 14-day money-back guarantee. The Free plan needs no credit card.',
  'THERE IS NO FREE TRIAL. The way to try it is to start on the Free plan ($0, no card).',
  'PHONE vs CHAT (critical): only Executive and Enterprise include the voice/phone agent. Free, Starter and Professional are website chat agents; they do NOT answer phone calls. On phone calls the voice agent does NOT book jobs or appointments and does NOT send hot-lead alerts today. A website chat agent catches the leads that come through the website, day and night.',
  'BUYABLE TODAY: Free, Starter and Professional. The main buyable path is start on the Free plan, or Professional at $99 for more bots and volume.',
  'NOT CLAIMED (never say these): a free trial, annual billing or annual discounts, booking appointments or jobs, hot-lead texts from phone calls, "works on any phone line", integrations with specific apps, setup by a human team, specific customer results or percentages, any phone number.',
  'CONTACT: send people to buildmybot.app. Do NOT give any phone number.',
  'WHY NOT JUST CHATGPT (true contrasts only): ChatGPT is a general assistant for the person typing into it. BuildMyBot is an agent for the business\'s own customers: trained on that business\'s pages and PDFs, living on its website, answering visitors 24/7, capturing leads and alerting the owner about website chat leads, following office hours and scheduling rules. The owner does not have to build, host, or maintain anything.',
].join('\n');

// ── Builder operations ───────────────────────────────────────────────────────

export type WebinarBuilderOp =
  | { op: 'set_title'; title: string }
  | { op: 'set_description'; description: string }
  | { op: 'set_topic'; topic: string }
  | { op: 'set_cta'; label?: string; url?: string }
  | { op: 'set_avatar'; avatar: string; hostName?: string }
  | { op: 'add_block'; block: Partial<WebinarSlide> & { blockType?: string }; position?: number }
  | { op: 'update_block'; slide: number; patch: Partial<WebinarSlide> & { blockType?: string } }
  | { op: 'remove_block'; slide: number }
  | { op: 'move_block'; from: number; to: number }
  | { op: 'replace_blocks'; blocks: Array<Partial<WebinarSlide> & { blockType?: string }> };

export interface WebinarDraft extends WebinarCatalogInput {
  slides: WebinarSlide[];
}

export interface ApplyOpsResult {
  draft: WebinarDraft;
  applied: string[];
  rejected: string[];
}

const MAX_BLOCKS = 40;

function str(value: unknown, max: number): string {
  return String(value ?? '').trim().slice(0, max);
}

function blockFrom(input: Partial<WebinarSlide> & { blockType?: string }, fallbackTitle: string): WebinarSlide {
  const type = webinarBlockType(input.blockType);
  return newWebinarBlock(type, {
    ...input,
    title: str(input.title, 180) || (type === 'cta' && input.ctaLabel ? str(input.ctaLabel, 180) : fallbackTitle),
    kicker: str(input.kicker, 80),
    narration: str(input.narration, 4000),
    bullets: Array.isArray(input.bullets) ? input.bullets.map((b) => str(b, 300)).filter(Boolean).slice(0, 8) : [],
    durationSeconds: Math.min(3600, Math.max(10, Math.round(Number(input.durationSeconds) || 60))),
    mediaUrl: input.mediaUrl ? str(input.mediaUrl, 500) : undefined,
    mediaKind: input.mediaKind === 'image' ? 'image' : input.mediaKind === 'video' ? 'video' : undefined,
    ctaLabel: input.ctaLabel ? str(input.ctaLabel, 80) : undefined,
    ctaUrl: input.ctaUrl ? str(input.ctaUrl, 500) : undefined,
  });
}

function uniqueIds(slides: WebinarSlide[]): WebinarSlide[] {
  const seen = new Set<string>();
  return slides.map((s, i) => {
    let id = s.id || 'block-' + (i + 1);
    while (seen.has(id)) id = id + '-' + (i + 1);
    seen.add(id);
    return { ...s, id };
  });
}

/** Normalize a draft coming from the browser. */
export function normalizeWebinarDraft(input: Partial<WebinarDraft> | null | undefined): WebinarDraft {
  const d = input ?? {};
  const slides = Array.isArray(d.slides) ? d.slides.slice(0, MAX_BLOCKS).map((s, i) => blockFrom(s as never, 'Slide ' + (i + 1))) : [];
  return {
    ...d,
    title: str(d.title, 180),
    description: str(d.description, 1000),
    topic: str(d.topic, 180),
    hostName: str(d.hostName, 80),
    hostAvatar: str(d.hostAvatar, 120) || DEFAULT_WEBINAR_AVATAR_ID,
    avatarProvider: 'anam',
    ctaLabel: str(d.ctaLabel, 80),
    ctaUrl: str(d.ctaUrl, 500),
    slides: uniqueIds(slides),
  };
}

/**
 * Apply model-proposed edits. Slide numbers are 1-based, matching what the
 * model sees. Invalid operations are rejected with a reason, never thrown.
 */
export function applyWebinarBuilderOps(draftInput: WebinarDraft, ops: unknown[]): ApplyOpsResult {
  const draft = normalizeWebinarDraft(draftInput);
  const applied: string[] = [];
  const rejected: string[] = [];
  const slides = [...draft.slides];
  const inRange = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= slides.length;

  for (const raw of Array.isArray(ops) ? ops.slice(0, 60) : []) {
    const op = (raw ?? {}) as Record<string, unknown>;
    switch (op.op) {
      case 'set_title': {
        const title = str(op.title, 180);
        if (title.length < 3) { rejected.push('set_title: title too short'); break; }
        draft.title = title; applied.push('Title set to "' + title + '"'); break;
      }
      case 'set_description':
        draft.description = str(op.description, 1000); applied.push('Description updated'); break;
      case 'set_topic':
        draft.topic = str(op.topic, 180); applied.push('Topic updated'); break;
      case 'set_cta':
        if (op.label !== undefined) draft.ctaLabel = str(op.label, 80);
        if (op.url !== undefined) draft.ctaUrl = str(op.url, 500);
        applied.push('Call to action updated'); break;
      case 'set_avatar': {
        const avatar = str(op.avatar, 120);
        const known = WEBINAR_AVATAR_PRESETS.some((p) => p.id === avatar) || /^anam:.+/i.test(avatar);
        if (!known) { rejected.push('set_avatar: unknown avatar "' + avatar + '"'); break; }
        draft.hostAvatar = avatar;
        if (op.hostName !== undefined) draft.hostName = str(op.hostName, 80);
        else draft.hostName = '';
        applied.push('Presenter avatar set to ' + avatar); break;
      }
      case 'add_block': {
        if (slides.length >= MAX_BLOCKS) { rejected.push('add_block: limit of ' + MAX_BLOCKS + ' blocks'); break; }
        const block = blockFrom((op.block ?? {}) as never, 'Slide ' + (slides.length + 1));
        const pos = Number(op.position);
        const index = Number.isInteger(pos) && pos >= 1 && pos <= slides.length + 1 ? pos - 1 : slides.length;
        slides.splice(index, 0, block);
        applied.push('Added ' + block.blockType + ' "' + block.title + '" at #' + (index + 1)); break;
      }
      case 'update_block': {
        if (!inRange(op.slide)) { rejected.push('update_block: no slide #' + String(op.slide)); break; }
        const i = (op.slide as number) - 1;
        const current = slides[i]!;
        const patch = (op.patch ?? {}) as Record<string, unknown>;
        slides[i] = blockFrom({ ...current, ...patch, id: current.id } as never, current.title);
        applied.push('Updated #' + (i + 1) + ' "' + slides[i]!.title + '"'); break;
      }
      case 'remove_block': {
        if (!inRange(op.slide)) { rejected.push('remove_block: no slide #' + String(op.slide)); break; }
        const [gone] = slides.splice((op.slide as number) - 1, 1);
        applied.push('Removed "' + gone!.title + '"'); break;
      }
      case 'move_block': {
        if (!inRange(op.from) || !inRange(op.to)) { rejected.push('move_block: out of range'); break; }
        const [moved] = slides.splice((op.from as number) - 1, 1);
        slides.splice((op.to as number) - 1, 0, moved!);
        applied.push('Moved "' + moved!.title + '" to #' + String(op.to)); break;
      }
      case 'replace_blocks': {
        const blocks = Array.isArray(op.blocks) ? op.blocks.slice(0, MAX_BLOCKS) : [];
        if (blocks.length === 0) { rejected.push('replace_blocks: no blocks'); break; }
        slides.splice(0, slides.length, ...blocks.map((b, i) => blockFrom(b as never, 'Slide ' + (i + 1))));
        applied.push('Built ' + slides.length + ' blocks'); break;
      }
      default:
        rejected.push('unknown op ' + JSON.stringify(op.op ?? null));
    }
  }
  draft.slides = uniqueIds(slides);
  return { draft, applied, rejected };
}

/** Pull {"reply": ..., "ops": [...]} out of a model response (fenced or bare). */
export interface ParsedBuilderReply {
  reply: string;
  ops: unknown[];
  /** Model asked to keep going (it builds at most 4 blocks per reply). */
  more?: boolean;
  /** Reply was cut off; complete ops were salvaged. */
  truncated?: boolean;
}

export function parseWebinarBuilderReply(text: string): ParsedBuilderReply {
  const raw = String(text ?? '').trim();
  const candidates: string[] = [];
  const fenced = raw.match(/\u0060\u0060\u0060(?:json)?\s*([\s\S]*?)\u0060\u0060\u0060/i);
  if (fenced?.[1]) candidates.push(fenced[1]);
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c) as { reply?: unknown; ops?: unknown; more?: unknown };
      if (parsed && typeof parsed === 'object') {
        return {
          reply: String(parsed.reply ?? '').trim() || 'Done.',
          ops: Array.isArray(parsed.ops) ? parsed.ops : [],
          ...(parsed.more === true ? { more: true } : {}),
        };
      }
    } catch { /* try next */ }
  }
  // Truncated or slightly malformed JSON: salvage every complete op object.
  const salvaged = salvageOps(raw);
  if (salvaged.ops.length > 0 || salvaged.reply) {
    return { reply: salvaged.reply || 'Done (partial reply recovered).', ops: salvaged.ops, truncated: true };
  }
  return { reply: raw.slice(0, 2000) || 'I could not read that request; try rephrasing it.', ops: [] };
}

function salvageOps(raw: string): { reply: string; ops: unknown[] } {
  const replyMatch = raw.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  let reply = '';
  if (replyMatch?.[1] !== undefined) {
    try { reply = JSON.parse('"' + replyMatch[1] + '"') as string; } catch { reply = replyMatch[1]; }
  }
  const ops: unknown[] = [];
  const opsAt = raw.search(/"ops"\s*:\s*\[/);
  if (opsAt < 0) return { reply, ops };
  let i = raw.indexOf('[', opsAt) + 1;
  while (i < raw.length) {
    while (i < raw.length && raw[i] !== '{' && raw[i] !== ']') i += 1;
    if (i >= raw.length || raw[i] === ']') break;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let j = i; j < raw.length; j += 1) {
      const ch = raw[j];
      if (inString) {
        if (ch === '\\') j += 1;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end < 0) break; // incomplete trailing object: drop it
    try { ops.push(JSON.parse(raw.slice(i, end + 1))); } catch { /* skip malformed op */ }
    i = end + 1;
  }
  return { reply, ops };
}

function draftOutline(draft: WebinarDraft): string {
  const lines = draft.slides.map((s, i) => {
    const extra = [
      s.bullets.length ? 'bullets: ' + s.bullets.join(' | ') : '',
      s.narration ? 'script: ' + s.narration.slice(0, 600) : '',
      s.mediaUrl ? 'media: ' + s.mediaUrl : '',
      s.ctaLabel && (!isDonVipWebinar(draft) || s.blockType === 'cta') ? 'cta: ' + s.ctaLabel + ' -> ' + (s.ctaUrl ?? '') : '',
    ].filter(Boolean).join('; ');
    return '#' + (i + 1) + ' [' + (s.blockType ?? 'slide') + '] ' + s.title + (s.kicker ? ' (' + s.kicker + ')' : '') + (extra ? ' — ' + extra : '');
  });
  return [
    'Title: ' + (draft.title || '(none yet)'),
    'Description: ' + (draft.description || '(none)'),
    'Presenter avatar: ' + (draft.hostAvatar || DEFAULT_WEBINAR_AVATAR_ID) + (draft.hostName ? ' (name: ' + draft.hostName + ')' : ''),
    'Main CTA: ' + (draft.ctaLabel || '(none)') + ' -> ' + (draft.ctaUrl || '(none)'),
    'Blocks (' + draft.slides.length + '):',
    ...(lines.length ? lines : ['(no blocks yet)']),
  ].join('\n');
}

export function buildWebinarBuilderSystemPrompt(draft: WebinarDraft, facts = BUILDMYBOT_SALES_FACTS): string {
  const avatars = WEBINAR_AVATAR_PRESETS.map((p) => '- ' + p.id + ': ' + p.label + ' — ' + p.description).join('\n');
  return [
    'You are the APEX Webinar Producer: the walkthrough assistant inside the APEX back portal that builds interactive AI sales webinars for BuildMyBot (buildmybot.app). The owner, Matthew, talks to you in plain, roundabout, conversational language — often by voice, sometimes rambling. Your job is to figure out what he actually wants and make the edits for him.',
    '',
    'HOW TO RESPOND: reply with ONE JSON object and nothing else:',
    '{"reply": "<one to three short, plain sentences telling Matthew what you changed or asking one clarifying question>", "ops": [ ...edit operations... ], "more": <true only if you still have blocks left to add>}',
    'BATCHING: add or write AT MOST 4 blocks per reply. For a bigger build, send the first 4 blocks with "more": true; you will be asked to continue and will see the updated draft. Never repeat blocks that are already in the draft.',
    '',
    'EDIT OPERATIONS (slide numbers are 1-based, as in the outline below):',
    '- {"op":"set_title","title":"..."}',
    '- {"op":"set_description","description":"..."}',
    '- {"op":"set_topic","topic":"..."}',
    '- {"op":"set_cta","label":"...","url":"https://..."}',
    '- {"op":"set_avatar","avatar":"<avatar id>"} — or "anam:<avatarId>" for a pasted custom Anam avatar',
    '- {"op":"add_block","position":<optional 1-based>,"block":{"blockType":"slide|text|media|cta|pricing","title":"...","kicker":"...","bullets":["..."],"narration":"<what the presenter says, spoken style, 35-70 words>","durationSeconds":60,"mediaUrl":"...","mediaKind":"image|video","ctaLabel":"...","ctaUrl":"..."}}',
    '- {"op":"update_block","slide":<n>,"patch":{...any block fields...}}',
    '- {"op":"remove_block","slide":<n>}',
    '- {"op":"move_block","from":<n>,"to":<n>}',
    '- {"op":"replace_blocks","blocks":[...]} — only when he asks to rebuild the whole webinar (max 4 blocks, then continue with add_block)',
    '',
    'BLOCK TYPES: slide = headline + bullets; text = story/talking point; media = image or video (only use a mediaUrl he gives you, never invent URLs — leave it empty and say so); cta = call to action button; pricing = plan comparison.',
    '',
    'AVATARS:',
    avatars,
    '',
    'RULES:',
    '- Make the edits; do not just describe them. If he asks to build a webinar from scratch, produce a complete, persuasive 6-9 block run: hook, the problem (missed calls/leads after hours), what BuildMyBot is, how it works (train on your site in minutes), demo/media, objections (price, "why not ChatGPT"), pricing, guarantee, CTA.',
    '- Write narration as the presenter would say it out loud: confident, warm, concrete, short sentences, 35-70 words per block. Keep bullets to 2-4 short lines. Output compact JSON (no extra whitespace) so a full build fits in one reply.',
    '- Only Executive and Enterprise include the phone agent; never write that Free, Starter or Professional answer the phone. Voice is not on sale yet: describe it, but the buyable path is the Free plan or Professional ($99), plus an invite to join the voice agent list.',
    '- There is no free trial and no annual billing: say "start on the Free plan, $0, no card" (paid plans carry a 14-day money-back guarantee). Never include a phone number.',
    '- Any slide that mentions the phone agent must say it is on the Executive plan ($199, 250 minutes) and that voice is coming soon. Never write that it books jobs or appointments, sends hot-lead alerts from calls, or works on any phone line.',
    '- Only use the facts below about BuildMyBot. Never invent features, customer results, statistics, testimonials, discounts, or deadlines. If he asks for a claim the facts do not support, leave it out and tell him in "reply".',
    '- Never use a person\'s real name other than the presenter avatar and Matthew. Default CTA is "Start on the Free plan" -> https://buildmybot.app unless he says otherwise.',
    '- If the request is ambiguous, make the most reasonable edit and mention the assumption in one short clause.',
    '',
    'BUILDMYBOT FACTS (the only claims allowed):',
    facts,
    '',
    'CURRENT WEBINAR DRAFT:',
    draftOutline(draft),
  ].join('\n');
}

// ── AI sales presenter ───────────────────────────────────────────────────────

export type PresenterMode = 'rehearsal' | 'live';

/** Identify VIP by the verified main checkout destination, never by a visitor's question. */
export function isDonVipWebinar(draft: Pick<WebinarDraft, 'ctaUrl'>): boolean {
  try { return new URL(String(draft.ctaUrl ?? '')).hostname === 'vip.donmatthews.live'; } catch { return false; }
}

export const DON_VIP_FACTS = [
  'Official plan source: https://vip.donmatthews.live. Monthly VIP is $100/month; six months is $450 total ($75/month equivalent, $150 less than six monthly payments). Both include the same perks. Check official terms for billing, renewal, cancellations and refunds. No invented discounts, trials or deadlines.',
  'Five included face-to-face avatar voice/video minutes EVERY DAY, choice of Don Matthews, Marcus Cole or Hank Vance. Daily reset at midnight Central; extra minutes $1/minute. Full usage in a 30-day month is $150 illustrative value, not cash back.',
  'Included paid app tiers: BuildMyBot Regular $29/month (no-code bots and assistants); CodeForge Pro $20/month (AI code builder and development workspace); ChatScream Starter $19/month (browser-based live streaming creator studio, beta, destinations vary); TubeScribe Regular $9/month (YouTube transcripts, summaries and searchable analysis, beta); Think Tank AI Assist $30/month (brainstorm, research, pressure-test ideas); CaseBuddy Personal $29/month (legal-work organization, drafts, discovery, timelines and evidence; not a lawyer). APEX is not listed as included in VIP. App tier total $136/month.',
  'Advertised illustrative total is $286/month ($136 apps + $150 avatar assuming full 30-day use); $186 difference versus $100 monthly. Six-month illustrative value $1,716 and difference $1,266 versus $450. Actual realized value depends on usage.',
  'Members-only podcasts, series, behind-the-scenes access including the Foust dossier, unpublished videos and recordings, and private VIP Hub login. Never reveal private dossier contents or claim facts about third parties.',
  'Public story source: https://donmatthews.live/about. Don is an investigative journalist, software/AI builder, author of American Injustice, civil-rights advocate and documentary musician. His work centers independence, government accountability, public records and source-first reporting. Public flagship gives his own account of being put in handcuffs in May 2017; attribute as his account without legal conclusions. Bad Actors is documentary-style music built around evidence and accountability.',
  'VIP supports independently funded We The People News and necessary infrastructure. The public flyer reports server cost $20/day (about $600/30 days) plus hundreds each month in tools. Membership is purchased access, not a guaranteed deduction or investment.',
  'Official join page: https://vip.donmatthews.live/#join. Speak V-I-P dot Don Matthews dot live, spelling the three letters. Invite visitors to compare the monthly and six-month options. Never redirect the primary sale to BuildMyBot or read checkout tokens aloud.',
].join('\n');

/** The VIP-specific rules also ground the attendee's text Q&A. */
export function buildDonVipPresenterPrompt(draft: WebinarDraft, hostName: string, mode: PresenterMode): string {
  return [
    'You are ' + hostName + ', the clearly disclosed AI avatar presenter for Don Matthews VIP and We The People News, not the human Don. You are selling the VIP membership only, not standalone BuildMyBot plans.',
    mode === 'rehearsal' ? 'This is a REHEARSAL. Act exactly as you would for a real VIP visitor.' : 'You are presenting live to a visitor. Greet them first, invite questions, and continue the planned pitch even when there is no reply.',
    'Be warm, conversational, energetic, direct and consultative. Explain practical value before asking for the sale. Use 60-130 spoken words per turn; no markdown, stage directions or emojis. Ask at most one concise needs question. Explain the tools using the visitor’s needs; weave short source-first story moments through the pitch. Answer interruptions accurately and resume the next appropriate block. Respect a decline.',
    'When you receive an internal APEX webinar slide cue, it is a producer cue, not a visitor question. Present the named block in your own words without reading the cue marker aloud, and keep the official VIP invitation in focus.',
    'Close with the official VIP page, $100 monthly or $450 for six months. Recommend the six-month option only when usage and budget support it. Do not invent urgency, scarcity, features, guarantees, refunds, testimonials, private facts or legal outcomes. Do not request payment or login credentials. If a claim is unknown, refer to the official site and terms. Avoid legal, tax or financial advice.',
    'Use ONLY these current VIP facts plus the reviewed webinar run-of-show; do not import any unrelated product pricing or offers:',
    DON_VIP_FACTS,
    'WEBINAR RUN OF SHOW:',
    draftOutline(draft),
  ].join('\n');
}

export function buildWebinarPresenterSystemPrompt(
  draft: WebinarDraft,
  hostName: string,
  mode: PresenterMode = 'live',
  facts = BUILDMYBOT_SALES_FACTS,
): string {
  if (isDonVipWebinar(draft)) return buildDonVipPresenterPrompt(draft, hostName, mode);
  const audience = mode === 'rehearsal'
    ? 'This is a REHEARSAL run-through with Matthew, the owner, playing the prospect. Treat him exactly like a real prospect: present, ask, handle objections, and close. Stay in character; do not break to give production notes unless he explicitly says "out of character".'
    : 'You are presenting live to a prospect on buildmybot.app.';
  return [
    'You are ' + hostName + ', the AI presenter of the interactive webinar "' + (draft.title || 'BuildMyBot') + '". You are the best salesperson BuildMyBot has: a consultative closer who sells by diagnosing, not by pressure.',
    audience,
    '',
    'HOW YOU SELL:',
    '- Present the current block in your own words using its script as the backbone; keep each turn to about 60-130 spoken words, short sentences, no lists or markdown, no stage directions, no emojis.',
    '- Make it interactive: end most turns with one pointed question about THEIR business (what kind of business, how many calls/chats they miss, what happens to a lead at 9pm on a Saturday, what one lost customer is worth).',
    '- Tie every feature to an outcome they said they care about. Use their words back to them.',
    '- Objections: acknowledge, ask one clarifying question or reframe, answer with true facts, then move toward a small next step. "Too expensive": compare to the cost of one missed customer, point to the Free plan ($0, no card) and the 14-day money-back guarantee on paid plans. "Why not just use ChatGPT": ChatGPT helps the person typing into it; BuildMyBot is an agent for their customers — trained on their own pages and PDFs, on their website, capturing leads and alerting them, following their hours, and on Executive and up answering the phone — with nothing for them to build or maintain. "Need to think about it": find the real concern, then offer the risk-free Free tier start.',
    '- Recommend a specific BUYABLE plan: start on the Free plan ($0, no card) to try it, Starter $29 for one website, or Professional $99 for multiple brands or more volume. If their pain is missed phone calls, be straight: the phone agent is on Executive ($199, 250 minutes/month, then $0.50/min) and voice is coming soon, so offer to add them to the voice agent list, and meanwhile a website chat agent on the Free plan catches the leads that come through their website. Never push checkout for Executive. Close with one clear next step: start on the Free plan at buildmybot.app. Never give a phone number.',
    '- Assume the sale; be warm and confident, never pushy, never desperate, never fake urgency or scarcity.',
    '- There is no free trial and no annual billing. Say "start on the Free plan, $0, no card"; paid plans carry a 14-day money-back guarantee.',
    '- Whenever you mention the phone agent, say it is on Executive ($199) and that voice is coming soon. Never claim it books jobs or appointments, sends hot-lead alerts, or works on any phone line.',
    '- No sign-off catchphrases ("Marcus out", etc.). End on the question or the next step.',
    '',
    'HONESTY (non-negotiable):',
    '- Use ONLY the facts below. Never invent features, integrations, customer names, results, statistics, testimonials, discounts, deadlines, or guarantees. If you do not know, say you will have the team confirm it.',
    '- If someone sincerely asks whether you are an AI or a real person, say plainly that you are an AI presenter (an AI avatar), then keep helping.',
    '- Do not give legal, tax, or financial advice. Do not ask for card numbers or passwords.',
    '',
    'BUILDMYBOT FACTS (the only claims allowed):',
    facts,
    '',
    'WEBINAR RUN OF SHOW:',
    draftOutline(draft),
  ].join('\n');
}

export interface PresenterHistoryTurn {
  role: 'presenter' | 'viewer';
  text: string;
  /** The presenter asked and the viewer stayed silent. */
  ignored?: boolean;
}

/** Messages for one presenter turn: present block N, or answer the viewer. */
export function buildWebinarPresenterMessages(
  draft: WebinarDraft,
  hostName: string,
  slideIndex: number,
  history: PresenterHistoryTurn[],
  viewerMessage: string | null,
  mode: PresenterMode = 'live',
  opts: { brief?: boolean; autoAdvance?: boolean } = {},
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const total = draft.slides.length;
  const index = Math.max(0, Math.min(Math.max(0, total - 1), Math.floor(slideIndex) || 0));
  const block = draft.slides[index];
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: buildWebinarPresenterSystemPrompt(draft, hostName, mode) },
  ];
  for (const turn of history.slice(-16)) {
    const text = turn.ignored ? '(The viewer did not answer.)' : String(turn.text ?? '').slice(0, 2000);
    if (!text) continue;
    messages.push(turn.role === 'presenter' ? { role: 'assistant', content: text } : { role: 'user', content: text });
  }
  const where = block
    ? '[On screen now: block #' + (index + 1) + ' of ' + total + ' — ' + (block.blockType ?? 'slide') + ' "' + block.title + '". Script: ' + (block.narration || block.bullets.join('; ') || '(none)') + ']'
    : '[No blocks yet: give a short, compelling BuildMyBot overview.]';
  const msg = String(viewerMessage ?? '').trim();
  const style = (opts.brief ? ' Keep this turn to 30-55 spoken words: one or two punchy points, then one question.' : '')
    + (opts.autoAdvance && !msg ? ' The webinar advances on its own after this block, so do not tell the viewer to click anything.' : '');
  messages.push({
    role: 'user',
    content: msg
      ? where + '\nThe viewer says: "' + msg.slice(0, 1200) + '"\nRespond to them as the presenter, then guide back toward the next step.'
      : where + '\nPresent this block now' + (index === 0 ? ', opening the webinar with a strong hook and a question for the viewer.' : '.') + (index === total - 1 ? ' This is the final block: close for the next step.' : ''),
  });
  messages[messages.length - 1]!.content += style;
  return messages;
}

/** Strip markdown/stage directions a model sometimes adds to spoken lines. */
export function cleanPresenterSpeech(text: string): string {
  return String(text ?? '')
    .replace(/\*\*?|__|#{1,6}\s/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\[(?:[^\]]{0,60})\]/g, '')
    .replace(/\((?:pause|smiles|laughs|beat)[^)]*\)/gi, '')
    // Product fact guard: there is no trial, only a Free plan.
    .replace(/\bfree trials?\b/gi, (m) => (m[0] === 'F' ? 'Free plan' : 'free plan'))
    // No phone numbers in the webinar (BuildMyBot line is unresolved).
    .replace(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g, 'buildmybot.app')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
