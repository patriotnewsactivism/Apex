// ─── Newsroom dissemination hub (overhaul Phase 3) ───────────────────────────
//
// Pure, deterministic core for the relationship Newsroom: audience segments
// with consent/suppression always enforced, per-contact personalization that
// references the prior discussion, drip sequencing with stop-on-reply/opt-out,
// and RSS/Atom article intake. No I/O, no LLM tokens: the optional LLM rewrite
// seam is an injected function, and the deterministic copy is always the
// fallback and the audit record. Nothing here sends; staging into Pending
// Sends is the router's job, and release stays with the operator.

export type NewsroomChannel = 'email' | 'sms' | 'phone';

export interface SegmentCriteria {
  tags?: string[];
  /** Contact lifecycle stages (prospect | lead | qualified | client | churned). */
  lifecycleStages?: string[];
  /** Unified pipeline stages (Phase 2 vocabulary) from open deals. */
  pipelineStages?: string[];
  companyIds?: string[];
  industries?: string[];
  states?: string[];
  /** Territory geography values the contact's state/city must match. */
  territories?: string[];
  /** Prior-topic interest: tags or timeline topics the contact engaged with. */
  topicInterests?: string[];
  /** Only contacts with a prior discussion on record. */
  requirePriorDiscussion?: boolean;
}

export interface HubContact {
  id: string;
  firstName: string | null;
  lastName: string | null;
  organizationName: string | null;
  companyId: string | null;
  companyName: string | null;
  industry: string | null;
  title: string | null;
  email: string | null;
  phoneE164: string | null;
  city: string | null;
  state: string | null;
  tags: string[];
  lifecycleStage: string;
  status: string;
  doNotContact: boolean;
  /** channel -> consent status (granted | denied | revoked | unknown). */
  consent: Partial<Record<NewsroomChannel, string>>;
  /** Channels blocked by an active (unlifted, unexpired) suppression. 'all' blocks every channel. */
  suppressedChannels: string[];
  /** Unified stages of the contact's open deals. */
  pipelineStages: string[];
  lastDiscussion: { summary: string; topic: string | null; occurredAt: string | null } | null;
  lastReplyAt: string | null;
}

export type ExclusionReason =
  | 'inactive'
  | 'do_not_contact'
  | 'suppressed'
  | 'consent_denied'
  | 'no_destination'
  | 'segment_mismatch';

const norm = (value: string | null | undefined): string => (value ?? '').trim().toLowerCase();
const normSet = (values: string[] | undefined): Set<string> =>
  new Set((values ?? []).map(norm).filter(Boolean));

