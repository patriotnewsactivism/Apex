// Automatic post-call QA for Daniel. Reviews run in the background and fail safely.
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import {
  db,
  outboundCallEvents,
  outboundCallQa,
  outboundCallQaLessons,
} from '@workspace/db';
import { generateQaCompletion, setBrainLessonProvider } from './outbound-call-campaign-brain.js';
import { clearLiveCoach, queueLiveCoach, type LiveCoachRuntime } from './outbound-call-campaign-live-coach.js';
import { campaignConfig, getCampaign, getLead, getSession, type SessionRow } from './outbound-call-campaign-store.js';
import {
  MAX_ACTIVE_QA_LESSONS,
  buildQaMessages,
  buildQaTimings,
  danielLiveCoachEnabled,
  danielQaEnabled,
  hasQaTimingIssue,
  hasUnansweredHelloRepeat,
  isQaVoicemail,
  detectDeterministicQaFlags,
  mergeQaLessons,
  qaReviewIntervalMs,
  parseQaReview,
  qaGateWaitMs,
  sanitizeQaLesson,
  type ActiveQaLesson,
  type QaTurnGap,
} from './outbound-call-campaign-qa-rules.js';

interface InflightReview {
  campaignId: string;
  promise: Promise<void>;
  startedAt: number;
  gateExpired: boolean;
}

const inflight = new Map<string, InflightReview>();
const cache = new Map<string, { lessons: ActiveQaLesson[]; loadedAt: number }>();
const loading = new Map<string, Promise<ActiveQaLesson[]>>();
const versions = new Map<string, number>();
const turns = new Map<string, { lastWho: 'Them' | 'Agent'; lastAt: number; gaps: QaTurnGap[]; updatedAt: number }>();
const CACHE_MS = 30_000;
const RECOMMENDATION_COOLDOWN_MS = 10 * 60_000;

function warn(action: string, error: unknown): void {
  // Do not log transcripts, contact details or provider payloads.
  const name = error instanceof Error ? error.name : 'Error';
  console.warn('[outbound-qa] ' + action + ' failed (' + name + ')');
}

async function bounded<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), Math.max(0, ms)); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function cleanActive(value: unknown): ActiveQaLesson[] {
  if (!Array.isArray(value)) return [];
  const result: ActiveQaLesson[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const row = item as ActiveQaLesson;
    const lesson = sanitizeQaLesson(row.lesson);
    if (lesson) result.push({ ...row, lesson });
    if (result.length >= MAX_ACTIVE_QA_LESSONS) break;
  }
  return result;
}

function setCache(campaignId: string, lessons: ActiveQaLesson[], loadedAt = Date.now()): void {
  cache.delete(campaignId);
  cache.set(campaignId, { lessons: cleanActive(lessons), loadedAt });
  if (cache.size > 500) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
}

async function readActiveLessons(campaignId: string): Promise<ActiveQaLesson[]> {
  const [row] = await db.select().from(outboundCallQaLessons).where(eq(outboundCallQaLessons.campaignId, campaignId)).limit(1);
  return cleanActive(row?.lessons ?? []);
}

function refreshLessons(campaignId: string): Promise<ActiveQaLesson[]> {
  const existing = loading.get(campaignId);
  if (existing) return existing;
  const version = versions.get(campaignId) ?? 0;
  const promise = (async () => {
    try {
      const lessons = await readActiveLessons(campaignId);
      if ((versions.get(campaignId) ?? 0) === version) setCache(campaignId, lessons);
      return cache.get(campaignId)?.lessons ?? lessons;
    } catch (error) {
      warn('loading lessons', error);
      if ((versions.get(campaignId) ?? 0) === version) {
        // Short negative cache avoids adding database failures to every spoken turn.
        setCache(campaignId, cache.get(campaignId)?.lessons ?? [], Date.now() - CACHE_MS + 5_000);
      }
      return cache.get(campaignId)?.lessons ?? [];
    } finally {
      loading.delete(campaignId);
    }
  })();
  loading.set(campaignId, promise);
  return promise;
}

