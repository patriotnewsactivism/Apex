// Webinar platform pure logic (overhaul Phase 4).
//
// Catalog entries are data, not code: topics, host avatar, slides,
// knowledge docs, qualifying questions, and offer/CTA all live on the
// catalog row so a second webinar needs no code change. Everything here
// is deterministic and unit-tested; routes own persistence.

export type WebinarMode = 'autonomous' | 'cohost';
export type PresenterState = 'host_led' | 'avatar_led' | 'autonomous' | 'ended';
export type PresenterAction =
  | 'handoff_to_avatar'
  | 'take_back'
  | 'start_autonomous'
  | 'stop_autonomous'
  | 'end';

export interface WebinarSlide {
  id: string;
  title: string;
  kicker: string;
  durationSeconds: number;
  bullets: string[];
  narration: string;
  demoCue?: string;
  tags?: string[];
  engagementPrompt?: string;
  /** Content block type for the portal builder (default 'slide'). */
  blockType?: 'slide' | 'text' | 'media' | 'cta' | 'pricing';
  mediaUrl?: string;
  mediaKind?: 'image' | 'video';
  ctaLabel?: string;
  ctaUrl?: string;
}

export interface WebinarKnowledgeDoc {
  id: string;
  title: string;
  body: string;
}

export interface QualifyingQuestion {
  id: string;
  prompt: string;
  kind: 'text' | 'choice';
  choices?: string[];
  /** Answer values (lowercase) that signal buying intent. */
  intentValues?: string[];
  tag?: string;
}

export interface WebinarCatalogInput {
  slug?: string;
  title: string;
  topic?: string;
  description?: string;
  hostName?: string;
  hostAvatar?: string;
  avatarProvider?: string;
  mode?: WebinarMode;
  ctaLabel?: string;
  ctaUrl?: string;
  slides?: WebinarSlide[];
  knowledgeDocs?: WebinarKnowledgeDoc[];
  qualifyingQuestions?: QualifyingQuestion[];
  status?: 'draft' | 'active' | 'archived';
}

export interface WebinarCatalogEntry extends Required<Omit<WebinarCatalogInput, 'slides' | 'knowledgeDocs' | 'qualifyingQuestions'>> {
  slides: WebinarSlide[];
  knowledgeDocs: WebinarKnowledgeDoc[];
  qualifyingQuestions: QualifyingQuestion[];
}

export function webinarSlugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64) || 'webinar';
}

function cleanSlide(slide: WebinarSlide, index: number): WebinarSlide {
  return {
    id: webinarSlugify(slide.id || slide.title || `slide-${index + 1}`),
    title: String(slide.title ?? '').trim().slice(0, 180) || `Slide ${index + 1}`,
    kicker: String(slide.kicker ?? '').trim().slice(0, 80),
    durationSeconds: Math.min(3600, Math.max(10, Math.round(Number(slide.durationSeconds) || 90))),
    bullets: (slide.bullets ?? []).map((b) => String(b).trim().slice(0, 300)).filter(Boolean).slice(0, 8),
    narration: String(slide.narration ?? '').trim().slice(0, 4000),
    demoCue: slide.demoCue ? String(slide.demoCue).trim().slice(0, 300) : undefined,
    tags: (slide.tags ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 8),
    engagementPrompt: slide.engagementPrompt ? String(slide.engagementPrompt).trim().slice(0, 300) : undefined,
    ...(slide.blockType && ['slide', 'text', 'media', 'cta', 'pricing'].includes(slide.blockType) ? { blockType: slide.blockType } : {}),
    ...(slide.mediaUrl ? { mediaUrl: String(slide.mediaUrl).trim().slice(0, 500) } : {}),
    ...(slide.mediaKind === 'image' || slide.mediaKind === 'video' ? { mediaKind: slide.mediaKind } : {}),
    ...(slide.ctaLabel ? { ctaLabel: String(slide.ctaLabel).trim().slice(0, 80) } : {}),
    ...(slide.ctaUrl ? { ctaUrl: String(slide.ctaUrl).trim().slice(0, 500) } : {}),
  };
}

