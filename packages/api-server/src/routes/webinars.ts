import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Router } from 'express';
import type { Request, Response } from 'express';
import { clientKey, createWebinarThrottles } from '../webinar-rate-limit.js';
import { z } from 'zod';
import { db } from '@workspace/db';
import { sql } from 'drizzle-orm';
import {
  attendanceDisplay,
  BUILD_MY_BOT_CAPTURE_DEPENDENCY,
  BUILD_MY_BOT_TRACKS,
  calculateBuyerRoi,
  followupRequestOnSubmit,
  normalizeGuidedTrack,
  previewGuidedTrack,
  PROPOSED_WEBINAR_PACKAGING,
  publishGuidedTrack,
  summarizeGuidedMetrics,
  summarizePackagingMeasurements,
  validatePackagingMeasurementFact,
  type GuidedProgress,
  type GuidedTrack,
  createLLMClient,
  CRM_ORGANIZATION_ID,
  engagementPromptFor,
  findOrCreateContact,
  getDefaultLLMConfig,
  groundedFallbackAnswer,
  nextSlideIndex,
  normalizeWebinarCatalog,
  presenterAutoAdvances,
  recommendSlide,
  retrieveKnowledge,
  scoreQualifyingAnswers,
  synthesizeCartesiaSalesSpeech,
  transitionPresenter,
  type PresenterAction,
  type PresenterState,
  type QualifyingQuestion,
  type WebinarKnowledgeDoc,
  type WebinarSlide,
  buildWebinarPresenterMessages,
  buildWebinarPresenterSystemPrompt,
  isDonVipWebinar,
  cleanPresenterSpeech,
  normalizeWebinarDraft,
  resolveWebinarAvatar,
  type WebinarDraft,
  type LeadSummary,
  buildLeadSummary,
  scoreLeadInterest,
} from '@workspace/core';
import type { LLMMessage } from '@workspace/core';
import type { ApexCEO } from '@workspace/agents';
import { createAnamSessionToken, webinarAvatarProvider } from './anam-session.js';
import { requireOwnerPrivate } from '../middleware/auth.js';
import { createWebinarBuilderRouter, presenterHistory } from './webinar-builder.js';

type WebinarSessionRow = {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  host_name: string;
  mode: string;
  status: string;
  autonomous: boolean;
  current_segment: number;
  segment_started_at: Date | string | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  cta_label: string;
  cta_url: string;
  webinar_id: string | null;
  scheduled_at: Date | string | null;
  presenter_state: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type QuestionRow = {
  id: string;
  question: string;
  answer: string | null;
  status: string;
  created_at: Date | string;
  answered_at: Date | string | null;
};

function rows<T>(value: unknown): T[] {
  return Array.from(value as Iterable<T>);
}

export type WebinarSegment = {
  id: string;
  title: string;
  kicker: string;
  durationSeconds: number;
  bullets: string[];
  narration: string;
  demoCue?: string;
};

export const DEFAULT_WEBINAR_SEGMENTS: WebinarSegment[] = [
  {
    id: 'welcome',
    title: 'The AI Workforce Is Already Here',
    kicker: 'Welcome',
    durationSeconds: 80,
    bullets: [
      'APEX finds, researches, and works opportunities',
      'BuildMyBot handles customer conversations around the clock',
      'Today you will see how the two systems fit together',
    ],
    narration:
      "Welcome. I'm the AI co-host for this session. Today is not a slideshow about artificial intelligence. It is a walkthrough of an AI workforce built around two connected systems. APEX is the operating layer that can research prospects, organize campaigns, coordinate outreach, and manage revenue work. BuildMyBot is the customer-facing layer that can answer conversations, qualify opportunities, follow up, and help move people toward the next step. Matthew can jump in at any point, but this room is designed so the AI can also carry the presentation on its own.",
  },
  {
    id: 'problem',
    title: 'The Revenue Leak Most Businesses Cannot See',
    kicker: 'Problem',
    durationSeconds: 95,
    bullets: [
      'Missed calls become missed jobs',
      'Slow follow-up lets competitors answer first',
      'Lead lists are useless when nobody researches and works them',
    ],
    narration:
      "Most businesses do not have a lead problem in isolation. They have a response and execution problem. Calls arrive after hours. Website visitors disappear before anyone follows up. Old leads sit in a spreadsheet. Salespeople spend time hunting for contact information instead of talking to qualified buyers. The idea behind APEX and BuildMyBot is to compress that entire chain: discover an opportunity, understand it, start the right conversation, remember what happened, and keep the next action moving.",
  },
  {
    id: 'buildmybot',
    title: 'BuildMyBot: The Front Line',
    kicker: 'Customer experience',
    durationSeconds: 105,
    bullets: [
      'Phone, web chat, SMS, qualification, scheduling',
      'Consistent responses without waiting for business hours',
      'Context can carry from one interaction to the next',
    ],
    narration:
      "BuildMyBot is the front-line employee layer. The goal is simple: when a customer reaches a business, somebody useful answers. That can mean phone, website chat, text messaging, qualification, appointment scheduling, and follow-up. The important part is not merely answering a question. It is preserving context and moving the conversation toward a business outcome. If a prospect calls back, the system should know what was discussed before instead of treating that person like a stranger.",
    demoCue: 'Open BuildMyBot or place a live test call if you want a human-led demo here.',
  },
  {
    id: 'apex',
    title: 'APEX: The Workforce Behind the Front Line',
    kicker: 'Autonomous operations',
    durationSeconds: 110,
    bullets: [
      'Research and lead discovery',
      'Decision-maker and contact enrichment',
      'Campaign creation, outreach, pipeline, and follow-up',
    ],
    narration:
      "APEX works farther upstream. It is designed as an autonomous workforce and control plane. It can break a revenue goal into work, research companies, recover contact information, organize leads, create individualized campaign material, coordinate email and voice activity, and keep records of what happened. That matters because automation without memory is just a collection of disconnected tricks. APEX is intended to make the work observable, resumable, and measurable.",
  },
  {
    id: 'lead-engine',
    title: 'From Raw Search to Campaign-Ready Prospect',
    kicker: 'Lead engine',
    durationSeconds: 110,
    bullets: [
      'Searches are cached to avoid paying for the same discovery twice',
      'Duplicate and junk records are filtered before outreach',
      'Prospects progress through enrichment and qualification states',
    ],
    narration:
      "A lead is not useful because a search engine returned a company name. APEX treats discovery as a pipeline. First it finds a candidate. Then it enriches the business, searches for usable contact information, qualifies the fit, performs deeper research when it is worth the cost, and only then marks the prospect campaign-ready. Search results can be cached so repeated work does not keep burning money. The objective is better data, faster throughput, and less wasted outreach.",
  },
  {
    id: 'campaigns',
    title: 'One Campaign, Thousands of Individual Contexts',
    kicker: 'Personalization',
    durationSeconds: 105,
    bullets: [
      'Campaigns can be segmented by market, industry, and territory',
      'Research can shape the pitch instead of sending one generic script',
      'Every action can be logged for the next interaction',
    ],
    narration:
      "Once prospects are ready, APEX can build campaigns around the actual company rather than blasting a single generic message. Industry, geography, decision-maker context, prior activity, and the specific pain the business appears to have can all influence the approach. Every call, email, voicemail, no-answer result, and next action should become part of the record. That is what allows a later inbound call to feel like a continuation instead of a cold restart.",
  },
  {
    id: 'voice',
    title: 'Voice AI That Behaves Like Part of the Team',
    kicker: 'Conversation',
    durationSeconds: 100,
    bullets: [
      'Low-latency two-way conversation',
      'Barge-in and interruption handling',
      'Call outcomes and transcript context feed the next action',
    ],
    narration:
      "Voice is where a lot of AI demos fall apart. The standard here is not simply whether a model can speak. It has to respond quickly, let a person interrupt naturally, understand when the conversation is over, and record the outcome. APEX already has a live voice stack built around full-duplex audio, interruption handling, persistent transcripts, call outcomes, and provider fallbacks. BuildMyBot uses that customer-facing capability while APEX can use the result to decide what happens next.",
  },
  {
    id: 'together',
    title: 'The Closed Loop',
    kicker: 'APEX + BuildMyBot',
    durationSeconds: 100,
    bullets: [
      'APEX creates and works demand',
      'BuildMyBot catches and converts conversations',
      'Results flow back into the operating system',
    ],
    narration:
      "The useful part is the loop. APEX can create demand by finding and working prospects. BuildMyBot can catch conversations from prospects and customers. The outcome of those conversations goes back into the system so the next call, message, task, or human handoff has context. Instead of buying an AI tool for one narrow task, the business gets an operating loop that can keep doing useful revenue work while a human remains able to supervise and take over.",
  },
  {
    id: 'roi',
    title: 'Measure It Like a Business System',
    kicker: 'ROI',
    durationSeconds: 105,
    bullets: [
      'Cost per conversation and cost per booked opportunity',
      'Missed-call recovery and speed-to-lead',
      'Campaign yield, booked appointments, revenue, churn, and refunds',
    ],
    narration:
      "This only matters if the economics work. The system should measure things a business owner actually cares about: how many opportunities were found, how many had usable contact information, how many conversations happened, how many appointments were booked, what each booked opportunity cost, and ultimately how much revenue came back. It should also watch the negative side of the ledger: model spend, failed calls, bad data, churn, refunds, and risky actions. Automation that cannot explain its value is just overhead with a robot voice.",
  },
  {
    id: 'qa',
    title: 'Ask the AI Anything About the System',
    kicker: 'Live Q&A',
    durationSeconds: 600,
    bullets: [
      'Submit questions in the room',
      'The AI answers from the product brief and current architecture',
      'Matthew can take over any answer at any time',
    ],
    narration:
      "We are opening the live question period now. Use the question box in this room. I will answer what I can about APEX, BuildMyBot, the architecture, workflow, and the business use cases. If a question needs a commitment about pricing, a custom integration, or something that has not been verified, I will say that instead of inventing an answer. Matthew can take over whenever he wants.",
  },
  {
    id: 'cta',
    title: 'Put an AI Workforce on One Real Problem',
    kicker: 'Next step',
    durationSeconds: 90,
    bullets: [
      'Start with a concrete revenue or customer-response problem',
      'Define the outcome and the guardrails',
      'Use the CTA in this room to continue the conversation',
    ],
    narration:
      "The best next step is not to automate everything at once. Pick one expensive problem: missed after-hours calls, slow lead follow-up, a sales pipeline nobody has time to work, or a large prospect market that needs research and outreach. Define the outcome, define the safety boundaries, then let the system prove value against real numbers. The button on your screen will take you to BuildMyBot so you can continue the conversation.",
  },
  {
    id: 'close',
    title: 'Thanks for Joining',
    kicker: 'Close',
    durationSeconds: 75,
    bullets: [
      'APEX works the opportunity pipeline',
      'BuildMyBot works the conversations',
      'Humans stay in control of the boundaries',
    ],
    narration:
      "That is the core idea: APEX works the opportunity pipeline, BuildMyBot works the conversations, and humans stay in control of the boundaries. Thanks for spending the time with us. The room will remain open for questions and the next-step link is available on screen.",
  },
];


const WEBINAR_AUDIO_CACHE_TTL_MS = 6 * 60 * 60_000;
const webinarAudioCache = new Map<string, { audio: Uint8Array; expiresAt: number }>();

async function webinarSpeech(cacheKey: string, text: string): Promise<Uint8Array> {
  const cached = webinarAudioCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.audio;

  const rendered = await synthesizeCartesiaSalesSpeech(text);
  webinarAudioCache.set(cacheKey, {
    audio: rendered.audio,
    expiresAt: Date.now() + WEBINAR_AUDIO_CACHE_TTL_MS,
  });

  // Bound a long-lived process even if many unique Q&A items are generated.
  if (webinarAudioCache.size > 250) {
    const now = Date.now();
    for (const [key, value] of webinarAudioCache) {
      if (value.expiresAt <= now) webinarAudioCache.delete(key);
    }
    while (webinarAudioCache.size > 250) {
      const first = webinarAudioCache.keys().next().value as string | undefined;
      if (!first) break;
      webinarAudioCache.delete(first);
    }
  }

  return rendered.audio;
}

const webinarSegmentBuilds = new Map<string, Promise<Buffer>>();

function webinarSegmentAudioPath(segment: WebinarSegment): string {
  const root = process.env.APEX_ARTIFACT_DIR?.trim() || '/tmp/apex-artifacts';
  const fingerprint = createHash('sha256').update(segment.narration).digest('hex').slice(0, 12);
  return join(root, 'webinar-audio', `${segment.id}-${fingerprint}.wav`);
}

async function ensureSegmentAudio(segment: WebinarSegment): Promise<Buffer> {
  const path = webinarSegmentAudioPath(segment);
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const existing = webinarSegmentBuilds.get(path);
  if (existing) return existing;

  const build = (async () => {
    const rendered = await synthesizeCartesiaSalesSpeech(segment.narration);
    const audio = Buffer.from(rendered.audio);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, audio);
    console.log(
      `[webinar] Cached Don Matthews narration for segment ${segment.id} (${audio.length} bytes, ${rendered.modelId})`,
    );
    return audio;
  })();

  webinarSegmentBuilds.set(path, build);
  try {
    return await build;
  } finally {
    webinarSegmentBuilds.delete(path);
  }
}

