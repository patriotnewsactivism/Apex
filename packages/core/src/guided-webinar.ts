// Guided webinar capability (Manual Phase 2) — pure logic.
//
// The Phase 4 catalog (webinar-platform.ts) already gives rooms as data:
// slides, knowledge docs, qualifying questions, CTA, co-host presenter
// states, honest attendance. This module adds the guided-track layer the
// manual requires on top of that shared room model: ordered steps
// (content / question / media / calculation / summary / finish), media
// with placeholder labeling + captions, calculations, a finish action,
// preview-before-publish validation, workspace scoping (commercial tracks
// never pull owner-private newsroom assets), one progress record per
// session+attendee with resume + channel switch, host pace / jump-back,
// one-question-at-a-time with assumption confirmation, an attendee-visible
// summary + CTA, a booking/application seam that persists only on submit,
// and honest session metrics. Everything here is deterministic; routes own
// persistence. No attendance or metric is ever fabricated: rates are null
// when the denominator is zero.

import { webinarSlugify } from './webinar-platform.js';

// ── Track model ──────────────────────────────────────────────────────────────

export type GuidedStepKind = 'content' | 'question' | 'media' | 'calculation' | 'summary' | 'finish';
export type GuidedChannel = 'avatar' | 'voice' | 'chat' | 'text';
export type TrackVisibility = 'commercial' | 'owner_private';
export type FinishActionKind = 'booking' | 'application' | 'setup' | 'onboarding' | 'none';

export interface GuidedMedia {
  id: string;
  kind: 'video' | 'audio' | 'image' | 'screen_capture';
  /** Source URL when real footage exists; null while a placeholder. */
  src: string | null;
  /** True until source footage is ready — must stay visibly labeled. */
  placeholder: boolean;
  placeholderLabel?: string;
  /** Caption text/track label where available; null = captions not yet available. */
  captions: string | null;
  altText: string;
}

export interface GuidedQuestion {
  id: string;
  prompt: string;
  /** Plain-language explanation of what is being asked and why. */
  explanation?: string;
  input: 'number' | 'percent' | 'currency' | 'choice' | 'text';
  choices?: string[];
  /** Key assumptions the guide must confirm back before continuing. */
  confirmAssumption?: boolean;
  required?: boolean;
}

export interface GuidedCalculation {
  id: string;
  /** Calculator key resolved by the track (e.g. 'buildmybot-roi'). */
  calculator: string;
  inputQuestionIds: string[];
  /** Projections are always labeled estimates in the room. */
  estimateLabel: string;
}

export interface GuidedFinishAction {
  kind: FinishActionKind;
  label: string;
  /** Existing booking/application route once verified; null = seam only. */
  route: string | null;
}

export interface GuidedStep {
  id: string;
  kind: GuidedStepKind;
  title: string;
  narration: string;
  question?: GuidedQuestion;
  media?: GuidedMedia;
  calculation?: GuidedCalculation;
  /** Host may jump back to this step to explain a result. */
  jumpBackTarget?: boolean;
}

export interface GuidedTrack {
  slug: string;
  title: string;
  /** Workspace the room + assets are scoped to. Required, never implicit. */
  workspaceId: string;
  visibility: TrackVisibility;
  /** Asset references; commercial tracks may not reference newsroom assets. */
  assetRefs: string[];
  steps: GuidedStep[];
  finishAction: GuidedFinishAction;
  status: 'draft' | 'preview' | 'published' | 'archived';
}

const NEWSROOM_ASSET_PREFIXES = ['newsroom:', 'newsroom/', 'wtp-newsroom', 'owner-private:'];

export function isNewsroomAssetRef(ref: string): boolean {
  const lower = ref.trim().toLowerCase();
  return NEWSROOM_ASSET_PREFIXES.some((p) => lower.startsWith(p));
}