/** Cached lessons for a live turn. A cold cache waits only briefly so replies stay fast. */
export async function activeQaLessons(campaignId: string, coldWaitMs = 100): Promise<string[]> {
  if (!danielQaEnabled()) return [];
  try {
    const cached = cache.get(campaignId);
    if (cached) {
      if (Date.now() - cached.loadedAt >= CACHE_MS) void refreshLessons(campaignId);
      return cleanActive(cached.lessons).map((l) => l.lesson);
    }
    const lessons = await bounded(refreshLessons(campaignId), coldWaitMs, []);
    return danielQaEnabled() ? cleanActive(lessons).map((l) => l.lesson) : [];
  } catch (error) {
    warn('reading lessons', error);
    return [];
  }
}

setBrainLessonProvider((campaignId) => activeQaLessons(campaignId));

/** Record approximate transcript intervals; never throws and never delays a call. */
export function recordQaTranscriptTurn(sessionId: string, who: string): void {
  try {
    if (!danielQaEnabled() || (who !== 'Them' && who !== 'Agent')) return;
    const now = Date.now();
    const current = turns.get(sessionId);
    if (!current) {
      if (turns.size >= 1000) {
        const first = turns.keys().next().value;
        if (first !== undefined) turns.delete(first);
      }
      turns.set(sessionId, { lastWho: who, lastAt: now, gaps: [], updatedAt: now });
      return;
    }
    if (current.lastWho !== who) {
      current.gaps.push({ from: current.lastWho, to: who, gapMs: Math.max(0, now - current.lastAt) });
      if (current.gaps.length > 40) current.gaps.shift();
    }
    current.lastWho = who;
    current.lastAt = now;
    current.updatedAt = now;
  } catch {
    // Timing capture is optional.
  }
}

function eventTurnGaps(details: Array<Record<string, unknown>>): QaTurnGap[] {
  const result: QaTurnGap[] = [];
  for (const detail of details) {
    for (const key of ['gap_ms', 'gapMs', 'reply_gap_ms', 'replyGapMs', 'response_gap_ms', 'responseGapMs', 'turn_gap_ms', 'turnGapMs']) {
      const value = detail?.[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        result.push({ from: 'Them', to: 'Agent', gapMs: value });
        break;
      }
    }
  }
  return result.slice(-40);
}

function eligible(session: SessionRow): boolean {
  if (!danielQaEnabled() || isQaVoicemail(session)) return false;
  if ((session.agentId || 'RT01') !== 'RT01' || (session.spokenName || 'Daniel') !== 'Daniel') return false;
  // Busy and unanswered dials contain no conversation to review.
  return Boolean(session.answeredAt || session.transcript?.trim());
}