export function normalizeWebinarCatalog(input: WebinarCatalogInput): WebinarCatalogEntry {
  const title = String(input.title ?? '').trim().slice(0, 180);
  if (title.length < 3) throw new Error('Webinar title is required');
  const slides = (input.slides ?? []).slice(0, 40).map(cleanSlide);
  const seen = new Set<string>();
  for (const slide of slides) {
    if (seen.has(slide.id)) slide.id = `${slide.id}-${seen.size + 1}`;
    seen.add(slide.id);
  }
  return {
    slug: webinarSlugify(input.slug || title),
    title,
    topic: String(input.topic ?? '').trim().slice(0, 180),
    description: String(input.description ?? '').trim().slice(0, 1000),
    hostName: String(input.hostName ?? 'Don').trim().slice(0, 80) || 'Don',
    hostAvatar: String(input.hostAvatar ?? '').trim().slice(0, 120),
    avatarProvider: String(input.avatarProvider ?? 'anam').trim().slice(0, 40) || 'anam',
    mode: input.mode === 'cohost' ? 'cohost' : 'autonomous',
    ctaLabel: String(input.ctaLabel ?? 'Learn more').trim().slice(0, 80) || 'Learn more',
    ctaUrl: String(input.ctaUrl ?? '').trim().slice(0, 500),
    slides,
    knowledgeDocs: (input.knowledgeDocs ?? []).slice(0, 50).map((doc, i) => ({
      id: webinarSlugify(doc.id || doc.title || `doc-${i + 1}`),
      title: String(doc.title ?? '').trim().slice(0, 180) || `Doc ${i + 1}`,
      body: String(doc.body ?? '').trim().slice(0, 20000),
    })).filter((doc) => doc.body.length > 0),
    qualifyingQuestions: (input.qualifyingQuestions ?? []).slice(0, 12).map((q, i) => ({
      id: webinarSlugify(q.id || `q-${i + 1}`),
      prompt: String(q.prompt ?? '').trim().slice(0, 300),
      kind: q.kind === 'choice' ? 'choice' as const : 'text' as const,
      choices: (q.choices ?? []).map((c) => String(c).trim().slice(0, 120)).filter(Boolean).slice(0, 8),
      intentValues: (q.intentValues ?? []).map((v) => String(v).trim().toLowerCase()).filter(Boolean),
      tag: q.tag ? String(q.tag).trim().toLowerCase().slice(0, 60) : undefined,
    })).filter((q) => q.prompt.length > 0),
    status: input.status === 'archived' ? 'archived' : input.status === 'draft' ? 'draft' : 'active',
  };
}

// ── Honest attendance display ────────────────────────────────────────────────
// Never inflate. Below the threshold the numeric count is hidden entirely
// ("Live now"); at or above it the real count shows. No fake scarcity.
export const ATTENDANCE_DISPLAY_THRESHOLD = 10;

export function attendanceDisplay(count: number, threshold = ATTENDANCE_DISPLAY_THRESHOLD): {
  label: string;
  showCount: boolean;
  count: number | null;
} {
  const safe = Math.max(0, Math.floor(Number(count) || 0));
  if (safe < threshold) return { label: 'Live now', showCount: false, count: null };
  return { label: `${safe} live`, showCount: true, count: safe };
}

// ── Co-host presenter state machine ──────────────────────────────────────────
// host_led (Matthew leads) <-> avatar_led (AI avatar presents) in co-host
// mode; autonomous runs itself; ended is terminal.
const PRESENTER_TRANSITIONS: Record<PresenterState, Partial<Record<PresenterAction, PresenterState>>> = {
  host_led: { handoff_to_avatar: 'avatar_led', start_autonomous: 'autonomous', end: 'ended' },
  avatar_led: { take_back: 'host_led', start_autonomous: 'autonomous', end: 'ended' },
  autonomous: { take_back: 'host_led', stop_autonomous: 'host_led', handoff_to_avatar: 'avatar_led', end: 'ended' },
  ended: {},
};

export function transitionPresenter(state: PresenterState, action: PresenterAction): PresenterState {
  const next = PRESENTER_TRANSITIONS[state]?.[action];
  if (!next) throw new Error(`Cannot ${action} from ${state}`);
  return next;
}