function cleanMedia(media: GuidedMedia, index: number): GuidedMedia {
  const placeholder = media.placeholder || !media.src;
  return {
    id: webinarSlugify(media.id || `media-${index + 1}`),
    kind: media.kind,
    src: placeholder ? null : String(media.src).trim().slice(0, 1000),
    placeholder,
    placeholderLabel: placeholder
      ? String(media.placeholderLabel ?? 'Placeholder — source footage not yet captured').trim().slice(0, 200)
      : undefined,
    captions: media.captions ? String(media.captions).trim().slice(0, 500) : null,
    altText: String(media.altText ?? '').trim().slice(0, 300),
  };
}

export function normalizeGuidedTrack(input: GuidedTrack): GuidedTrack {
  const title = String(input.title ?? '').trim().slice(0, 180);
  if (title.length < 3) throw new Error('Track title is required');
  const workspaceId = String(input.workspaceId ?? '').trim().slice(0, 120);
  if (!workspaceId) throw new Error('Track workspaceId is required (rooms are workspace-scoped)');
  const visibility: TrackVisibility = input.visibility === 'owner_private' ? 'owner_private' : 'commercial';
  const assetRefs = (input.assetRefs ?? []).map((r) => String(r).trim().slice(0, 300)).filter(Boolean).slice(0, 100);
  if (visibility === 'commercial' && assetRefs.some(isNewsroomAssetRef)) {
    throw new Error('Commercial tracks must not pull owner-private newsroom assets');
  }
  const steps = (input.steps ?? []).slice(0, 60).map((step, i): GuidedStep => ({
    id: webinarSlugify(step.id || step.title || `step-${i + 1}`),
    kind: step.kind,
    title: String(step.title ?? '').trim().slice(0, 180) || `Step ${i + 1}`,
    narration: String(step.narration ?? '').trim().slice(0, 4000),
    question: step.question
      ? {
          id: webinarSlugify(step.question.id || `q-${i + 1}`),
          prompt: String(step.question.prompt ?? '').trim().slice(0, 500),
          explanation: step.question.explanation ? String(step.question.explanation).trim().slice(0, 500) : undefined,
          input: step.question.input,
          choices: (step.question.choices ?? []).map((c) => String(c).trim().slice(0, 120)).filter(Boolean).slice(0, 8),
          confirmAssumption: Boolean(step.question.confirmAssumption),
          required: step.question.required !== false,
        }
      : undefined,
    media: step.media ? cleanMedia(step.media, i) : undefined,
    calculation: step.calculation
      ? {
          id: webinarSlugify(step.calculation.id || `calc-${i + 1}`),
          calculator: String(step.calculation.calculator ?? '').trim().slice(0, 80),
          inputQuestionIds: (step.calculation.inputQuestionIds ?? []).map((q) => webinarSlugify(q)).slice(0, 20),
          estimateLabel: String(step.calculation.estimateLabel ?? 'Estimate — your actual results will vary.').trim().slice(0, 200),
        }
      : undefined,
    jumpBackTarget: Boolean(step.jumpBackTarget),
  }));
  const seen = new Set<string>();
  for (const step of steps) {
    if (seen.has(step.id)) step.id = `${step.id}-${seen.size + 1}`;
    seen.add(step.id);
  }
  return {
    slug: webinarSlugify(input.slug || title),
    title,
    workspaceId,
    visibility,
    assetRefs,
    steps,
    finishAction: {
      kind: input.finishAction?.kind ?? 'none',
      label: String(input.finishAction?.label ?? 'Continue').trim().slice(0, 120) || 'Continue',
      route: input.finishAction?.route ? String(input.finishAction.route).trim().slice(0, 500) : null,
    },
    status: input.status ?? 'draft',
  };
}

// ── Preview before publish ───────────────────────────────────────────────────

export interface TrackPreview {
  slug: string;
  title: string;
  workspaceId: string;
  visibility: TrackVisibility;
  stepCount: number;
  questionCount: number;
  media: Array<{ stepId: string; placeholder: boolean; label: string | null; captionsAvailable: boolean }>;
  calculations: string[];
  finishAction: GuidedFinishAction;
  /** Problems that block publishing; preview itself always renders. */
  publishBlockers: string[];
  publishable: boolean;
}