function prewarmSegmentAudio(index: number): void {
  for (const offset of [0, 1]) {
    const segment = DEFAULT_WEBINAR_SEGMENTS[index + offset];
    if (!segment) continue;
    void ensureSegmentAudio(segment).catch((error) => {
      console.warn(
        `[webinar] Don Matthews narration prewarm failed for ${segment.id}:`,
        error instanceof Error ? error.message : String(error),
      );
    });
  }
}

export type WebinarProducerCue = {
  timing: 'waiting' | 'on_track' | 'move_on' | 'human_floor' | 'complete';
  elapsedSeconds: number;
  targetSeconds: number;
  secondsRemaining: number;
  recommendation: string;
  highIntentCount: number;
  topLeadNames: string[];
  questionCount: number;
};

export function buildWebinarProducerCue(
  session: WebinarSessionRow,
  attendees: Array<{ name?: string; engagement_score?: number }>,
  questions: Array<{ status?: string }>,
  slides: ReadonlyArray<WebinarSlide> = DEFAULT_WEBINAR_SEGMENTS,
): WebinarProducerCue {
  const segments = slides.length ? slides : DEFAULT_WEBINAR_SEGMENTS;
  const index = Math.max(0, Math.min(segments.length - 1, session.current_segment));
  const segment = segments[index]!;
  const segmentStarted = session.segment_started_at ? new Date(session.segment_started_at).getTime() : NaN;
  const elapsedSeconds = Number.isFinite(segmentStarted)
    ? Math.max(0, Math.floor((Date.now() - segmentStarted) / 1000))
    : 0;
  const secondsRemaining = Math.max(0, segment.durationSeconds - elapsedSeconds);
  const hot = attendees
    .filter((a) => Number(a.engagement_score ?? 0) >= 25)
    .sort((a, b) => Number(b.engagement_score ?? 0) - Number(a.engagement_score ?? 0));
  const questionCount = questions.length;

  if (session.status === 'ended') {
    return {
      timing: 'complete',
      elapsedSeconds,
      targetSeconds: segment.durationSeconds,
      secondsRemaining,
      recommendation: hot.length
        ? `Webinar complete. Deploy follow-up for ${hot.length} high-intent attendee${hot.length === 1 ? '' : 's'} while the event is fresh.`
        : 'Webinar complete. Review questions and CTA activity before deploying follow-up.',
      highIntentCount: hot.length,
      topLeadNames: hot.slice(0, 5).map((a) => a.name || 'Attendee'),
      questionCount,
    };
  }

  if (session.status === 'paused') {
    return {
      timing: 'human_floor',
      elapsedSeconds,
      targetSeconds: segment.durationSeconds,
      secondsRemaining,
      recommendation: 'Matthew has the floor. Resume AI hosting when the live intervention is finished.',
      highIntentCount: hot.length,
      topLeadNames: hot.slice(0, 5).map((a) => a.name || 'Attendee'),
      questionCount,
    };
  }

  if (session.status === 'draft') {
    return {
      timing: 'waiting',
      elapsedSeconds: 0,
      targetSeconds: segment.durationSeconds,
      secondsRemaining: segment.durationSeconds,
      recommendation: 'Room is staged. Open the attendee link in a second browser, verify audio, then go live.',
      highIntentCount: hot.length,
      topLeadNames: hot.slice(0, 5).map((a) => a.name || 'Attendee'),
      questionCount,
    };
  }

  const moveOn = elapsedSeconds >= segment.durationSeconds;
  const recommendation =
    segment.id === 'qa' && questionCount > 0
      ? `Q&A is active with ${questionCount} question${questionCount === 1 ? '' : 's'}. Let the AI answer, and take over only for commitments or custom terms.`
      : moveOn
        ? `The "${segment.title}" segment has reached its target length. Advance now if autonomous mode has not already moved it.`
        : hot.length > 0
          ? `${hot.length} attendee${hot.length === 1 ? '' : 's'} now show high intent. Keep the CTA visible and continue the planned segment.`
          : `Stay on "${segment.title}" for about ${secondsRemaining} more second${secondsRemaining === 1 ? '' : 's'}.`;

  return {
    timing: moveOn ? 'move_on' : 'on_track',
    elapsedSeconds,
    targetSeconds: segment.durationSeconds,
    secondsRemaining,
    recommendation,
    highIntentCount: hot.length,
    topLeadNames: hot.slice(0, 5).map((a) => a.name || 'Attendee'),
    questionCount,
  };
}

const joinSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(240),
  company: z.string().trim().max(180).optional().default(''),
  phone: z.string().trim().max(40).optional().default(''),
});

const questionSchema = z.object({
  attendeeId: z.string().uuid(),
  question: z.string().trim().min(2).max(1200),
});

const presenterChatSchema = z.object({
  attendeeId: z.string().uuid().optional(),
  slideIndex: z.number().int().min(0).max(39).optional(),
  message: z.string().trim().max(1200).optional(),
  history: z.array(z.object({ role: z.enum(['presenter', 'viewer']), text: z.string().max(4000), ignored: z.boolean().optional() })).max(80).optional(),
  /** Final turn: store the lead summary with this attendee. */
  end: z.boolean().optional(),
});

const createSchema = z.object({
  title: z.string().trim().min(3).max(180).optional(),
  description: z.string().trim().max(1000).optional(),
  mode: z.enum(['autonomous', 'cohost']).optional(),
  ctaLabel: z.string().trim().max(80).optional(),
  ctaUrl: z.string().url().optional(),
  webinarId: z.string().trim().max(120).optional(),
  scheduledAt: z.string().datetime().optional(),
});