export function presenterAutoAdvances(state: PresenterState): boolean {
  return state === 'avatar_led' || state === 'autonomous';
}

// ── Slide advance ────────────────────────────────────────────────────────────
export function nextSlideIndex(current: number, total: number, action: 'next' | 'previous' | number): number {
  if (total <= 0) return 0;
  if (typeof action === 'number') return Math.max(0, Math.min(total - 1, Math.floor(action)));
  if (action === 'next') return Math.min(total - 1, current + 1);
  return Math.max(0, current - 1);
}

/** Recommend the next slide to present from qualifying answers (tag match). */
export function recommendSlide(
  slides: WebinarSlide[],
  answers: Record<string, string>,
  questions: QualifyingQuestion[],
  currentIndex: number,
): { index: number; reason: string } | null {
  const wantedTags = new Set<string>();
  for (const q of questions) {
    const answer = answers[q.id]?.trim().toLowerCase();
    if (answer && q.tag) wantedTags.add(q.tag);
  }
  if (wantedTags.size === 0) return null;
  for (let i = currentIndex + 1; i < slides.length; i += 1) {
    const match = (slides[i]!.tags ?? []).find((tag) => wantedTags.has(tag));
    if (match) return { index: i, reason: `Matches attendee interest: ${match}` };
  }
  return null;
}

// ── Knowledge grounding ──────────────────────────────────────────────────────
const STOPWORDS = new Set(['the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'is', 'it', 'for', 'on', 'with', 'how', 'what', 'can', 'do', 'does', 'i', 'you', 'my', 'me', 'we', 'this', 'that']);

function terms(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOPWORDS.has(w));
}

export interface KnowledgeHit { doc: WebinarKnowledgeDoc; score: number }

export function retrieveKnowledge(docs: WebinarKnowledgeDoc[], question: string, limit = 3): KnowledgeHit[] {
  const qTerms = [...new Set(terms(question))];
  if (qTerms.length === 0) return [];
  return docs
    .map((doc) => {
      const titleTerms = new Set(terms(doc.title));
      const bodyTerms = terms(doc.body);
      const bodySet = new Set(bodyTerms);
      let score = 0;
      for (const term of qTerms) {
        if (titleTerms.has(term)) score += 3;
        if (bodySet.has(term)) score += 1;
      }
      return { doc, score };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export const KNOWLEDGE_DEFER_ANSWER =
  "I don't have that verified in this webinar's knowledge pack, so I won't guess. Matthew can confirm it, and your question is saved for follow-up.";

/** Grounded fallback answer from retrieved docs when no LLM answer exists. */
export function groundedFallbackAnswer(hits: KnowledgeHit[]): string {
  if (hits.length === 0) return KNOWLEDGE_DEFER_ANSWER;
  const top = hits[0]!.doc;
  const excerpt = top.body.replace(/\s+/g, ' ').trim().slice(0, 420);
  return `From the ${top.title} brief: ${excerpt}${top.body.length > 420 ? '…' : ''}`;
}

// ── Qualifying flow ──────────────────────────────────────────────────────────
export function nextQualifyingQuestion(
  questions: QualifyingQuestion[],
  answers: Record<string, string>,
): QualifyingQuestion | null {
  return questions.find((q) => !answers[q.id]?.trim()) ?? null;
}

export function scoreQualifyingAnswers(
  questions: QualifyingQuestion[],
  answers: Record<string, string>,
): { answered: number; intentSignals: number; complete: boolean } {
  let answered = 0;
  let intentSignals = 0;
  for (const q of questions) {
    const answer = answers[q.id]?.trim().toLowerCase();
    if (!answer) continue;
    answered += 1;
    if ((q.intentValues ?? []).some((v) => answer.includes(v))) intentSignals += 1;
  }
  return { answered, intentSignals, complete: answered >= questions.length };
}

export function engagementPromptFor(slide: WebinarSlide | undefined, presenter: PresenterState): string | null {
  if (!slide || presenter === 'ended') return null;
  if (slide.engagementPrompt) return slide.engagementPrompt;
  if (slide.id === 'qa') return 'Ask a question in the box — text or voice.';
  return null;
}