export function previewGuidedTrack(track: GuidedTrack): TrackPreview {
  const blockers: string[] = [];
  if (track.status === 'archived') blockers.push('Archived tracks cannot be published');
  if (track.steps.length === 0) blockers.push('Track has no steps');
  if (!track.steps.some((s) => s.kind === 'summary')) blockers.push('Track has no attendee summary step');
  if (!track.steps.some((s) => s.kind === 'finish')) blockers.push('Track has no finish step');
  if (track.finishAction.kind !== 'none' && !track.finishAction.route) {
    blockers.push('Finish action route is not verified yet (seam only)');
  }
  if (track.finishAction.route && !/^(\/|https:\/\/)/.test(track.finishAction.route)) {
    blockers.push('Finish action route must be an internal path or https URL');
  }
  const questionIds = new Set(track.steps.flatMap((s) => (s.question ? [s.question.id] : [])));
  for (const step of track.steps) {
    if (step.kind === 'question' && !step.question?.prompt) blockers.push(`Question step ${step.id} has no prompt`);
    if (step.media && !step.media.placeholder && !step.media.captions && step.media.kind !== 'image') {
      blockers.push(`Media ${step.media.id} is real footage without captions`);
    }
    if (step.media && !step.media.altText) blockers.push(`Media ${step.media.id} has no alt text`);
    for (const qid of step.calculation?.inputQuestionIds ?? []) {
      if (!questionIds.has(qid)) blockers.push(`Calculation ${step.calculation!.id} references unknown question ${qid}`);
    }
  }
  if (track.visibility === 'commercial' && track.assetRefs.some(isNewsroomAssetRef)) {
    blockers.push('Commercial track references owner-private newsroom assets');
  }
  return {
    slug: track.slug,
    title: track.title,
    workspaceId: track.workspaceId,
    visibility: track.visibility,
    stepCount: track.steps.length,
    questionCount: questionIds.size,
    media: track.steps.flatMap((s) =>
      s.media
        ? [{ stepId: s.id, placeholder: s.media.placeholder, label: s.media.placeholderLabel ?? null, captionsAvailable: Boolean(s.media.captions) }]
        : [],
    ),
    calculations: track.steps.flatMap((s) => (s.calculation ? [s.calculation.calculator] : [])),
    finishAction: track.finishAction,
    publishBlockers: blockers,
    publishable: blockers.length === 0,
  };
}

/** Publish gate: draft/preview -> published only when preview is clean. */
export function publishGuidedTrack(track: GuidedTrack): GuidedTrack {
  const preview = previewGuidedTrack(track);
  if (!preview.publishable) {
    throw new Error(`Track is not publishable: ${preview.publishBlockers.join('; ')}`);
  }
  return { ...track, status: 'published' };
}

/** Workspace scoping check for room access + customer assets. */
export function trackAccessibleFromWorkspace(track: GuidedTrack, workspaceId: string): boolean {
  return Boolean(workspaceId) && track.workspaceId === workspaceId;
}

// ── One progress record per session+attendee ─────────────────────────────────
// Resume and channel switch (avatar -> voice -> chat -> text fallback)
// continue from the same record: answered questions are never re-asked.