const catalogSchema = z.object({
  slug: z.string().trim().max(64).optional(),
  title: z.string().trim().min(3).max(180),
  topic: z.string().trim().max(180).optional(),
  description: z.string().trim().max(1000).optional(),
  hostName: z.string().trim().max(80).optional(),
  hostAvatar: z.string().trim().max(120).optional(),
  avatarProvider: z.string().trim().max(40).optional(),
  mode: z.enum(['autonomous', 'cohost']).optional(),
  ctaLabel: z.string().trim().max(80).optional(),
  ctaUrl: z.string().trim().max(500).optional(),
  slides: z.array(z.record(z.unknown())).max(40).optional(),
  knowledgeDocs: z.array(z.record(z.unknown())).max(50).optional(),
  qualifyingQuestions: z.array(z.record(z.unknown())).max(12).optional(),
  status: z.enum(['draft', 'active', 'archived']).optional(),
  workspaceId: z.string().trim().max(120).optional(),
  visibility: z.enum(['commercial', 'owner_private']).optional(),
  track: z.record(z.unknown()).optional(),
});

function slugify(value: string): string {
  const base = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 54);
  return `${base || 'apex-live'}-${Math.random().toString(36).slice(2, 6)}`;
}

async function getSessionBySlug(slug: string): Promise<WebinarSessionRow | null> {
  const result = await db.execute(sql`
    SELECT * FROM webinar_sessions WHERE slug = ${slug} LIMIT 1
  `);
  return rows<WebinarSessionRow>(result)[0] ?? null;
}

async function getSessionById(id: string): Promise<WebinarSessionRow | null> {
  const result = await db.execute(sql`
    SELECT * FROM webinar_sessions WHERE id = ${id} LIMIT 1
  `);
  return rows<WebinarSessionRow>(result)[0] ?? null;
}

type WebinarCatalogRow = {
  id: string; slug: string; title: string; topic: string; description: string;
  host_name: string; host_avatar: string; avatar_provider: string; mode: string;
  cta_label: string; cta_url: string;
  slides: WebinarSlide[]; knowledge_docs: WebinarKnowledgeDoc[];
  qualifying_questions: QualifyingQuestion[]; status: string;
  workspace_id?: string; visibility?: string; track?: GuidedTrack | Record<string, unknown>;
  created_at: Date | string; updated_at: Date | string;
};

async function getCatalogById(id: string | null): Promise<WebinarCatalogRow | null> {
  if (!id) return null;
  const result = await db.execute(sql`SELECT * FROM webinars WHERE id = ${id} LIMIT 1`);
  return rows<WebinarCatalogRow>(result)[0] ?? null;
}

/** End-of-session lead summary, tied to the session and (when known) the attendee/lead. */
async function storeWebinarLeadSummary(summary: LeadSummary, ref: { sessionId?: string; attendeeId?: string }) {
  const session = ref.sessionId ? await getSessionById(ref.sessionId) : null;
  if (!session) return { stored: false, where: 'session not found' };
  await recordEvent(session.id, 'lead_summary', session.current_segment, { attendeeId: ref.attendeeId ?? null, summary });
  if (ref.attendeeId) {
    await db.execute(sql`
      UPDATE webinar_attendees
      SET engagement_score = GREATEST(engagement_score, ${summary.score}), last_seen_at = now()
      WHERE id = ${ref.attendeeId} AND session_id = ${session.id}
    `);
  }
  return { stored: true, where: 'webinar_events.lead_summary' + (ref.attendeeId ? ' + webinar_attendees.engagement_score' : '') };
}

/** Catalog row -> builder draft (selected avatar, blocks, CTA). */
function catalogDraft(catalog: WebinarCatalogRow): WebinarDraft {
  return normalizeWebinarDraft({
    title: catalog.title, description: catalog.description, topic: catalog.topic,
    hostName: catalog.host_name, hostAvatar: catalog.host_avatar, avatarProvider: catalog.avatar_provider,
    ctaLabel: catalog.cta_label, ctaUrl: catalog.cta_url,
    slides: Array.isArray(catalog.slides) ? catalog.slides : [],
  });
}

/** Slides for a session: catalog deck when set, else the built-in default. */
async function sessionSlides(session: WebinarSessionRow): Promise<WebinarSlide[]> {
  const catalog = await getCatalogById(session.webinar_id);
  const slides = Array.isArray(catalog?.slides) ? catalog.slides : [];
  return slides.length > 0 ? slides : DEFAULT_WEBINAR_SEGMENTS;
}

/** Guided track for a catalog row: stored track data, else a BuildMyBot draft track by slug. */
function guidedTrackOf(catalog: WebinarCatalogRow | null): GuidedTrack | null {
  const stored = catalog?.track as GuidedTrack | undefined;
  if (stored && Array.isArray(stored.steps) && stored.steps.length > 0) {
    try { return normalizeGuidedTrack(stored); } catch { return null; }
  }
  return BUILD_MY_BOT_TRACKS.find((track) => track.slug === catalog?.slug) ?? null;
}

function presenterOf(session: WebinarSessionRow): PresenterState {
  const state = session.presenter_state;
  if (state === 'host_led' || state === 'avatar_led' || state === 'autonomous' || state === 'ended') return state;
  return session.autonomous ? 'autonomous' : 'host_led';
}

async function recordEvent(
  sessionId: string,
  type: string,
  segmentIndex: number | null = null,
  payload: Record<string, unknown> = {},
): Promise<void> {
  await db.execute(sql`
    INSERT INTO webinar_events (id, session_id, type, segment_index, payload)
    VALUES (${randomUUID()}, ${sessionId}, ${type}, ${segmentIndex}, ${JSON.stringify(payload)}::jsonb)
  `);
}

async function maybeAdvance(session: WebinarSessionRow): Promise<WebinarSessionRow> {
  if (session.status !== 'live' || !presenterAutoAdvances(presenterOf(session)) || !session.segment_started_at) return session;
  const slides = await sessionSlides(session);
  const index = Math.max(0, Math.min(slides.length - 1, session.current_segment));
  const segment = slides[index]!;
  if (index >= slides.length - 1) return session;
  const started = new Date(session.segment_started_at).getTime();
  if (!Number.isFinite(started)) return session;
  if (Date.now() - started < segment.durationSeconds * 1000) return session;

  const next = index + 1;
  await db.execute(sql`
    UPDATE webinar_sessions
    SET current_segment = ${next}, segment_started_at = now(), updated_at = now()
    WHERE id = ${session.id}
  `);
  await recordEvent(session.id, 'segment_changed', next, { automatic: true });
  return (await getSessionById(session.id)) ?? session;
}

async function publicSnapshot(session: WebinarSessionRow) {
  const catalog = await getCatalogById(session.webinar_id);
  const slides = Array.isArray(catalog?.slides) && catalog.slides.length > 0 ? catalog.slides : DEFAULT_WEBINAR_SEGMENTS;
  const current = Math.max(0, Math.min(slides.length - 1, session.current_segment));
  const attendeeCountResult = await db.execute(sql`
    SELECT count(*)::int AS count
    FROM webinar_attendees
    WHERE session_id = ${session.id}
      AND last_seen_at > now() - interval '2 minutes'
  `);
  const questionResult = await db.execute(sql`
    SELECT id, question, answer, status, created_at, answered_at
    FROM webinar_questions
    WHERE session_id = ${session.id} AND answer IS NOT NULL
    ORDER BY answered_at DESC NULLS LAST, created_at DESC
    LIMIT 12
  `);
  const eventResult = await db.execute(sql`
    SELECT id, type, segment_index, payload, created_at
    FROM webinar_events
    WHERE session_id = ${session.id}
      AND type IN ('host_message', 'human_takeover', 'human_release')
    ORDER BY created_at DESC
    LIMIT 12
  `);
  const attendeeCount = rows<{ count: number }>(attendeeCountResult)[0]?.count ?? 0;
  return {
    session: {
      id: session.id,
      slug: session.slug,
      title: session.title,
      description: session.description,
      hostName: session.host_name,
      mode: session.mode,
      status: session.status,
      autonomous: session.autonomous,
      presenterState: presenterOf(session),
      currentSegment: current,
      startedAt: session.started_at,
      scheduledAt: session.scheduled_at,
      ctaLabel: session.cta_label,
      ctaUrl: session.cta_url,
      webinarSlug: catalog?.slug ?? null,
      topic: catalog?.topic ?? null,
      hostAvatar: catalog?.host_avatar ?? null,
    },
    currentSegment: slides[current],
    segments: slides.map(({ narration, ...segment }) => segment),
    engagementPrompt: engagementPromptFor(slides[current], presenterOf(session)),
    qualifyingQuestions: catalog?.qualifying_questions ?? [],
    // Honest attendance: numeric count hidden below threshold, never inflated.
    attendance: attendanceDisplay(attendeeCount),
    attendeeCount: attendanceDisplay(attendeeCount).count,
    questions: rows<QuestionRow>(questionResult).map((q) => ({
      id: q.id,
      question: q.question,
      answer: q.answer,
      status: q.status,
      createdAt: q.created_at,
      answeredAt: q.answered_at,
    })),
    events: rows<Record<string, unknown>>(eventResult).reverse(),
  };
}