async function reviewCall(sessionId: string, capturedGaps: QaTurnGap[]): Promise<void> {
  if (!danielQaEnabled()) return;
  const session = await getSession(sessionId);
  if (!session || !eligible(session)) return;
  const [existing] = await db.select({ id: outboundCallQa.id }).from(outboundCallQa).where(eq(outboundCallQa.sessionId, sessionId)).limit(1);
  if (existing) return;

  const campaign = await getCampaign(session.campaignId);
  if (!campaign) return;
  const config = campaignConfig(campaign);
  const [lead, events, previous] = await Promise.all([
    session.leadId ? getLead(session.leadId).catch(() => null) : Promise.resolve(null),
    db.select({ detail: outboundCallEvents.detail }).from(outboundCallEvents)
      .where(and(eq(outboundCallEvents.campaignId, session.campaignId), eq(outboundCallEvents.callId, session.id)))
      .orderBy(desc(outboundCallEvents.createdAt)).limit(100).catch(() => []),
    readActiveLessons(session.campaignId),
  ]);
  if (!danielQaEnabled()) return;

  const gaps = capturedGaps.length ? capturedGaps : eventTurnGaps(events.slice().reverse().map((e) => e.detail));
  const timings = buildQaTimings(session, session.transcript, gaps);
  timings.unanswered_hello_repeat = hasUnansweredHelloRepeat(session.transcript);
  const detFlags = detectDeterministicQaFlags(session.transcript, session.outcome);
  Object.assign(timings, detFlags);

  const privateTerms: Array<string | null | undefined> = [];
  if (lead) {
    privateTerms.push(lead.businessName, lead.decisionMakerName, lead.businessEmail, lead.decisionMakerDirectContact, lead.websiteUrl, lead.city);
    for (const part of (lead.decisionMakerName ?? '').split(/\s+/)) privateTerms.push(part);
  }
  privateTerms.push(session.websiteContactName, session.capturedEmail);

  const reviewed = await generateQaCompletion(
    buildQaMessages({
      transcript: session.transcript,
      timings,
      outcome: session.outcome,
      stage: session.stage,
      existingLessons: previous.map((l) => l.lesson),
    }),
    (raw) => parseQaReview(raw, privateTerms),
  );
  const result = reviewed.result;
  const model = reviewed.model;
  if (detFlags.premature_callback_hangup) {
    result.problems.unshift({ type: 'premature_callback_hangup', quote: '', fix: 'Wait for an actual callback day or time before closing the call' });
    result.lessons = ['Do not end the call or say you will pass details along until the caller gives a callback time or clearly says goodbye.', ...result.lessons].slice(0, 3);
  }
  if (detFlags.repeated_caller_answer) {
    result.problems.unshift({ type: 'repeated_caller_answer', quote: '', fix: 'Let the caller finish and do not re-answer an echo of their previous reply' });
  }
  if (!danielQaEnabled()) return;

  const timingIssue = hasQaTimingIssue(result.problems, timings);
  timings.timing_issue = timingIssue;

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'outbound-qa:' + session.campaignId}))`);
    const [inserted] = await tx.insert(outboundCallQa).values({
      id: randomUUID(),
      sessionId: session.id,
      campaignId: session.campaignId,
      score: result.score,
      problems: result.problems,
      lessons: result.lessons,
      timings,
      model,
    }).onConflictDoNothing({ target: outboundCallQa.sessionId }).returning({ id: outboundCallQa.id });
    if (!inserted || !danielQaEnabled()) return;

    const [current] = await tx.select().from(outboundCallQaLessons)
      .where(eq(outboundCallQaLessons.campaignId, session.campaignId)).limit(1);
    const active = mergeQaLessons(current?.lessons ?? [], result.lessons);
    await tx.insert(outboundCallQaLessons).values({
      campaignId: session.campaignId,
      lessons: active,
      updatedAt: new Date(),
    }).onConflictDoUpdate({
      target: outboundCallQaLessons.campaignId,
      set: { lessons: active, updatedAt: new Date() },
    });
    await tx.insert(outboundCallEvents).values({
      id: randomUUID(),
      campaignId: session.campaignId,
      leadId: session.leadId,
      callId: session.id,
      kind: 'qa_review',
      message: `QA reviewed call right after hangup: score ${result.score}/100, ${result.problems.length} problem(s), ${result.lessons.length} lesson(s); active lessons now ${active.length}.`,
      detail: {
        score: result.score,
        problems: result.problems.map((pr) => ({ type: pr.type, fix: pr.fix })),
        lessons_proposed: result.lessons,
        active_lessons: active.map((l) => l.lesson),
        model,
      },
    });

    if (timingIssue) {
      const recent = await tx.select({ sessionId: outboundCallQa.sessionId, timings: outboundCallQa.timings })
        .from(outboundCallQa).where(eq(outboundCallQa.campaignId, session.campaignId))
        .orderBy(desc(outboundCallQa.createdAt)).limit(5);
      const affected = recent.filter((r) => r.timings?.timing_issue === true);
      const [lastRecommendation] = await tx.select({ id: outboundCallEvents.id }).from(outboundCallEvents)
        .where(and(
          eq(outboundCallEvents.campaignId, session.campaignId),
          eq(outboundCallEvents.kind, 'qa_recommendation'),
          gte(outboundCallEvents.createdAt, new Date(Date.now() - RECOMMENDATION_COOLDOWN_MS)),
        )).limit(1);
      if (affected.length >= 2 && !lastRecommendation) {
        const setting = (name: string, currentValue: number, target: number, min: number, max: number) => ({
          current: currentValue,
          suggested: Math.max(min, Math.min(max, Math.min(currentValue, target))),
          min,
          max,
        });
        await tx.insert(outboundCallEvents).values({
          id: randomUUID(),
          campaignId: session.campaignId,
          leadId: session.leadId,
          callId: session.id,
          kind: 'qa_recommendation',
          message: 'Repeated dead air or repeated hellos in recent calls. Review Daniel opening and response timing; no settings were changed.',
          detail: {
            recommendation: 'reduce_response_delay',
            applied: false,
            target_response_ms: { min: 500, max: 750 },
            affected_session_ids: affected.map((r) => r.sessionId),
            reviewed_calls: recent.length,
            opener: 'Check the opening path so Daniel starts about 0.5 seconds after the first human speech, without waiting for answering-machine detection.',
            settings: {
              'agent.pauseMs': setting('agent.pauseMs', config.agent.pauseMs, 500, 200, 2500),
              'agent.silenceEndpointMs': setting('agent.silenceEndpointMs', config.agent.silenceEndpointMs, 500, 200, 3000),
              'cadence.endpointSilenceMs': setting('cadence.endpointSilenceMs', config.cadence.endpointSilenceMs ?? 800, 700, 700, 900),
              'cadence.replyDelayMs': setting('cadence.replyDelayMs', config.cadence.replyDelayMs ?? 400, 300, 300, 500),
            },
          },
        });
      }
    }
  });

  // Reload committed state so a concurrent transaction cannot publish an older list.
  versions.set(session.campaignId, (versions.get(session.campaignId) ?? 0) + 1);
  const pendingLoad = loading.get(session.campaignId);
  if (pendingLoad) await bounded(pendingLoad, 1000, []);
  versions.set(session.campaignId, (versions.get(session.campaignId) ?? 0) + 1);
  await refreshCommittedLessons(session.campaignId);
}

async function refreshCommittedLessons(campaignId: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const version = versions.get(campaignId) ?? 0;
    try {
      const lessons = await readActiveLessons(campaignId);
      if ((versions.get(campaignId) ?? 0) !== version) continue;
      versions.set(campaignId, version + 1);
      setCache(campaignId, lessons);
      return;
    } catch (error) {
      warn('refreshing saved lessons', error);
      cache.delete(campaignId);
      return;
    }
  }
  cache.delete(campaignId);
}

/** Start a review immediately and register it before returning. Never throws or blocks the hangup. */
export function coachAfterTurn(runtime: LiveCoachRuntime, session: SessionRow, reply: string, ending: boolean): void {
  queueLiveCoach(runtime, session, reply, ending, turns.get(session.id)?.gaps ?? []);
}

let lastReviewStartedAt = 0;
let deferredWindow: {
  timer: ReturnType<typeof setTimeout>;
  session: SessionRow;
  captured: QaTurnGap[];
} | null = null;

function startReviewEntry(session: SessionRow, captured: QaTurnGap[]): void {
  lastReviewStartedAt = Date.now();
  const entry: InflightReview = {
    campaignId: session.campaignId,
    promise: Promise.resolve(),
    startedAt: Date.now(),
    gateExpired: false,
  };
  entry.promise = Promise.resolve()
    .then(() => reviewCall(session.id, captured))
    .catch((error) => warn('review', error))
    .finally(() => {
      if (inflight.get(session.id) === entry) inflight.delete(session.id);
    });
  inflight.set(session.id, entry);
}

export function queuePostCallQa(session: SessionRow): void {
  try {
    clearLiveCoach(session.id);
    const captured = turns.get(session.id)?.gaps.slice() ?? [];
    turns.delete(session.id);
    if (!eligible(session) || inflight.has(session.id)) return;
    const intervalMs = qaReviewIntervalMs();
    const now = Date.now();
    if (intervalMs > 0 && lastReviewStartedAt > 0 && now - lastReviewStartedAt < intervalMs) {
      // Backoff mode (e.g. OUTBOUND_DANIEL_QA_INTERVAL_MS=300000 for every 5 minutes):
      // keep the first deferred call of this window and review it when the window ends.
      if (!deferredWindow) {
        const delay = Math.max(1000, intervalMs - (now - lastReviewStartedAt));
        deferredWindow = {
          session,
          captured,
          timer: setTimeout(() => {
            const w = deferredWindow;
            deferredWindow = null;
            if (w) startReviewEntry(w.session, w.captured);
          }, delay),
        };
        deferredWindow.timer.unref?.();
      }
      return;
    }
    if (deferredWindow) { clearTimeout(deferredWindow.timer); deferredWindow = null; }
    startReviewEntry(session, captured);
  } catch (error) {
    warn('scheduling review', error);
  }
}


/**
 * Before dialing, wait up to about eight seconds for this campaign's reviews.
 * Returns true when dialing waited, so the caller can recheck campaign status.
 * On timeout, dialing proceeds and late lessons are cached as soon as they are saved.
 */
export async function waitForCampaignQa(campaignId: string): Promise<boolean> {
  try {
    if (!danielQaEnabled()) return false;
    const started = Date.now();
    const limit = qaGateWaitMs();
    let waited = false;
    while (limit > 0 && qaGateWaitMs() > 0) {
      const now = Date.now();
      const pending: InflightReview[] = [];
      for (const entry of inflight.values()) {
        if (entry.campaignId !== campaignId || entry.gateExpired) continue;
        if (now - entry.startedAt >= limit) {
          entry.gateExpired = true;
          continue;
        }
        pending.push(entry);
      }
      if (!pending.length) break;
      const remaining = Math.min(
        limit - (now - started),
        Math.max(...pending.map((entry) => entry.startedAt + limit - now)),
      );
      if (remaining <= 0) {
        for (const entry of pending) entry.gateExpired = true;
        break;
      }
      waited = true;
      const finished = await bounded(Promise.all(pending.map((entry) => entry.promise)).then(() => true), remaining, false);
      if (!finished) {
        for (const entry of inflight.values()) {
          if (entry.campaignId === campaignId) entry.gateExpired = true;
        }
        console.info('[outbound-qa] wait limit reached; dialing continues while review finishes');
        break;
      }
    }
    // Preload before the phone rings, leaving live replies on the in-memory path.
    if (danielQaEnabled()) {
      const cached = cache.get(campaignId);
      if (!cached || Date.now() - cached.loadedAt >= CACHE_MS) {
        await bounded(refreshLessons(campaignId), 500, []);
      }
    }
    return waited;
  } catch (error) {
    warn('waiting for review', error);
    return false;
  }
}

export async function getCampaignQa(campaignId: string): Promise<Record<string, unknown>> {
  const [reviews, activeLessons, recommendations, liveCoaching] = await Promise.all([
    db.select().from(outboundCallQa).where(eq(outboundCallQa.campaignId, campaignId)).orderBy(desc(outboundCallQa.createdAt)).limit(50),
    readActiveLessons(campaignId),
    db.select().from(outboundCallEvents)
      .where(and(eq(outboundCallEvents.campaignId, campaignId), eq(outboundCallEvents.kind, 'qa_recommendation')))
      .orderBy(desc(outboundCallEvents.createdAt)).limit(10),
    db.select().from(outboundCallEvents)
      .where(and(eq(outboundCallEvents.campaignId, campaignId), eq(outboundCallEvents.kind, 'qa_live')))
      .orderBy(desc(outboundCallEvents.createdAt)).limit(50),
  ]);
  const pendingReviews = [...inflight.values()].filter((entry) => entry.campaignId === campaignId).length;
  return {
    campaignId,
    enabled: danielQaEnabled(),
    gateWaitMs: qaGateWaitMs(),
    pendingReviews,
    reviews,
    activeLessons,
    recommendations,
    liveCoachEnabled: danielLiveCoachEnabled(),
    liveCoaching,
  };
}