function destinationFor(contact: HubContact, channel: NewsroomChannel): string | null {
  const raw = channel === 'email' ? contact.email : contact.phoneE164;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Why a contact cannot receive on a channel, or null when they can.
 * Consent/suppression are hard gates: a segment can never include a
 * suppressed or opted-out contact on that channel.
 */
export function channelExclusion(
  contact: HubContact,
  channel: NewsroomChannel,
): ExclusionReason | null {
  if (contact.status !== 'active') return 'inactive';
  if (contact.doNotContact) return 'do_not_contact';
  if (contact.suppressedChannels.includes('all') || contact.suppressedChannels.includes(channel)) {
    return 'suppressed';
  }
  const consent = contact.consent[channel];
  if (consent === 'denied' || consent === 'revoked') return 'consent_denied';
  if (!destinationFor(contact, channel)) return 'no_destination';
  return null;
}

export function matchesSegment(contact: HubContact, criteria: SegmentCriteria): boolean {
  const tags = normSet(criteria.tags);
  if (tags.size > 0 && !contact.tags.some((tag) => tags.has(norm(tag)))) return false;
  const stages = normSet(criteria.lifecycleStages);
  if (stages.size > 0 && !stages.has(norm(contact.lifecycleStage))) return false;
  const pipeline = normSet(criteria.pipelineStages);
  if (pipeline.size > 0 && !contact.pipelineStages.some((stage) => pipeline.has(norm(stage)))) {
    return false;
  }
  if (criteria.companyIds?.length && !(contact.companyId && criteria.companyIds.includes(contact.companyId))) {
    return false;
  }
  const industries = normSet(criteria.industries);
  if (industries.size > 0 && !industries.has(norm(contact.industry))) return false;
  const states = normSet(criteria.states);
  if (states.size > 0 && !states.has(norm(contact.state))) return false;
  const territories = normSet(criteria.territories);
  if (
    territories.size > 0 &&
    !territories.has(norm(contact.state)) &&
    !territories.has(norm(contact.city))
  ) {
    return false;
  }
  const topics = normSet(criteria.topicInterests);
  if (topics.size > 0) {
    const engaged = new Set(contact.tags.map(norm));
    if (contact.lastDiscussion?.topic) engaged.add(norm(contact.lastDiscussion.topic));
    if (![...topics].some((topic) => engaged.has(topic))) return false;
  }
  if (criteria.requirePriorDiscussion && !contact.lastDiscussion) return false;
  return true;
}

export interface SegmentSelection {
  included: HubContact[];
  excluded: Array<{ contactId: string; reason: ExclusionReason }>;
  excludedCounts: Partial<Record<ExclusionReason, number>>;
}

/**
 * Select a segment for the given channels. A contact is included only when
 * they match the criteria AND are reachable on at least one requested channel
 * after consent/suppression gates. Exclusions are reported, never silent.
 */
export function selectSegment(
  contacts: HubContact[],
  criteria: SegmentCriteria,
  channels: NewsroomChannel[],
): SegmentSelection {
  const included: HubContact[] = [];
  const excluded: SegmentSelection['excluded'] = [];
  const excludedCounts: SegmentSelection['excludedCounts'] = {};
  const note = (contactId: string, reason: ExclusionReason) => {
    excluded.push({ contactId, reason });
    excludedCounts[reason] = (excludedCounts[reason] ?? 0) + 1;
  };
  for (const contact of contacts) {
    if (!matchesSegment(contact, criteria)) {
      note(contact.id, 'segment_mismatch');
      continue;
    }
    const reasons = channels.map((channel) => channelExclusion(contact, channel));
    if (reasons.every((reason) => reason !== null)) {
      // Report the hardest gate that applied.
      const order: ExclusionReason[] = [
        'do_not_contact',
        'suppressed',
        'consent_denied',
        'inactive',
        'no_destination',
      ];
      note(contact.id, order.find((reason) => reasons.includes(reason)) ?? 'no_destination');
      continue;
    }
    included.push(contact);
  }
  return { included, excluded, excludedCounts };
}

// ─── Personalization ─────────────────────────────────────────────────────────

export interface HubStory {
  id: string;
  headline: string;
  summary: string;
  body: string;
  category: string;
  sourceUrl: string | null;
  topicTags: string[];
}

export interface PersonalizedMessage {
  contactId: string;
  channel: NewsroomChannel;
  destination: string;
  subject: string | null;
  body: string;
  /** Exact prior-discussion reference woven in, or null when none on record. */
  priorDiscussionRef: string | null;
  generator: 'deterministic' | 'llm';
}

export function contactDisplayName(contact: HubContact): string {
  const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ').trim();
  return name || contact.organizationName || contact.companyName || 'there';
}

function firstNameOf(contact: HubContact): string {
  return contact.firstName?.trim() || contactDisplayName(contact).split(' ')[0] || 'there';
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** The rapport line: what you last discussed, in their record's own words. */
export function priorDiscussionLine(contact: HubContact): string | null {
  const last = contact.lastDiscussion;
  if (!last?.summary.trim()) return null;
  const topic = last.topic?.trim();
  return topic
    ? `Last time we talked about ${clip(topic, 120)} — ${clip(last.summary, 220)}`
    : `Following up on our last conversation — ${clip(last.summary, 260)}`;
}

/**
 * Deterministic per-contact copy for one channel. Templates may use
 * {firstName} {name} {company} {headline} {summary} {sourceUrl}
 * {priorDiscussion}; unknown tokens are left visible so a bad template is
 * obvious in the dry-run preview instead of silently blank.
 */
export function renderTemplate(
  template: string,
  contact: HubContact,
  story: HubStory,
): string {
  const values: Record<string, string> = {
    firstName: firstNameOf(contact),
    name: contactDisplayName(contact),
    company: contact.companyName ?? contact.organizationName ?? '',
    headline: story.headline,
    summary: story.summary,
    sourceUrl: story.sourceUrl ?? '',
    priorDiscussion: priorDiscussionLine(contact) ?? '',
  };
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in values ? values[key]! : match,
  );
}

export interface MessageTemplates {
  emailSubject?: string;
  emailBody?: string;
  smsText?: string;
  callScript?: string;
  callOpening?: string;
}

export function personalizeMessage(
  contact: HubContact,
  story: HubStory,
  channel: NewsroomChannel,
  templates: MessageTemplates = {},
): PersonalizedMessage | null {
  if (channelExclusion(contact, channel) !== null) return null;
  const destination = destinationFor(contact, channel)!;
  const prior = priorDiscussionLine(contact);
  const link = story.sourceUrl ? `\n\nRead it here: ${story.sourceUrl}` : '';

  if (channel === 'email') {
    const subject = templates.emailSubject
      ? renderTemplate(templates.emailSubject, contact, story)
      : story.headline;
    const body = templates.emailBody
      ? renderTemplate(templates.emailBody, contact, story)
      : [
          `Hi ${firstNameOf(contact)},`,
          prior,
          `${story.headline}`,
          story.summary || clip(story.body, 600),
          link.trim() || null,
          'Reply to this email and it comes straight to the newsroom.',
        ]
          .filter(Boolean)
          .join('\n\n');
    return { contactId: contact.id, channel, destination, subject, body, priorDiscussionRef: prior, generator: 'deterministic' };
  }
  if (channel === 'sms') {
    const body = templates.smsText
      ? renderTemplate(templates.smsText, contact, story)
      : clip(
          [
            `Hi ${firstNameOf(contact)}, We The People News: ${story.headline}.`,
            prior ? clip(prior, 140) : null,
            story.sourceUrl ?? null,
          ]
            .filter(Boolean)
            .join(' '),
          480,
        );
    return { contactId: contact.id, channel, destination, subject: null, body, priorDiscussionRef: prior, generator: 'deterministic' };
  }
  const opening = templates.callOpening
    ? renderTemplate(templates.callOpening, contact, story)
    : `Hi ${firstNameOf(contact)}, this is the We The People News newsroom following up.`;
  const script = templates.callScript
    ? renderTemplate(templates.callScript, contact, story)
    : [
        opening,
        prior,
        `We just published: ${story.headline}. ${story.summary}`,
        'Offer to text or email the link, answer questions from the story only, and log any reply or opt-out immediately.',
      ]
        .filter(Boolean)
        .join('\n');
  return {
    contactId: contact.id,
    channel,
    destination,
    subject: opening,
    body: script,
    priorDiscussionRef: prior,
    generator: 'deterministic',
  };
}

/**
 * Optional LLM rewrite seam. The caller injects a rewrite that runs through
 * the existing free-first routing with its paid cap; any failure or empty
 * result falls back to the deterministic message. The stored audit record is
 * whichever body actually staged, tagged with its generator.
 */
export async function personalizeWithOptionalLlm(
  contact: HubContact,
  story: HubStory,
  channel: NewsroomChannel,
  templates: MessageTemplates,
  rewrite?: (draft: PersonalizedMessage) => Promise<string | null>,
): Promise<PersonalizedMessage | null> {
  const draft = personalizeMessage(contact, story, channel, templates);
  if (!draft || !rewrite) return draft;
  try {
    const rewritten = (await rewrite(draft))?.trim();
    if (!rewritten) return draft;
    return { ...draft, body: rewritten, generator: 'llm' };
  } catch {
    return draft;
  }
}

// ─── Drip sequences ──────────────────────────────────────────────────────────

export interface DripStep {
  channel: NewsroomChannel;
  /** Days after enrollment (step 1 is normally 0). */
  delayDays: number;
}

export const DEFAULT_DRIP_STEPS: DripStep[] = [
  { channel: 'sms', delayDays: 0 },
  { channel: 'email', delayDays: 2 },
  { channel: 'phone', delayDays: 5 },
];

export function normalizeDripSteps(steps: DripStep[] | undefined): DripStep[] {
  const source = steps?.length ? steps : DEFAULT_DRIP_STEPS;
  const cleaned = source
    .filter((step) => ['email', 'sms', 'phone'].includes(step.channel))
    .map((step) => ({
      channel: step.channel,
      delayDays: Math.max(0, Math.min(90, Math.floor(step.delayDays) || 0)),
    }))
    .sort((a, b) => a.delayDays - b.delayDays)
    .slice(0, 12);
  return cleaned.length > 0 ? cleaned : [...DEFAULT_DRIP_STEPS];
}

export type EnrollmentStatus =
  | 'active'
  | 'waiting'
  | 'completed'
  | 'stopped_reply'
  | 'stopped_opt_out'
  | 'stopped_operator'
  | 'stopped_suppressed';

export interface EnrollmentState {
  status: EnrollmentStatus;
  /** Index of the next step to stage. */
  stepIndex: number;
  nextAt: string | null;
  stopReason: string | null;
}

export function scheduleEnrollment(steps: DripStep[], startAt: Date): EnrollmentState {
  const normalized = normalizeDripSteps(steps);
  const first = normalized[0]!;
  const nextAt = new Date(startAt.getTime() + first.delayDays * 86_400_000);
  return {
    status: first.delayDays === 0 ? 'active' : 'waiting',
    stepIndex: 0,
    nextAt: nextAt.toISOString(),
    stopReason: null,
  };
}

export type DripEvent =
  | { kind: 'step_staged'; at: Date }
  | { kind: 'reply'; at: Date }
  | { kind: 'opt_out'; at: Date }
  | { kind: 'suppressed'; at: Date }
  | { kind: 'operator_stop'; at: Date; reason?: string };

const TERMINAL: EnrollmentStatus[] = [
  'completed',
  'stopped_reply',
  'stopped_opt_out',
  'stopped_operator',
  'stopped_suppressed',
];

/**
 * Drip state machine. Reply/opt-out/suppression stop the sequence from any
 * non-terminal state; staging the last step completes it. Terminal states
 * never move again.
 */
export function advanceDrip(
  state: EnrollmentState,
  steps: DripStep[],
  enrolledAt: Date,
  event: DripEvent,
): EnrollmentState {
  if (TERMINAL.includes(state.status)) return state;
  switch (event.kind) {
    case 'reply':
      return { ...state, status: 'stopped_reply', nextAt: null, stopReason: 'Contact replied' };
    case 'opt_out':
      return { ...state, status: 'stopped_opt_out', nextAt: null, stopReason: 'Contact opted out' };
    case 'suppressed':
      return { ...state, status: 'stopped_suppressed', nextAt: null, stopReason: 'Contact suppressed or do-not-contact' };
    case 'operator_stop':
      return { ...state, status: 'stopped_operator', nextAt: null, stopReason: event.reason ?? 'Stopped by operator' };
    case 'step_staged': {
      const normalized = normalizeDripSteps(steps);
      const nextIndex = state.stepIndex + 1;
      if (nextIndex >= normalized.length) {
        return { status: 'completed', stepIndex: nextIndex, nextAt: null, stopReason: null };
      }
      const nextAt = new Date(
        enrolledAt.getTime() + normalized[nextIndex]!.delayDays * 86_400_000,
      );
      return {
        status: nextAt.getTime() <= event.at.getTime() ? 'active' : 'waiting',
        stepIndex: nextIndex,
        nextAt: nextAt.toISOString(),
        stopReason: null,
      };
    }
  }
}

export function dripStepDue(state: EnrollmentState, now: Date): boolean {
  if (TERMINAL.includes(state.status) || !state.nextAt) return false;
  return new Date(state.nextAt).getTime() <= now.getTime();
}

/** A reply after enrollment stops the drip before the next step stages. */
export function replyStopsDrip(enrolledAt: Date, lastReplyAt: string | null): boolean {
  if (!lastReplyAt) return false;
  return new Date(lastReplyAt).getTime() > enrolledAt.getTime();
}

// ─── Article feed intake (RSS / Atom) ────────────────────────────────────────

export interface FeedArticle {
  externalId: string;
  headline: string;
  summary: string;
  body: string;
  sourceUrl: string | null;
  publishedAt: string | null;
  topicTags: string[];
}

function decodeEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function tagText(block: string, tags: string[]): string {
  for (const tag of tags) {
    const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
    if (match?.[1]) return decodeEntities(match[1]).trim();
  }
  return '';
}

function atomLink(block: string): string {
  const alternate = block.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i);
  if (alternate?.[1]) return decodeEntities(alternate[1]);
  const any = block.match(/<link[^>]*href=["']([^"']+)["']/i);
  return any?.[1] ? decodeEntities(any[1]) : '';
}