const webinarQaPrompt = `You are the AI co-host for a live webinar about APEX and BuildMyBot.app.

Verified product context for this webinar:
- APEX is an autonomous workforce/control plane with lead research, contact enrichment, campaign segmentation, email campaign operations, sales/voice operations, territory controls, spend/capacity observability, durable task state, and operator approvals.
- APEX is designed to find prospects, research decision makers, create individualized campaign context, execute outreach, log outcomes, and continue follow-up work.
- BuildMyBot.app is the customer-facing AI employee layer for business conversations: phone, website chat, SMS, lead qualification, scheduling, and follow-up.
- The products are actively evolving. Do not invent customer counts, conversion rates, guaranteed ROI, pricing, launch dates, or integrations that are not stated in the question.
- If asked for a commitment, custom integration, legal/compliance conclusion, or unverified feature, say that Matthew should confirm it.
- Keep live answers concise: usually 2-5 sentences. Answer the question first. Be concrete and conversational, not hypey.
- Never claim a live demo action happened unless the question or webinar state says it happened.
- When useful, explain how APEX and BuildMyBot work together rather than describing them as unrelated apps.`;

export function createPublicWebinarRouter() {
  const router = Router();
  const llm = createLLMClient(getDefaultLLMConfig('SALES'));
  // Spend brakes for the paid public routes (avatar tokens, LLM calls); see
  // webinar-rate-limit.ts. Verified attendee re-entry is tracked in #448.
  const throttles = createWebinarThrottles();
  const throttled = (req: Request, res: Response, kind: 'avatar' | 'llm'): boolean => {
    const ip = clientKey(req.ip);
    const slug = String(req.params.slug).slice(0, 200);
    const perIp = kind === 'avatar' ? throttles.avatarPerIp : throttles.llmPerIp;
    const perWebinar = kind === 'avatar' ? throttles.avatarPerWebinar : throttles.llmPerWebinar;
    if (perIp.take(`${slug}|${ip}`) && perWebinar.take(slug)) return false;
    console.warn(`[webinar] ${kind} throttle hit slug=${slug}`);
    res.setHeader('Retry-After', '600');
    res.status(429).json({ error: 'Too many requests for this webinar right now. Please try again in a few minutes.' });
    return true;
  };

  router.get('/:slug', async (req, res) => {
    try {
      let session = await getSessionBySlug(String(req.params.slug));
      if (!session) return res.status(404).json({ error: 'Webinar not found' });
      session = await maybeAdvance(session);
      // The legacy prewarm is for the built-in deck only, never a catalog-built VIP event.
      if (!session.webinar_id) prewarmSegmentAudio(Math.max(0, session.current_segment));
      return res.json(await publicSnapshot(session));
    } catch (error) {
      console.error('[webinar] public state failed', error);
      return res.status(500).json({ error: 'Unable to load webinar' });
    }
  });

  const serveSegmentAudio = async (slug: string, segmentId: string, res: { status: (code: number) => any; json: (body: unknown) => any; setHeader: (name: string, value: string) => void; send: (body: Buffer) => any }) => {
    try {
      const session = await getSessionBySlug(slug);
      if (!session) return res.status(404).json({ error: 'Webinar not found' });
      const segment = (await sessionSlides(session)).find((item) => item.id === segmentId);
      if (!segment) return res.status(404).json({ error: 'Segment not found' });
      const audio = await ensureSegmentAudio(segment);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=86400');
      res.setHeader('Content-Length', String(audio.length));
      return res.send(audio);
    } catch (error) {
      console.warn('[webinar] segment speech failed:', error instanceof Error ? error.message : String(error));
      return res.status(503).json({ error: 'AI host voice is temporarily unavailable' });
    }
  };

  // Keep both paths: /audio/:segmentId shipped first; /audio/segment/:segmentId
  // is explicit and is used by the richer room client in this release.
  router.get('/:slug/audio/:segmentId', async (req, res) =>
    serveSegmentAudio(String(req.params.slug), String(req.params.segmentId), res)
  );

  router.get('/:slug/audio/segment/:segmentId', async (req, res) =>
    serveSegmentAudio(String(req.params.slug), String(req.params.segmentId), res)
  );

  router.get('/:slug/audio/question/:questionId', async (req, res) => {
    try {
      const session = await getSessionBySlug(String(req.params.slug));
      if (!session) return res.status(404).json({ error: 'Webinar not found' });
      const result = await db.execute(sql`
        SELECT id, question, answer
        FROM webinar_questions
        WHERE id = ${String(req.params.questionId)}
          AND session_id = ${session.id}
          AND answer IS NOT NULL
        LIMIT 1
      `);
      const question = rows<{ id: string; question: string; answer: string }>(result)[0];
      if (!question) return res.status(404).json({ error: 'Answered question not found' });
      const text = `Audience question: ${question.question}. ${question.answer}`;
      const audio = await webinarSpeech(`question:${question.id}:${question.answer}`, text);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.send(Buffer.from(audio));
    } catch (error) {
      console.warn('[webinar] Q&A speech failed:', error instanceof Error ? error.message : String(error));
      return res.status(503).json({ error: 'AI host voice is temporarily unavailable' });
    }
  });

  router.get('/:slug/audio/event/:eventId', async (req, res) => {
    try {
      const session = await getSessionBySlug(String(req.params.slug));
      if (!session) return res.status(404).json({ error: 'Webinar not found' });
      const result = await db.execute(sql`
        SELECT id, payload
        FROM webinar_events
        WHERE id = ${String(req.params.eventId)}
          AND session_id = ${session.id}
          AND type = 'host_message'
        LIMIT 1
      `);
      const event = rows<{ id: string; payload: { message?: string } | null }>(result)[0];
      const message = event?.payload?.message?.trim();
      if (!event || !message) return res.status(404).json({ error: 'Host message not found' });
      const audio = await webinarSpeech(`event:${event.id}:${message}`, message);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.send(Buffer.from(audio));
    } catch (error) {
      console.warn('[webinar] host-message speech failed:', error instanceof Error ? error.message : String(error));
      return res.status(503).json({ error: 'AI host voice is temporarily unavailable' });
    }
  });

  // Interactive video host: Anam by default; AVATAR_PROVIDER=tavus keeps the legacy Tavus embed.
  router.get('/:slug/avatar-provider', (_req, res) => res.json({ provider: webinarAvatarProvider() }));
  router.post('/:slug/avatar-session', async (req, res) => {
    if (throttled(req, res, 'avatar')) return;
    try {
      const session = await getSessionBySlug(String(req.params.slug));
      if (!session) return res.status(404).json({ error: 'Webinar not found' });
      if (webinarAvatarProvider() !== 'anam') return res.status(409).json({ error: 'Anam host is not enabled' });
      res.setHeader('Cache-Control', 'no-store');
      // Per-webinar presenter: the avatar selected in the portal plus the
      // sales presenter prompt built from this webinar's run of show.
      const catalog = await getCatalogById(session.webinar_id);
      if (!catalog) return res.json({ sessionToken: await createAnamSessionToken() });
      const draft = catalogDraft(catalog);
      const avatar = resolveWebinarAvatar(draft.hostAvatar, draft.hostName, process.env);
      const vip = isDonVipWebinar(draft);
      // Marcus Cole (default presenter) streams the saved "Marcus Cole webinar" persona so he
      // appears as an animated talking avatar; Don VIP keeps its configured Don persona.
      const sourcePersonaId = vip && avatar.hostName === 'Don Matthews'
        ? process.env.ANAM_PERSONA_ID_DON_MATTHEWS
        : (!vip && avatar.preset.id === 'marcus-cole' ? avatar.anamPersonaId ?? null : null);
      if (vip && avatar.hostName === 'Don Matthews' && !sourcePersonaId) {
        // Do not present Don with Marcus's voice or a guessed identity.
        return res.status(503).json({ error: 'Don Matthews persona is not configured for this webinar.' });
      }
      return res.json({
        sessionToken: await createAnamSessionToken(process.env, fetch, {
          avatarId: avatar.anamAvatarId,
          voiceId: avatar.anamVoiceId,
          sourcePersonaId,
          personaName: avatar.hostName,
          systemPrompt: draft.slides.length > 0 ? buildWebinarPresenterSystemPrompt(draft, avatar.hostName, 'live') : null,
          initialMessage: vip ? `Welcome! I'm the AI avatar of ${avatar.hostName}. Let me show you what Don Matthews VIP includes, how it can help you, and how you can join. What interests you most: building a business, creating content, getting organized, or supporting independent journalism?` : null,
        }),
      });
    } catch (error) {
      console.warn('[webinar] anam session failed:', error instanceof Error ? error.message : String(error));
      return res.status(503).json({ error: 'Video host is temporarily unavailable' });
    }
  });

  // Interactive AI sales presenter (text lane; the Anam avatar uses the same prompt).
  router.post('/:slug/presenter', async (req, res) => {
    if (throttled(req, res, 'llm')) return;
    const parsed = presenterChatSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const catalog = await getCatalogById(session.webinar_id);
    const draft = catalog
      ? catalogDraft(catalog)
      : normalizeWebinarDraft({ title: session.title, slides: DEFAULT_WEBINAR_SEGMENTS as WebinarSlide[] });
    const avatar = resolveWebinarAvatar(draft.hostAvatar, draft.hostName, process.env);
    const slideIndex = parsed.data.slideIndex ?? session.current_segment ?? 0;
    try {
      const response = await llm.complete(
        buildWebinarPresenterMessages(draft, avatar.hostName, slideIndex, presenterHistory(parsed.data.history), parsed.data.message ?? null, 'live') as LLMMessage[],
        [],
        { role: 'SALES', interactive: true, conversationId: 'webinar-presenter-' + session.id + '-' + (parsed.data.attendeeId ?? 'anon') },
      );
      const turns = presenterHistory(parsed.data.history);
      if (parsed.data.message) turns.push({ role: 'viewer', text: parsed.data.message });
      const lead = scoreLeadInterest(turns);
      await recordEvent(session.id, 'presenter_chat', session.current_segment, { attendeeId: parsed.data.attendeeId ?? null, lead: { score: lead.score, rating: lead.rating } });
      if (parsed.data.end && parsed.data.attendeeId) {
        await storeWebinarLeadSummary(buildLeadSummary(turns), { sessionId: session.id, attendeeId: parsed.data.attendeeId });
      }
      return res.json({ say: cleanPresenterSpeech(response.content), presenter: avatar.hostName, lead: { rating: lead.rating, score: lead.score } });
    } catch (error) {
      console.warn('[webinar] presenter failed:', error instanceof Error ? error.message : String(error));
      return res.status(503).json({ error: 'The presenter is temporarily unavailable. Your question can still go in Q&A.' });
    }
  });

  router.post('/:slug/join', async (req, res) => {
    const parsed = joinSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const attendeeId = randomUUID();
    const { name, email, company, phone } = parsed.data;
    const result = await db.execute(sql`
      INSERT INTO webinar_attendees
        (id, session_id, name, email, company, phone, engagement_score, joined_at, last_seen_at)
      VALUES
        (${attendeeId}, ${session.id}, ${name}, ${email.toLowerCase()}, ${company || null}, ${phone || null}, 5, now(), now())
      ON CONFLICT (session_id, email)
      DO UPDATE SET
        name = EXCLUDED.name,
        company = NULLIF(EXCLUDED.company, ''),
        phone = NULLIF(EXCLUDED.phone, ''),
        last_seen_at = now(),
        engagement_score = webinar_attendees.engagement_score + 1
      RETURNING id
    `);
    const id = rows<{ id: string }>(result)[0]?.id ?? attendeeId;
    try {
      const contactId = await findOrCreateContact(db as never, email.toLowerCase(), {
        name, organizationName: company || null, source: 'webinar',
      });
      await db.execute(sql`
        UPDATE webinar_attendees SET contact_id = ${contactId} WHERE id = ${id}
      `);
      await db.execute(sql`
        INSERT INTO contact_timeline
          (organization_id, contact_id, channel, direction, actor_type, actor_name, event_kind, subject, body_text, metadata)
        VALUES
          (${CRM_ORGANIZATION_ID}, ${contactId}::uuid, 'webinar', 'inbound', 'system', 'Webinar Director',
           'webinar_joined', ${session.title}, ${`Joined webinar "${session.title}"`},
           ${JSON.stringify({ sessionId: session.id, attendeeId: id })}::jsonb)
      `);
    } catch (error) {
      console.warn('[webinar] CRM contact link failed:', error instanceof Error ? error.message : String(error));
    }
    await recordEvent(session.id, 'attendee_joined', session.current_segment, { attendeeId: id });
    return res.json({ attendeeId: id, snapshot: await publicSnapshot(session) });
  });

  router.post('/:slug/heartbeat', async (req, res) => {
    const attendeeId = String(req.body?.attendeeId ?? '');
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session || !attendeeId) return res.status(400).json({ error: 'Invalid session' });
    await db.execute(sql`
      UPDATE webinar_attendees SET last_seen_at = now()
      WHERE id = ${attendeeId} AND session_id = ${session.id}
    `);
    return res.json({ ok: true });
  });

  router.post('/:slug/engagement', async (req, res) => {
    const attendeeId = String(req.body?.attendeeId ?? '');
    const type = String(req.body?.type ?? '').slice(0, 40);
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session || !attendeeId || !['cta_click', 'question_view', 'rejoin', 'roi_calculated'].includes(type)) {
      return res.status(400).json({ error: 'Invalid engagement event' });
    }
    const points = type === 'cta_click' ? 25 : type === 'roi_calculated' ? 8 : type === 'question_view' ? 2 : 1;
    await db.execute(sql`
      UPDATE webinar_attendees
      SET engagement_score = engagement_score + ${points}, last_seen_at = now()
      WHERE id = ${attendeeId} AND session_id = ${session.id}
    `);
    const eventPayload: Record<string, unknown> = { attendeeId };
    if (type === 'roi_calculated') {
      const clamp = (value: unknown, min: number, max: number) => {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? Math.min(max, Math.max(min, numeric)) : null;
      };
      eventPayload.roi = {
        missedOpportunities: clamp(req.body?.missedOpportunities, 0, 100000),
        averageValue: clamp(req.body?.averageValue, 0, 10000000),
        closeRate: clamp(req.body?.closeRate, 0, 100),
        recoveryRate: clamp(req.body?.recoveryRate, 0, 100),
        estimate: clamp(req.body?.estimate, 0, 1000000000),
      };
    }
    await recordEvent(session.id, type, session.current_segment, eventPayload);
    return res.json({ ok: true });
  });

  router.post('/:slug/qualifying', async (req, res) => {
    const attendeeId = String(req.body?.attendeeId ?? '');
    const answers = (req.body?.answers ?? {}) as Record<string, string>;
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session || !attendeeId) return res.status(400).json({ error: 'Invalid session' });
    const catalog = await getCatalogById(session.webinar_id);
    const questions = catalog?.qualifying_questions ?? [];
    const clean: Record<string, string> = {};
    for (const q of questions) {
      const value = String(answers[q.id] ?? '').trim().slice(0, 500);
      if (!value) continue;
      clean[q.id] = value;
      await db.execute(sql`
        INSERT INTO webinar_qualifying_answers (id, session_id, attendee_id, question_id, answer)
        VALUES (${randomUUID()}, ${session.id}, ${attendeeId}, ${q.id}, ${value})
        ON CONFLICT (session_id, attendee_id, question_id)
        DO UPDATE SET answer = EXCLUDED.answer, updated_at = now()
      `);
    }
    const score = scoreQualifyingAnswers(questions, clean);
    await db.execute(sql`
      UPDATE webinar_attendees
      SET engagement_score = engagement_score + ${score.answered * 5 + score.intentSignals * 10}, last_seen_at = now()
      WHERE id = ${attendeeId} AND session_id = ${session.id}
    `);
    const slides = await sessionSlides(session);
    const recommendation = recommendSlide(slides, clean, questions, session.current_segment);
    await recordEvent(session.id, 'qualifying_answered', session.current_segment, {
      attendeeId, ...score, recommendation,
    });
    return res.json({ ok: true, ...score, recommendation });
  });

  router.post('/:slug/question', async (req, res) => {
    if (throttled(req, res, 'llm')) return;
    const parsed = questionSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const questionId = randomUUID();
    await db.execute(sql`
      INSERT INTO webinar_questions (id, session_id, attendee_id, question, status)
      VALUES (${questionId}, ${session.id}, ${parsed.data.attendeeId}, ${parsed.data.question}, 'answering')
    `);
    await db.execute(sql`
      UPDATE webinar_attendees
      SET engagement_score = engagement_score + 10, last_seen_at = now()
      WHERE id = ${parsed.data.attendeeId} AND session_id = ${session.id}
    `);

    let answer = '';
    const catalog = await getCatalogById(session.webinar_id);
    const knowledgeDocs = catalog?.knowledge_docs ?? [];
    const hits = retrieveKnowledge(knowledgeDocs, parsed.data.question);
    if (knowledgeDocs.length > 0 && hits.length === 0) {
      // Knowledge pack exists but nothing grounds this question: defer, never guess.
      answer = groundedFallbackAnswer(hits);
    }
    try {
      if (!answer) {
      const slides = await sessionSlides(session);
      const segment = slides[Math.max(0, Math.min(slides.length - 1, session.current_segment))]!;
      const grounding = hits.length > 0
        ? `\n\nGround your answer ONLY in these knowledge docs and cite the doc title:\n${hits.map((h) => `[${h.doc.title}] ${h.doc.body.slice(0, 2000)}`).join('\n')}`
        : '';
      const messages: LLMMessage[] = [
        { role: 'system', content: (catalog && isDonVipWebinar(catalogDraft(catalog)) ? buildWebinarPresenterSystemPrompt(catalogDraft(catalog), catalog.host_name || session.host_name, 'live') : webinarQaPrompt) + grounding },
        {
          role: 'user',
          content: `Current webinar section: "${segment.title}". Audience question: ${parsed.data.question}`,
        },
      ];
      const response = await llm.complete(messages, [], {
        role: 'SALES',
        interactive: true,
        conversationId: `webinar-${session.id}-${questionId}`,
      });
      answer = response.content.trim();
      }
    } catch (error) {
      console.warn('[webinar] AI answer failed:', error instanceof Error ? error.message : String(error));
      answer = hits.length > 0
        ? groundedFallbackAnswer(hits)
        : "I captured that question, but the live answer engine is temporarily unavailable. Matthew can take it live, and the question is saved for follow-up.";
    }

    await db.execute(sql`
      UPDATE webinar_questions
      SET answer = ${answer}, status = 'answered', answered_at = now()
      WHERE id = ${questionId}
    `);
    await recordEvent(session.id, 'question_answered', session.current_segment, { questionId });
    return res.json({ id: questionId, answer });
  });

  // ── Manual Phase 2/3 public seams ──────────────────────────────────────
  // One progress record per session+attendee: resume + channel switch
  // (avatar/voice/chat/text fallback) continue without re-asking.
  router.post('/:slug/progress', async (req, res) => {
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const attendeeId = String(req.body?.attendeeId ?? '').slice(0, 120);
    if (!attendeeId) return res.status(400).json({ error: 'attendeeId is required' });
    const catalog = await getCatalogById(session.webinar_id);
    const track = guidedTrackOf(catalog);
    const channel = ['avatar', 'voice', 'chat', 'text'].includes(req.body?.channel) ? req.body.channel : 'text';
    const answers = Object.fromEntries(
      Object.entries((req.body?.answers && typeof req.body.answers === 'object') ? req.body.answers : {})
        .slice(0, 50).map(([k, v]) => [String(k).slice(0, 80), String(v).slice(0, 500)]),
    );
    const confirmed = Array.isArray(req.body?.confirmedAssumptions) ? req.body.confirmedAssumptions.map(String).slice(0, 50) : [];
    const status = req.body?.status === 'completed' ? 'completed' : req.body?.status === 'abandoned' ? 'abandoned' : 'in_progress';
    const result = await db.execute(sql`
      INSERT INTO webinar_progress
        (id, session_id, attendee_id, track_slug, channel, current_step_index, answers, confirmed_assumptions, status, completed_at)
      VALUES
        (${randomUUID()}, ${session.id}, ${attendeeId}, ${track?.slug ?? catalog?.slug ?? session.slug},
         ${channel}, ${Math.max(0, Math.floor(Number(req.body?.currentStepIndex) || 0))},
         ${JSON.stringify(answers)}::jsonb, ${JSON.stringify(confirmed)}::jsonb, ${status},
         ${status === 'completed' ? new Date() : null})
      ON CONFLICT (session_id, attendee_id) DO UPDATE SET
        channel = EXCLUDED.channel,
        -- Monotonic merge (mirrors mergeGuidedProgress): a stale client
        -- resuming on another channel cannot regress the step, wipe
        -- confirmed assumptions, or un-complete a finished session.
        current_step_index = GREATEST(webinar_progress.current_step_index, EXCLUDED.current_step_index),
        answers = webinar_progress.answers || EXCLUDED.answers,
        confirmed_assumptions = (
          SELECT COALESCE(jsonb_agg(DISTINCT v), '[]'::jsonb)
          FROM jsonb_array_elements_text(
            webinar_progress.confirmed_assumptions || EXCLUDED.confirmed_assumptions
          ) AS v
        ),
        status = CASE WHEN webinar_progress.status = 'completed' THEN 'completed' ELSE EXCLUDED.status END,
        completed_at = COALESCE(webinar_progress.completed_at, EXCLUDED.completed_at),
        updated_at = now()
      RETURNING *
    `);
    return res.json({ progress: rows<Record<string, unknown>>(result)[0] ?? null });
  });

  router.get('/:slug/progress', async (req, res) => {
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const attendeeId = String(req.query.attendeeId ?? '');
    if (!attendeeId) return res.status(400).json({ error: 'attendeeId is required' });
    const result = await db.execute(sql`
      SELECT * FROM webinar_progress WHERE session_id = ${session.id} AND attendee_id = ${attendeeId} LIMIT 1
    `);
    return res.json({ progress: rows<Record<string, unknown>>(result)[0] ?? null });
  });

  // Booking/application seam: persists ONLY when the attendee submits.
  // Viewing the summary/CTA (submitted !== true) writes nothing.
  router.post('/:slug/followup-submit', async (req, res) => {
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const attendeeId = String(req.body?.attendeeId ?? '');
    if (!attendeeId) return res.status(400).json({ error: 'attendeeId is required' });
    const catalog = await getCatalogById(session.webinar_id);
    const track = guidedTrackOf(catalog);
    if (!track) return res.status(404).json({ error: 'No guided track for this webinar' });
    const progress: GuidedProgress = {
      sessionId: session.id, attendeeId, trackSlug: track.slug, channel: 'text',
      currentStepIndex: 0, answers: {}, confirmedAssumptions: [], status: 'in_progress',
      startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: null,
    };
    const request = followupRequestOnSubmit({
      track, progress, submitted: req.body?.submitted === true,
      detail: (req.body?.detail && typeof req.body.detail === 'object') ? req.body.detail : {},
    });
    if (!request) return res.json({ ok: true, persisted: false });
    const id = randomUUID();
    await db.execute(sql`
      INSERT INTO webinar_followup_requests (id, session_id, attendee_id, track_slug, kind, route, detail, submitted_at)
      VALUES (${id}, ${request.sessionId}, ${request.attendeeId}, ${request.trackSlug}, ${request.kind},
              ${request.route}, ${JSON.stringify(request.detail)}::jsonb, ${new Date(request.submittedAt)})
    `);
    await recordEvent(session.id, 'followup_submitted', session.current_segment, { attendeeId, kind: request.kind });
    return res.status(201).json({ ok: true, persisted: true, id, kind: request.kind, route: request.route });
  });

  // Buyer ROI calculator (estimate-labeled; voice terms flagged unverified).
  router.post('/:slug/calculate', async (req, res) => {
    const session = await getSessionBySlug(String(req.params.slug));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const body = req.body ?? {};
    return res.json({
      result: calculateBuyerRoi({
        missedCallers: Number(body.missedCallers) || 0,
        recoveryRate: Number(body.recoveryRate) || 0,
        closeRate: Number(body.closeRate) || 0,
        grossProfitPerCustomerUsd: Number(body.grossProfitPerCustomerUsd) || 0,
        aiCallMinutes: Number(body.aiCallMinutes) || 0,
        planId: ['lite', 'pro', 'max'].includes(body.planId) ? body.planId : 'lite',
        otherMonthlyCostsUsd: Number(body.otherMonthlyCostsUsd) || 0,
      }),
    });
  });

  return router;
}