export interface GuidedProgress {
  sessionId: string;
  attendeeId: string;
  trackSlug: string;
  channel: GuidedChannel;
  currentStepIndex: number;
  answers: Record<string, string>;
  /** Assumption question ids the attendee has confirmed back. */
  confirmedAssumptions: string[];
  status: 'in_progress' | 'completed' | 'abandoned';
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export function newGuidedProgress(input: {
  sessionId: string;
  attendeeId: string;
  trackSlug: string;
  channel?: GuidedChannel;
  now?: Date;
}): GuidedProgress {
  const now = (input.now ?? new Date()).toISOString();
  return {
    sessionId: input.sessionId,
    attendeeId: input.attendeeId,
    trackSlug: input.trackSlug,
    channel: input.channel ?? 'avatar',
    currentStepIndex: 0,
    answers: {},
    confirmedAssumptions: [],
    status: 'in_progress',
    startedAt: now,
    updatedAt: now,
    completedAt: null,
  };
}

/**
 * Merge a client progress patch into the stored record (resume / channel
 * switch). Monotonic by design: a stale client can never regress the step,
 * wipe confirmed assumptions, or un-complete a finished session; correcting
 * an answer still invalidates that answer's confirmation. The progress
 * route's SQL upsert mirrors these rules.
 */
export function mergeGuidedProgress(
  existing: GuidedProgress,
  patch: Partial<Pick<GuidedProgress, 'channel' | 'currentStepIndex' | 'answers' | 'confirmedAssumptions' | 'status'>>,
  track?: GuidedTrack,
  now = new Date(),
): GuidedProgress {
  const patchAnswers = Object.fromEntries(
    Object.entries(patch.answers ?? {}).slice(0, 50)
      .map(([k, v]) => [String(k).slice(0, 80), String(v).slice(0, 500)]),
  );
  const changedKeys = Object.keys(patchAnswers).filter((k) => existing.answers[k] !== patchAnswers[k]);
  const maxStep = track ? Math.max(0, track.steps.length - 1) : Number.MAX_SAFE_INTEGER;
  const completed = existing.status === 'completed' || patch.status === 'completed';
  return {
    ...existing,
    channel: patch.channel ?? existing.channel,
    currentStepIndex: Math.min(maxStep, Math.max(existing.currentStepIndex, Math.floor(patch.currentStepIndex ?? 0) || 0)),
    answers: { ...existing.answers, ...patchAnswers },
    confirmedAssumptions: [...new Set([
      ...existing.confirmedAssumptions.filter((id) => !changedKeys.includes(id)),
      ...(patch.confirmedAssumptions ?? []).map(String).slice(0, 50),
    ])],
    status: completed ? 'completed' : (patch.status ?? existing.status),
    completedAt: completed ? (existing.completedAt ?? now.toISOString()) : existing.completedAt,
    updatedAt: now.toISOString(),
  };
}

/** Channel switch keeps step + answers; text is the always-available fallback. */
export function switchProgressChannel(progress: GuidedProgress, channel: GuidedChannel, now = new Date()): GuidedProgress {
  return { ...progress, channel, updatedAt: now.toISOString() };
}

/**
 * The single next question to ask (one at a time), skipping answered ones.
 * Returns the confirmation prompt first when a key assumption is unconfirmed.
 */
export function nextGuidedPrompt(
  track: GuidedTrack,
  progress: GuidedProgress,
): { stepIndex: number; question: GuidedQuestion; needsConfirmation: boolean } | null {
  for (let i = 0; i < track.steps.length; i += 1) {
    const q = track.steps[i]!.question;
    if (!q) continue;
    if (!progress.answers[q.id]?.trim()) return { stepIndex: i, question: q, needsConfirmation: false };
    if (q.confirmAssumption && !progress.confirmedAssumptions.includes(q.id)) {
      return { stepIndex: i, question: q, needsConfirmation: true };
    }
  }
  return null;
}

export function answerGuidedQuestion(
  track: GuidedTrack,
  progress: GuidedProgress,
  questionId: string,
  answer: string,
  now = new Date(),
): GuidedProgress {
  const stepIndex = track.steps.findIndex((s) => s.question?.id === questionId);
  if (stepIndex < 0) throw new Error(`Unknown question ${questionId}`);
  const value = String(answer ?? '').trim().slice(0, 500);
  if (!value && track.steps[stepIndex]!.question!.required) throw new Error('Answer is required');
  return {
    ...progress,
    answers: { ...progress.answers, [questionId]: value },
    // Correcting an answer invalidates its earlier confirmation.
    confirmedAssumptions: progress.confirmedAssumptions.filter((id) => id !== questionId),
    currentStepIndex: Math.max(progress.currentStepIndex, stepIndex),
    updatedAt: now.toISOString(),
  };
}

export function confirmGuidedAssumption(progress: GuidedProgress, questionId: string, now = new Date()): GuidedProgress {
  if (!progress.answers[questionId]?.trim()) throw new Error('Cannot confirm an unanswered assumption');
  return {
    ...progress,
    confirmedAssumptions: [...new Set([...progress.confirmedAssumptions, questionId])],
    updatedAt: now.toISOString(),
  };
}

export function completeGuidedProgress(progress: GuidedProgress, now = new Date()): GuidedProgress {
  return { ...progress, status: 'completed', completedAt: now.toISOString(), updatedAt: now.toISOString() };
}

// ── Host pace + jump-back ────────────────────────────────────────────────────

export type HostPaceAction = 'advance' | 'hold' | 'jump_back' | 'jump_to';

export function hostPaceStep(
  track: GuidedTrack,
  currentStepIndex: number,
  action: HostPaceAction,
  targetStepId?: string,
): number {
  const last = track.steps.length - 1;
  if (last < 0) return 0;
  if (action === 'hold') return Math.max(0, Math.min(last, currentStepIndex));
  if (action === 'advance') return Math.min(last, currentStepIndex + 1);
  if (action === 'jump_back') {
    // Jump back to the nearest earlier explanation target, else one step.
    for (let i = currentStepIndex - 1; i >= 0; i -= 1) {
      if (track.steps[i]!.jumpBackTarget) return i;
    }
    return Math.max(0, currentStepIndex - 1);
  }
  const target = track.steps.findIndex((s) => s.id === targetStepId);
  if (target < 0) throw new Error(`Unknown step ${targetStepId}`);
  return target;
}

// ── Attendee summary + CTA ───────────────────────────────────────────────────

export interface AttendeeSummary {
  trackSlug: string;
  answers: Array<{ questionId: string; prompt: string; answer: string; confirmed: boolean }>;
  completed: boolean;
  cta: GuidedFinishAction;
  /** Plain-text rendering for the text fallback path / mobile / keyboard users. */
  textFallback: string;
}

export function buildAttendeeSummary(track: GuidedTrack, progress: GuidedProgress): AttendeeSummary {
  const answers = track.steps.flatMap((s) =>
    s.question && progress.answers[s.question.id]?.trim()
      ? [{
          questionId: s.question.id,
          prompt: s.question.prompt,
          answer: progress.answers[s.question.id]!,
          confirmed: progress.confirmedAssumptions.includes(s.question.id),
        }]
      : [],
  );
  const lines = [
    track.title,
    ...answers.map((a) => `${a.prompt} ${a.answer}${a.confirmed ? ' (confirmed)' : ''}`),
    `Next step: ${track.finishAction.label}`,
  ];
  return {
    trackSlug: track.slug,
    answers,
    completed: progress.status === 'completed',
    cta: track.finishAction,
    textFallback: lines.join('\n'),
  };
}

// ── Booking/application seam: persist only on submit ─────────────────────────

export interface FollowupRequest {
  sessionId: string;
  attendeeId: string;
  trackSlug: string;
  kind: FinishActionKind;
  route: string | null;
  submittedAt: string;
  detail: Record<string, string>;
}

/**
 * Returns the record to persist, or null when the attendee has not
 * submitted. Viewing the summary/CTA never creates a follow-up request.
 */
export function followupRequestOnSubmit(input: {
  track: GuidedTrack;
  progress: GuidedProgress;
  submitted: boolean;
  detail?: Record<string, string>;
  now?: Date;
}): FollowupRequest | null {
  if (!input.submitted) return null;
  if (input.track.finishAction.kind === 'none') return null;
  return {
    sessionId: input.progress.sessionId,
    attendeeId: input.progress.attendeeId,
    trackSlug: input.track.slug,
    kind: input.track.finishAction.kind,
    route: input.track.finishAction.route,
    submittedAt: (input.now ?? new Date()).toISOString(),
    detail: Object.fromEntries(
      Object.entries(input.detail ?? {}).slice(0, 20).map(([k, v]) => [k.slice(0, 80), String(v).slice(0, 500)]),
    ),
  };
}

// ── Session metrics (honest; null rates on zero denominators) ────────────────

export interface GuidedSessionFact {
  trackSlug: string;
  status: 'in_progress' | 'completed' | 'abandoned';
  /** Qualified booking/application actually submitted + qualified. */
  qualifiedBooking: boolean;
  deliveryCostMicros: number;
  supportMinutes: number;
}

export interface GuidedTrackMetrics {
  trackSlug: string;
  started: number;
  completed: number;
  abandoned: number;
  completionRate: number | null;
  abandonmentRate: number | null;
  qualifiedBookings: number;
  deliveryCostMicros: number;
  supportMinutes: number;
  costPerCompletedMicros: number | null;
  costPerQualifiedBookingMicros: number | null;
}

export function summarizeGuidedMetrics(facts: GuidedSessionFact[]): GuidedTrackMetrics[] {
  const byTrack = new Map<string, GuidedSessionFact[]>();
  for (const fact of facts) {
    const list = byTrack.get(fact.trackSlug) ?? [];
    list.push(fact);
    byTrack.set(fact.trackSlug, list);
  }
  return [...byTrack.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([trackSlug, list]) => {
    const completed = list.filter((f) => f.status === 'completed').length;
    const abandoned = list.filter((f) => f.status === 'abandoned').length;
    const qualifiedBookings = list.filter((f) => f.qualifiedBooking).length;
    const deliveryCostMicros = list.reduce((sum, f) => sum + Math.max(0, f.deliveryCostMicros || 0), 0);
    const supportMinutes = list.reduce((sum, f) => sum + Math.max(0, f.supportMinutes || 0), 0);
    return {
      trackSlug,
      started: list.length,
      completed,
      abandoned,
      completionRate: list.length ? completed / list.length : null,
      abandonmentRate: list.length ? abandoned / list.length : null,
      qualifiedBookings,
      deliveryCostMicros,
      supportMinutes,
      costPerCompletedMicros: completed ? Math.round(deliveryCostMicros / completed) : null,
      costPerQualifiedBookingMicros: qualifiedBookings ? Math.round(deliveryCostMicros / qualifiedBookings) : null,
    };
  });
}

// ── Media accessibility surface ──────────────────────────────────────────────
// Placeholder labeling, captions state, and a keyboard/mobile-safe text
// rendering of a step. The room UI renders these; tests pin the contract.

export interface StepAccessibility {
  stepId: string;
  mediaLabel: string | null;
  captionsLabel: string | null;
  /** Text path usable with keyboard only, on mobile, or with no avatar/audio. */
  textPath: string;
}

export function stepAccessibility(step: GuidedStep): StepAccessibility {
  const mediaLabel = step.media
    ? step.media.placeholder
      ? step.media.placeholderLabel ?? 'Placeholder — source footage not yet captured'
      : step.media.altText || null
    : null;
  const captionsLabel = step.media && step.media.kind !== 'image'
    ? step.media.captions ?? 'Captions not yet available for this media'
    : null;
  const parts = [step.title, step.narration];
  if (mediaLabel) parts.push(`[${mediaLabel}]`);
  if (captionsLabel) parts.push(`Captions: ${captionsLabel}`);
  if (step.question) parts.push(step.question.prompt);
  if (step.calculation) parts.push(step.calculation.estimateLabel);
  return { stepId: step.id, mediaLabel, captionsLabel, textPath: parts.filter(Boolean).join('\n') };
}