/**
 * Parse an RSS 2.0 or Atom feed the operator configured. Deliberately small
 * and dependency-free; malformed items without a headline are skipped, and
 * the external id (guid/id/link) is the dedupe key on import.
 */
export function parseFeed(xml: string, limit = 50): FeedArticle[] {
  const blocks = [
    ...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi),
    ...xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi),
  ].map((match) => match[1] ?? '');
  const articles: FeedArticle[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const headline = stripTags(tagText(block, ['title']));
    if (!headline) continue;
    const link = stripTags(tagText(block, ['link'])) || atomLink(block);
    const guid = stripTags(tagText(block, ['guid', 'id']));
    const externalId = guid || link || headline;
    if (seen.has(externalId)) continue;
    seen.add(externalId);
    const summaryRaw = tagText(block, ['description', 'summary']);
    const bodyRaw = tagText(block, ['content:encoded', 'content']);
    const dateRaw = tagText(block, ['pubDate', 'published', 'updated', 'dc:date']);
    const parsedDate = dateRaw ? new Date(dateRaw) : null;
    const categories = [...block.matchAll(/<category(?:\s[^>]*)?>([\s\S]*?)<\/category>/gi)]
      .map((match) => stripTags(match[1] ?? ''))
      .filter(Boolean)
      .slice(0, 10);
    articles.push({
      externalId,
      headline: clip(headline, 300),
      summary: clip(stripTags(summaryRaw), 2000),
      body: stripTags(bodyRaw || summaryRaw).slice(0, 20000),
      sourceUrl: link || null,
      publishedAt:
        parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : null,
      topicTags: categories,
    });
    if (articles.length >= limit) break;
  }
  return articles;
}