export function createWebinarAdminRouter(ceo: ApexCEO) {
  const router = Router();

  // Portal builder: AI walkthrough assistant, sales presenter rehearsal, avatars.
  const builderLlm = createLLMClient(getDefaultLLMConfig('SALES'));
  router.use('/builder', createWebinarBuilderRouter(
    (messages, conversationId) => builderLlm.complete(messages, [], { role: 'SALES', interactive: true, conversationId }),
    process.env,
    { storeLeadSummary: storeWebinarLeadSummary },
  ));

  router.get('/catalog', async (_req, res) => {
    const result = await db.execute(sql`
      SELECT * FROM webinars ORDER BY status = 'archived', title ASC LIMIT 100
    `);
    return res.json({ webinars: rows<WebinarCatalogRow>(result) });
  });

  router.post('/catalog', async (req, res) => {
    const parsed = catalogSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    let entry;
    try {
      entry = normalizeWebinarCatalog(parsed.data as never);
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid webinar' });
    }
    const id = randomUUID();
    let guidedTrack: GuidedTrack | null = null;
    if (parsed.data.track) {
      try {
        guidedTrack = normalizeGuidedTrack({
          ...(parsed.data.track as unknown as GuidedTrack),
          workspaceId: parsed.data.workspaceId ?? (parsed.data.track as { workspaceId?: string }).workspaceId ?? 'apex-commercial',
          visibility: parsed.data.visibility ?? 'commercial',
        });
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid track' });
      }
    }
    try {
      await db.execute(sql`
        INSERT INTO webinars
          (id, slug, title, topic, description, host_name, host_avatar, avatar_provider, mode,
           cta_label, cta_url, slides, knowledge_docs, qualifying_questions, status, workspace_id, visibility, track)
        VALUES
          (${id}, ${entry.slug}, ${entry.title}, ${entry.topic}, ${entry.description}, ${entry.hostName},
           ${entry.hostAvatar}, ${entry.avatarProvider}, ${entry.mode}, ${entry.ctaLabel}, ${entry.ctaUrl},
           ${JSON.stringify(entry.slides)}::jsonb, ${JSON.stringify(entry.knowledgeDocs)}::jsonb,
           ${JSON.stringify(entry.qualifyingQuestions)}::jsonb, ${entry.status},
           ${guidedTrack?.workspaceId ?? parsed.data.workspaceId ?? 'apex-commercial'},
           ${guidedTrack?.visibility ?? parsed.data.visibility ?? 'commercial'},
           ${JSON.stringify(guidedTrack ?? {})}::jsonb)
      `);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/unique|duplicate/i.test(message)) return res.status(409).json({ error: 'A webinar with that slug already exists' });
      throw error;
    }
    return res.status(201).json({ webinar: await getCatalogById(id) });
  });

  router.patch('/catalog/:id', async (req, res) => {
    const existing = await getCatalogById(String(req.params.id));
    if (!existing) return res.status(404).json({ error: 'Webinar not found' });
    const parsed = catalogSchema.partial().safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const entry = normalizeWebinarCatalog({
      slug: existing.slug, title: existing.title, topic: existing.topic,
      description: existing.description, hostName: existing.host_name,
      hostAvatar: existing.host_avatar, avatarProvider: existing.avatar_provider,
      mode: existing.mode as 'autonomous' | 'cohost', ctaLabel: existing.cta_label,
      ctaUrl: existing.cta_url, slides: existing.slides,
      knowledgeDocs: existing.knowledge_docs, qualifyingQuestions: existing.qualifying_questions,
      status: existing.status as 'draft' | 'active' | 'archived',
      ...parsed.data,
    } as never);
    await db.execute(sql`
      UPDATE webinars SET
        slug = ${entry.slug}, title = ${entry.title}, topic = ${entry.topic},
        description = ${entry.description}, host_name = ${entry.hostName},
        host_avatar = ${entry.hostAvatar}, avatar_provider = ${entry.avatarProvider},
        mode = ${entry.mode}, cta_label = ${entry.ctaLabel}, cta_url = ${entry.ctaUrl},
        slides = ${JSON.stringify(entry.slides)}::jsonb,
        knowledge_docs = ${JSON.stringify(entry.knowledgeDocs)}::jsonb,
        qualifying_questions = ${JSON.stringify(entry.qualifyingQuestions)}::jsonb,
        status = ${entry.status}, updated_at = now()
      WHERE id = ${existing.id}
    `);
    return res.json({ webinar: await getCatalogById(existing.id) });
  });

  // ── Manual Phase 2/3/5 admin seams ─────────────────────────────────────
  // BuildMyBot tracks as draft data (not live-published) + previews +
  // capture dependency + proposed (unpublished) packaging.
  router.get('/tracks', async (_req, res) => {
    return res.json({
      tracks: BUILD_MY_BOT_TRACKS.map((track) => ({ track, preview: previewGuidedTrack(track) })),
      captureDependency: BUILD_MY_BOT_CAPTURE_DEPENDENCY,
      proposedPackaging: PROPOSED_WEBINAR_PACKAGING,
    });
  });

  router.get('/catalog/:id/preview', async (req, res) => {
    const catalog = await getCatalogById(String(req.params.id));
    if (!catalog) return res.status(404).json({ error: 'Webinar not found' });
    const track = guidedTrackOf(catalog);
    if (!track) return res.status(404).json({ error: 'No guided track on this catalog entry' });
    return res.json({ preview: previewGuidedTrack(track), track });
  });

  // Publish gate: preview must be clean (verified finish route, summary,
  // finish step, captions on real media, no newsroom assets commercially).
  router.post('/catalog/:id/publish', async (req, res) => {
    const catalog = await getCatalogById(String(req.params.id));
    if (!catalog) return res.status(404).json({ error: 'Webinar not found' });
    const track = guidedTrackOf(catalog);
    if (!track) return res.status(404).json({ error: 'No guided track on this catalog entry' });
    let published: GuidedTrack;
    try {
      published = publishGuidedTrack(track);
    } catch (error) {
      return res.status(409).json({ error: error instanceof Error ? error.message : 'Not publishable', preview: previewGuidedTrack(track) });
    }
    await db.execute(sql`
      UPDATE webinars SET status = 'active', track = ${JSON.stringify(published)}::jsonb, updated_at = now()
      WHERE id = ${catalog.id}
    `);
    return res.json({ ok: true, webinar: await getCatalogById(catalog.id) });
  });

  // Honest session metrics from progress + submitted follow-ups.
  router.get('/metrics', async (_req, res) => {
    const progressResult = await db.execute(sql`
      SELECT track_slug, status FROM webinar_progress LIMIT 5000
    `);
    const followupResult = await db.execute(sql`
      SELECT track_slug, count(*)::int AS count FROM webinar_followup_requests GROUP BY track_slug
    `);
    const qualifiedByTrack = new Map(rows<{ track_slug: string; count: number }>(followupResult).map((r) => [r.track_slug, r.count]));
    const facts = rows<{ track_slug: string; status: string }>(progressResult).map((r) => ({
      trackSlug: r.track_slug,
      status: (r.status === 'completed' ? 'completed' : r.status === 'abandoned' ? 'abandoned' : 'in_progress') as 'completed' | 'abandoned' | 'in_progress',
      qualifiedBooking: false,
      deliveryCostMicros: 0,
      supportMinutes: 0,
    }));
    // Qualified bookings = submitted follow-up requests per track (counted
    // from their own table, not inferred from progress rows).
    const metrics = summarizeGuidedMetrics(facts).map((m) => ({
      ...m,
      qualifiedBookings: qualifiedByTrack.get(m.trackSlug) ?? 0,
    }));
    return res.json({
      metrics,
      qualifiedBookingsByTrack: Object.fromEntries(qualifiedByTrack),
      note: 'Delivery cost and support effort come from packaging measurements; zero here means not yet recorded, not free.',
    });
  });

  // Phase 5 packaging measurement instrumentation (decision stays Matthew's).
  router.post('/packaging-measurements', async (req, res) => {
    let fact;
    try {
      // Inconsistent facts (completed > started etc.) are rejected, never
      // clamped into plausible-looking metrics.
      fact = validatePackagingMeasurementFact(req.body ?? {});
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid measurement' });
    }
    const id = randomUUID();
    await db.execute(sql`
      INSERT INTO packaging_measurements
        (id, track_slug, deployment_id, sessions_started, sessions_completed, qualified_bookings,
         avatar_cost_micros, model_cost_micros, setup_minutes, support_minutes)
      VALUES (${id}, ${fact.trackSlug}, ${fact.deploymentId},
              ${fact.sessionsStarted}, ${fact.sessionsCompleted}, ${fact.qualifiedBookings},
              ${fact.avatarCostMicros}, ${fact.modelCostMicros}, ${fact.setupMinutes}, ${fact.supportMinutes})
    `);
    return res.status(201).json({ ok: true, id });
  });

  router.get('/packaging-measurements', async (req, res) => {
    const result = await db.execute(sql`SELECT * FROM packaging_measurements ORDER BY created_at DESC LIMIT 1000`);
    const facts = rows<Record<string, unknown>>(result).map((r) => ({
      trackSlug: String(r.track_slug),
      deploymentId: r.deployment_id ? String(r.deployment_id) : null,
      sessionsStarted: Number(r.sessions_started) || 0,
      sessionsCompleted: Number(r.sessions_completed) || 0,
      qualifiedBookings: Number(r.qualified_bookings) || 0,
      avatarCostMicros: Number(r.avatar_cost_micros) || 0,
      modelCostMicros: Number(r.model_cost_micros) || 0,
      setupMinutes: Number(r.setup_minutes) || 0,
      supportMinutes: Number(r.support_minutes) || 0,
    }));
    return res.json({
      byTrack: summarizePackagingMeasurements(facts, 'track'),
      byDeployment: summarizePackagingMeasurements(facts, 'deployment'),
      proposedPackaging: PROPOSED_WEBINAR_PACKAGING,
    });
  });

  router.get('/sessions', async (_req, res) => {
    const result = await db.execute(sql`
      SELECT
        s.*,
        (SELECT count(*)::int FROM webinar_attendees a WHERE a.session_id = s.id) AS attendee_count,
        (SELECT count(*)::int FROM webinar_questions q WHERE q.session_id = s.id) AS question_count
      FROM webinar_sessions s
      ORDER BY s.created_at DESC
      LIMIT 30
    `);
    return res.json({ sessions: rows<Record<string, unknown>>(result) });
  });

  router.post('/sessions', async (req, res) => {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const catalog = parsed.data.webinarId
      ? await getCatalogById(parsed.data.webinarId)
      : await getCatalogById('webinar-catalog-apex-buildmybot');
    if (parsed.data.webinarId && !catalog) return res.status(404).json({ error: 'Catalog webinar not found' });
    const title = parsed.data.title ?? catalog?.title ?? 'The AI Workforce: APEX + BuildMyBot Live';
    const mode = parsed.data.mode ?? (catalog?.mode === 'cohost' ? 'cohost' : 'autonomous');
    const id = randomUUID();
    const slug = slugify(title);
    await db.execute(sql`
      INSERT INTO webinar_sessions
        (id, slug, title, description, host_name, mode, status, autonomous, current_segment, cta_label, cta_url,
         webinar_id, scheduled_at, presenter_state)
      VALUES
        (
          ${id},
          ${slug},
          ${title},
          ${parsed.data.description ?? catalog?.description ?? 'See how APEX and BuildMyBot work together as an AI workforce for prospecting, customer conversations, follow-up, and revenue operations.'},
          ${catalog?.host_name ?? 'Don'},
          ${mode},
          'draft',
          ${mode === 'autonomous'},
          0,
          ${parsed.data.ctaLabel ?? catalog?.cta_label ?? 'Explore BuildMyBot.app'},
          ${parsed.data.ctaUrl ?? catalog?.cta_url ?? 'https://buildmybot.app'},
          ${catalog?.id ?? null},
          ${parsed.data.scheduledAt ?? null},
          ${mode === 'autonomous' ? 'autonomous' : 'host_led'}
        )
    `);
    await recordEvent(id, 'session_created', 0, {});
    return res.status(201).json({ session: await getSessionById(id) });
  });

  router.get('/:id/dashboard', async (req, res) => {
    const session = await getSessionById(String(req.params.id));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const attendeeResult = await db.execute(sql`
      SELECT id, name, email, company, phone, engagement_score, joined_at, last_seen_at
      FROM webinar_attendees
      WHERE session_id = ${session.id}
      ORDER BY engagement_score DESC, joined_at ASC
    `);
    const questionResult = await db.execute(sql`
      SELECT id, attendee_id, question, answer, status, created_at, answered_at
      FROM webinar_questions
      WHERE session_id = ${session.id}
      ORDER BY created_at DESC
    `);
    const attendees = rows<{ name: string; engagement_score: number } & Record<string, unknown>>(attendeeResult);
    const questions = rows<{ status: string } & Record<string, unknown>>(questionResult);
    const catalog = await getCatalogById(session.webinar_id);
    const qualifyingResult = await db.execute(sql`
      SELECT attendee_id, question_id, answer, updated_at
      FROM webinar_qualifying_answers WHERE session_id = ${session.id}
      ORDER BY updated_at ASC
    `);
    return res.json({
      session,
      catalog,
      segments: await sessionSlides(session),
      attendees,
      questions,
      qualifyingAnswers: rows<Record<string, unknown>>(qualifyingResult),
      producer: buildWebinarProducerCue(session, attendees, questions, await sessionSlides(session)),
    });
  });

  router.post('/:id/start', async (req, res) => {
    const id = String(req.params.id);
    await db.execute(sql`
      UPDATE webinar_sessions
      SET status = 'live', started_at = COALESCE(started_at, now()), segment_started_at = now(), updated_at = now()
      WHERE id = ${id}
    `);
    const session = await getSessionById(id);
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    await recordEvent(id, 'session_started', session.current_segment, {});
    return res.json({ session });
  });

  router.post('/:id/pause', async (req, res) => {
    const id = String(req.params.id);
    await db.execute(sql`
      UPDATE webinar_sessions SET status = 'paused', updated_at = now() WHERE id = ${id}
    `);
    const session = await getSessionById(id);
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    await recordEvent(id, 'human_takeover', session.current_segment, {});
    return res.json({ session });
  });

  router.post('/:id/resume', async (req, res) => {
    const id = String(req.params.id);
    await db.execute(sql`
      UPDATE webinar_sessions SET status = 'live', segment_started_at = now(), updated_at = now() WHERE id = ${id}
    `);
    const session = await getSessionById(id);
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    await recordEvent(id, 'human_release', session.current_segment, {});
    return res.json({ session });
  });

  router.post('/:id/end', async (req, res) => {
    const id = String(req.params.id);
    await db.execute(sql`
      UPDATE webinar_sessions SET status = 'ended', ended_at = now(), updated_at = now() WHERE id = ${id}
    `);
    const session = await getSessionById(id);
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    await recordEvent(id, 'session_ended', session.current_segment, {});
    return res.json({ session });
  });

  router.post('/:id/segment', async (req, res) => {
    const id = String(req.params.id);
    const existing = await getSessionById(id);
    if (!existing) return res.status(404).json({ error: 'Webinar not found' });
    const slides = await sessionSlides(existing);
    const action = req.body?.action;
    const requested = action === 'next' || action === 'previous'
      ? nextSlideIndex(existing.current_segment, slides.length, action)
      : Number(req.body?.segment);
    if (!Number.isInteger(requested) || requested < 0 || requested >= slides.length) {
      return res.status(400).json({ error: 'Invalid segment' });
    }
    await db.execute(sql`
      UPDATE webinar_sessions
      SET current_segment = ${requested}, segment_started_at = now(), updated_at = now()
      WHERE id = ${id}
    `);
    const session = await getSessionById(id);
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    await recordEvent(id, 'segment_changed', requested, { automatic: false });
    return res.json({ session });
  });

  router.post('/:id/mode', async (req, res) => {
    const id = String(req.params.id);
    const autonomous = Boolean(req.body?.autonomous);
    const mode = autonomous ? 'autonomous' : 'cohost';
    await db.execute(sql`
      UPDATE webinar_sessions
      SET autonomous = ${autonomous}, mode = ${mode},
          presenter_state = ${autonomous ? 'autonomous' : 'host_led'}, updated_at = now()
      WHERE id = ${id}
    `);
    const session = await getSessionById(id);
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    return res.json({ session });
  });

  // Co-host handoff: host_led <-> avatar_led, autonomous, ended (terminal).
  router.post('/:id/presenter', async (req, res) => {
    const session = await getSessionById(String(req.params.id));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const action = String(req.body?.action ?? '') as PresenterAction;
    let next: PresenterState;
    try {
      next = transitionPresenter(presenterOf(session), action);
    } catch (error) {
      return res.status(409).json({ error: error instanceof Error ? error.message : 'Invalid transition' });
    }
    await db.execute(sql`
      UPDATE webinar_sessions
      SET presenter_state = ${next},
          autonomous = ${next === 'autonomous'},
          mode = ${next === 'autonomous' ? 'autonomous' : 'cohost'},
          segment_started_at = CASE WHEN ${presenterAutoAdvances(next)} THEN now() ELSE segment_started_at END,
          updated_at = now()
      WHERE id = ${session.id}
    `);
    await recordEvent(session.id, 'presenter_changed', session.current_segment, { action, presenterState: next });
    return res.json({ session: await getSessionById(session.id), presenterState: next });
  });

  // Post-webinar follow-up enrollment seam into the Phase 3 newsroom drip.
  // Approval-gated: enrollments wait; process-due stages into Pending Sends.
  // Nothing sends from here.
  // Owner-private: this seam writes into newsroom drip assets, so a
  // commercial webinar workspace must never reach it (Manual Phase 0).
  router.post('/:id/followup-enroll', requireOwnerPrivate, async (req, res) => {
    const session = await getSessionById(String(req.params.id));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const sequenceId = req.body?.sequenceId ? String(req.body.sequenceId) : null;
    const attendeeResult = await db.execute(sql`
      SELECT id, contact_id FROM webinar_attendees
      WHERE session_id = ${session.id} AND contact_id IS NOT NULL
      ORDER BY engagement_score DESC LIMIT 200
    `);
    const attendees = rows<{ id: string; contact_id: string }>(attendeeResult);
    let enrolled = 0;
    for (const attendee of attendees) {
      const existing = await db.execute(sql`
        SELECT id FROM newsroom_drip_enrollments
        WHERE story_id = ${`webinar:${session.id}`} AND contact_id = ${attendee.contact_id}
        LIMIT 1
      `);
      if (rows(existing).length > 0) continue;
      await db.execute(sql`
        INSERT INTO newsroom_drip_enrollments
          (id, story_id, sequence_id, contact_id, status, step_index, steps, templates, next_at)
        VALUES
          (${randomUUID()}, ${`webinar:${session.id}`}, ${sequenceId}, ${attendee.contact_id},
           'waiting', 0,
           '[{"channel":"sms","delayDays":0},{"channel":"email","delayDays":2},{"channel":"phone","delayDays":5}]'::jsonb,
           '{}'::jsonb, now())
      `);
      enrolled += 1;
    }
    await recordEvent(session.id, 'followup_enrolled', session.current_segment, { enrolled, sequenceId });
    return res.json({ ok: true, enrolled, eligible: attendees.length, approvalGated: true });
  });

  router.post('/:id/message', async (req, res) => {
    const session = await getSessionById(String(req.params.id));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });
    const message = String(req.body?.message ?? '').trim().slice(0, 1200);
    if (!message) return res.status(400).json({ error: 'Message is required' });
    await recordEvent(session.id, 'host_message', session.current_segment, { message });
    return res.json({ ok: true });
  });

  router.post('/:id/followup', async (req, res) => {
    const session = await getSessionById(String(req.params.id));
    if (!session) return res.status(404).json({ error: 'Webinar not found' });

    const attendeeResult = await db.execute(sql`
      SELECT id, name, email, company, phone, engagement_score, joined_at, last_seen_at
      FROM webinar_attendees
      WHERE session_id = ${session.id}
      ORDER BY engagement_score DESC, joined_at ASC
      LIMIT 100
    `);
    const questionResult = await db.execute(sql`
      SELECT attendee_id, question, answer
      FROM webinar_questions
      WHERE session_id = ${session.id}
      ORDER BY created_at ASC
      LIMIT 100
    `);
    const attendees = rows<{
      id: string;
      name: string;
      email: string;
      company: string | null;
      phone: string | null;
      engagement_score: number;
    }>(attendeeResult);
    const questions = rows<{ attendee_id: string; question: string; answer: string | null }>(questionResult);
    const qualified = attendees.filter((attendee) => attendee.engagement_score >= 15);
    if (qualified.length === 0) {
      return res.status(400).json({ error: 'No attendees have reached the follow-up threshold yet.' });
    }

    const attendeeLines = qualified.map((attendee) => {
      const theirQuestions = questions
        .filter((question) => question.attendee_id === attendee.id)
        .map((question) => question.question)
        .slice(0, 5);
      return [
        `- ${attendee.name} | ${attendee.company || 'company not supplied'} | ${attendee.email}`,
        `  engagement score: ${attendee.engagement_score}`,
        theirQuestions.length ? `  questions: ${theirQuestions.join(' | ')}` : '  questions: none submitted',
      ].join('\n');
    });

    const goalId = await ceo.submitGoal(
      `Follow up webinar leads — ${session.title}`,
      [
        `Follow up qualified attendees from webinar "${session.title}".`,
        '',
        'Use the existing APEX sales/outbound policy, suppression lists, approval rules, and campaign logging.',
        'Personalize follow-up from each attendee\'s company, engagement, and submitted questions.',
        'Do not send SMS or place an outbound call unless the existing compliance policy establishes the required consent/authority for that channel. Never infer consent from webinar registration alone.',
        'Prefer a helpful recap and a concrete next step over generic sales copy. Record every attempted contact and result.',
        '',
        'Qualified attendees (engagement score >= 15):',
        ...attendeeLines,
      ].join('\n'),
      2,
    );
    await recordEvent(session.id, 'followup_goal_created', session.current_segment, {
      goalId,
      qualifiedAttendees: qualified.length,
    });
    return res.json({ goalId, qualifiedAttendees: qualified.length });
  });

  return router;
}
