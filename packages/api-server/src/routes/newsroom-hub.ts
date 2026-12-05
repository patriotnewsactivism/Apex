import crypto from 'crypto';
import type { Router } from 'express';
import { and, desc, eq, inArray, isNull, lte, or, gt } from 'drizzle-orm';
import { z } from 'zod';
import {
  companies,
  consentRecords,
  contactTimeline,
  contacts,
  db,
  newsroomDripEnrollments,
  newsroomMessages,
  newsroomSegments,
  newsroomSequences,
  newsroomStories,
  pipelineStages,
  salesOpportunities,
  suppressions,
} from '@workspace/db';
import {
  advanceDrip,
  channelExclusion,
  createQueuedEmailSend,
  dripStepDue,
  normalizeDripSteps,
  openOutboundSendJob,
  parseFeed,
  personalizeMessage,
  replyStopsDrip,
  scheduleEnrollment,
  selectSegment,
  unifiedStageForDeal,
  type DripStep,
  type HubContact,
  type HubStory,
  type MessageTemplates,
  type NewsroomChannel,
  type SegmentCriteria,
} from '@workspace/core';

// ─── Newsroom hub routes (overhaul Phase 3) ──────────────────────────────────
//
// Relationship dissemination: segments with consent/suppression gates,
// per-contact personalized copy referencing the prior discussion, drip
// enrollment, and article feed intake. Like the broadcast router, nothing
// here sends: due steps stage send-safeguard jobs into Pending Sends and the
// operator confirms there. Dry-run preview writes nothing.

const criteriaSchema = z.object({
  tags: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  lifecycleStages: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  pipelineStages: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  companyIds: z.array(z.string().trim().min(1).max(80)).max(200).optional(),
  industries: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  states: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
  territories: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
  topicInterests: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  requirePriorDiscussion: z.boolean().optional(),
});

const stepsSchema = z
  .array(
    z.object({
      channel: z.enum(['email', 'sms', 'phone']),
      delayDays: z.number().int().min(0).max(90),
    }),
  )
  .min(1)
  .max(12);

const templatesSchema = z.object({
  emailSubject: z.string().max(300).optional(),
  emailBody: z.string().max(20000).optional(),
  smsText: z.string().max(1600).optional(),
  callScript: z.string().max(8000).optional(),
  callOpening: z.string().max(1000).optional(),
});

const planSchema = z.object({
  segmentId: z.string().trim().min(1).max(80).optional(),
  criteria: criteriaSchema.optional(),
  sequenceId: z.string().trim().min(1).max(80).optional(),
  steps: stepsSchema.optional(),
  templates: templatesSchema.optional(),
  startAt: z.string().datetime().optional(),
});

async function loadHubContacts(): Promise<HubContact[]> {
  const now = new Date();
  const [contactRows, companyRows, consentRows, suppressionRows, dealRows, stageRows, timelineRows] =
    await Promise.all([
      db.select().from(contacts).limit(5000),
      db.select({ id: companies.id, name: companies.name, industry: companies.industry }).from(companies).limit(5000),
      db.select().from(consentRecords).limit(10000),
      db
        .select()
        .from(suppressions)
        .where(
          and(
            isNull(suppressions.liftedAt),
            or(isNull(suppressions.expiresAt), gt(suppressions.expiresAt, now)),
          ),
        )
        .limit(10000),
      db.select().from(salesOpportunities).limit(5000),
      db.select().from(pipelineStages).limit(500),
      db
        .select()
        .from(contactTimeline)
        .orderBy(desc(contactTimeline.occurredAt))
        .limit(5000),
    ]);

  const companyById = new Map(companyRows.map((row) => [row.id, row]));
  const stageById = new Map(stageRows.map((row) => [row.id, row]));
  const consentByContact = new Map<string, HubContact['consent']>();
  for (const row of consentRows) {
    const entry = consentByContact.get(row.contactId) ?? {};
    if (row.channel === 'email' || row.channel === 'sms' || row.channel === 'phone') {
      entry[row.channel] = row.status;
    }
    consentByContact.set(row.contactId, entry);
  }
  const suppressedByContact = new Map<string, string[]>();
  const suppressedEmails = new Map<string, string[]>();
  const suppressedPhones = new Map<string, string[]>();
  for (const row of suppressionRows) {
    if (row.contactId) {
      suppressedByContact.set(row.contactId, [...(suppressedByContact.get(row.contactId) ?? []), row.channel]);
    }
    if (row.email) {
      const key = row.email.trim().toLowerCase();
      suppressedEmails.set(key, [...(suppressedEmails.get(key) ?? []), row.channel]);
    }
    if (row.phoneE164) {
      suppressedPhones.set(row.phoneE164, [...(suppressedPhones.get(row.phoneE164) ?? []), row.channel]);
    }
  }
  const stagesByContact = new Map<string, string[]>();
  for (const deal of dealRows) {
    if (!deal.contactId || deal.status === 'won' || deal.status === 'lost') continue;
    const stage = deal.stageId ? stageById.get(deal.stageId) : undefined;
    const unified = unifiedStageForDeal({
      status: deal.status,
      stagePosition: stage?.position ?? null,
      stageName: stage?.name ?? null,
    });
    stagesByContact.set(deal.contactId, [...(stagesByContact.get(deal.contactId) ?? []), unified]);
  }
  const discussionByContact = new Map<string, HubContact['lastDiscussion']>();
  for (const row of timelineRows) {
    if (!row.contactId || discussionByContact.has(row.contactId)) continue;
    const summary = (row.bodyText ?? row.subject ?? '').replace(/\s+/g, ' ').trim();
    if (!summary) continue;
    const topic =
      typeof row.metadata?.topic === 'string' ? row.metadata.topic : (row.subject ?? null);
    discussionByContact.set(row.contactId, {
      summary: summary.slice(0, 500),
      topic,
      occurredAt: row.occurredAt ? new Date(row.occurredAt).toISOString() : null,
    });
  }

  return contactRows.map((row) => {
    const company = row.companyId ? companyById.get(row.companyId) : undefined;
    const suppressed = new Set<string>(suppressedByContact.get(row.id) ?? []);
    if (row.email) {
      for (const channel of suppressedEmails.get(row.email.trim().toLowerCase()) ?? []) {
        suppressed.add(channel);
      }
    }
    if (row.phoneE164) {
      for (const channel of suppressedPhones.get(row.phoneE164) ?? []) suppressed.add(channel);
    }
    return {
      id: row.id,
      firstName: row.firstName,
      lastName: row.lastName,
      organizationName: row.organizationName,
      companyId: row.companyId,
      companyName: company?.name ?? null,
      industry: company?.industry ?? null,
      title: row.title,
      email: row.email,
      phoneE164: row.phoneE164,
      city: row.city,
      state: row.state,
      tags: row.tags ?? [],
      lifecycleStage: row.lifecycleStage,
      status: row.status,
      doNotContact: row.doNotContact,
      consent: consentByContact.get(row.id) ?? {},
      suppressedChannels: [...suppressed],
      pipelineStages: stagesByContact.get(row.id) ?? [],
      lastDiscussion: discussionByContact.get(row.id) ?? null,
      lastReplyAt: row.lastReplyAt ? new Date(row.lastReplyAt).toISOString() : null,
    };
  });
}

function toHubStory(row: typeof newsroomStories.$inferSelect): HubStory {
  return {
    id: row.id,
    headline: row.headline,
    summary: row.summary,
    body: row.body,
    category: row.category,
    sourceUrl: row.sourceUrl,
    topicTags: row.topicTags ?? [],
  };
}

interface ResolvedPlan {
  criteria: SegmentCriteria;
  steps: DripStep[];
  templates: MessageTemplates;
  segmentId: string | null;
  sequenceId: string | null;
  startAt: Date;
}

async function resolvePlan(input: z.infer<typeof planSchema>): Promise<ResolvedPlan | { error: string }> {
  let criteria: SegmentCriteria = input.criteria ?? {};
  let segmentId: string | null = null;
  if (input.segmentId) {
    const [segment] = await db
      .select()
      .from(newsroomSegments)
      .where(eq(newsroomSegments.id, input.segmentId))
      .limit(1);
    if (!segment || segment.status !== 'active') return { error: 'Segment not found or archived.' };
    criteria = { ...(segment.criteria as SegmentCriteria), ...(input.criteria ?? {}) };
    segmentId = segment.id;
  }
  let steps: DripStep[] | undefined = input.steps;
  let templates: MessageTemplates = input.templates ?? {};
  let sequenceId: string | null = null;
  if (input.sequenceId) {
    const [sequence] = await db
      .select()
      .from(newsroomSequences)
      .where(eq(newsroomSequences.id, input.sequenceId))
      .limit(1);
    if (!sequence || sequence.status !== 'active') return { error: 'Sequence not found or archived.' };
    steps = input.steps ?? (sequence.steps as DripStep[]);
    templates = { ...(sequence.templates as MessageTemplates), ...(input.templates ?? {}) };
    sequenceId = sequence.id;
  }
  return {
    criteria,
    steps: normalizeDripSteps(steps),
    templates,
    segmentId,
    sequenceId,
    startAt: input.startAt ? new Date(input.startAt) : new Date(),
  };
}

interface PlannedMessage {
  contact: HubContact;
  stepIndex: number;
  channel: NewsroomChannel;
  scheduledAt: string;
  subject: string | null;
  body: string;
  destination: string;
  priorDiscussionRef: string | null;
  generator: string;
}

function buildPlan(story: HubStory, contacts: HubContact[], plan: ResolvedPlan) {
  const channels = [...new Set(plan.steps.map((step) => step.channel))];
  const selection = selectSegment(contacts, plan.criteria, channels);
  const messages: PlannedMessage[] = [];
  const blockedSteps: Array<{ contactId: string; stepIndex: number; channel: string; reason: string }> = [];
  for (const contact of selection.included) {
    plan.steps.forEach((step, stepIndex) => {
      const message = personalizeMessage(contact, story, step.channel, plan.templates);
      if (!message) {
        blockedSteps.push({
          contactId: contact.id,
          stepIndex,
          channel: step.channel,
          reason: channelExclusion(contact, step.channel) ?? 'unreachable',
        });
        return;
      }
      messages.push({
        contact,
        stepIndex,
        channel: step.channel,
        scheduledAt: new Date(plan.startAt.getTime() + step.delayDays * 86_400_000).toISOString(),
        subject: message.subject,
        body: message.body,
        destination: message.destination,
        priorDiscussionRef: message.priorDiscussionRef,
        generator: message.generator,
      });
    });
  }
  return { selection, messages, blockedSteps };
}

/** Stage one channel's due messages as a Pending Sends job. Never sends. */
async function stageMessages(
  story: HubStory,
  rows: Array<{ messageId: string; planned: PlannedMessage }>,
): Promise<string> {
  const channel = rows[0]!.planned.channel;
  const emailSendIds = new Map<string, string>();
  const recipients = rows.map(({ messageId, planned }) => {
    if (channel === 'email') {
      const sendId = crypto.randomUUID();
      emailSendIds.set(messageId, sendId);
      const html = planned.body
        .split(/\n{2,}/)
        .map((paragraph) => `<p>${paragraph.replace(/\n/g, '<br/>')}</p>`)
        .join('');
      return {
        channel,
        destination: planned.destination,
        messageText: `${planned.subject ?? story.headline}\n${html}`,
        payload: {
          kind: 'email',
          sendId,
          subject: planned.subject ?? story.headline,
          html,
          purpose: 'newsroom_drip',
        } as Record<string, unknown>,
      };
    }
    if (channel === 'sms') {
      return {
        channel,
        destination: planned.destination,
        messageText: planned.body,
        payload: {
          kind: 'telnyx_sms',
          from: process.env.APEX_FRONT_DESK_NUMBER,
          text: planned.body,
        } as Record<string, unknown>,
      };
    }
    return {
      channel,
      destination: planned.destination,
      messageText: `${planned.subject ?? ''}\n${planned.body}`,
      payload: {
        kind: 'cartesia_call',
        customerName: [planned.contact.firstName, planned.contact.lastName].filter(Boolean).join(' ') || null,
        assistantPrompt: planned.body,
        firstMessage: planned.subject ?? story.headline,
        createdByAgentId: 'newsroom',
      } as Record<string, unknown>,
    };
  });
  const opened = await openOutboundSendJob({
    caller: 'operator-dashboard',
    fullAuto: true,
    createdBy: 'newsroom',
    campaignKey: `newsroom:${story.id}`,
    storyKey: story.id,
    recipients,
  });
  if (channel === 'email') {
    for (const { messageId, planned } of rows) {
      await createQueuedEmailSend({
        id: emailSendIds.get(messageId)!,
        toEmail: planned.destination,
        toName:
          [planned.contact.firstName, planned.contact.lastName].filter(Boolean).join(' ') ||
          planned.contact.organizationName,
        subject: planned.subject ?? story.headline,
        body: planned.body,
        createdByAgentId: 'newsroom',
      });
    }
  }
  return opened.jobId;
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host === '::1') return true;
  const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || a === 169;
}

export function registerNewsroomHub(router: Router): void {
  // GET /api/newsroom/hub — segments, sequences, enrollments, separated logs
  router.get('/hub', async (_req, res) => {
    try {
      const [segments, sequences, enrollments, outbound, inbound] = await Promise.all([
        db.select().from(newsroomSegments).orderBy(desc(newsroomSegments.createdAt)).limit(200),
        db.select().from(newsroomSequences).orderBy(desc(newsroomSequences.createdAt)).limit(200),
        db
          .select()
          .from(newsroomDripEnrollments)
          .orderBy(desc(newsroomDripEnrollments.createdAt))
          .limit(300),
        db.select().from(newsroomMessages).orderBy(desc(newsroomMessages.createdAt)).limit(300),
        db
          .select()
          .from(contactTimeline)
          .where(eq(contactTimeline.direction, 'inbound'))
          .orderBy(desc(contactTimeline.occurredAt))
          .limit(100),
      ]);
      res.json({
        segments,
        sequences,
        enrollments,
        logs: {
          outbound,
          received: inbound.map((row) => ({
            id: row.id,
            contactId: row.contactId,
            channel: row.channel,
            subject: row.subject,
            bodyText: row.bodyText,
            occurredAt: row.occurredAt,
          })),
        },
        pendingApprovals: outbound.filter((row) => row.status === 'awaiting_clearance').length,
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/segments', async (req, res) => {
    const parsed = z
      .object({ name: z.string().trim().min(1).max(160), criteria: criteriaSchema.default({}) })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid segment.' });
      return;
    }
    const now = new Date();
    const [segment] = await db
      .insert(newsroomSegments)
      .values({
        id: crypto.randomUUID(),
        name: parsed.data.name,
        criteria: parsed.data.criteria as Record<string, unknown>,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    res.status(201).json({ segment, confirmation: `Segment "${parsed.data.name}" saved.` });
  });

  router.patch('/segments/:id', async (req, res) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(160).optional(),
        criteria: criteriaSchema.optional(),
        status: z.enum(['active', 'archived']).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid segment.' });
      return;
    }
    const [segment] = await db
      .update(newsroomSegments)
      .set({
        ...(parsed.data.name ? { name: parsed.data.name } : {}),
        ...(parsed.data.criteria ? { criteria: parsed.data.criteria as Record<string, unknown> } : {}),
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
        updatedAt: new Date(),
      })
      .where(eq(newsroomSegments.id, req.params.id))
      .returning();
    if (!segment) {
      res.status(404).json({ error: 'Segment not found.' });
      return;
    }
    res.json({ segment, confirmation: 'Segment updated.' });
  });

  router.post('/sequences', async (req, res) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(160),
        steps: stepsSchema.optional(),
        templates: templatesSchema.optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid sequence.' });
      return;
    }
    const now = new Date();
    const [sequence] = await db
      .insert(newsroomSequences)
      .values({
        id: crypto.randomUUID(),
        name: parsed.data.name,
        steps: normalizeDripSteps(parsed.data.steps),
        templates: (parsed.data.templates ?? {}) as Record<string, unknown>,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    res.status(201).json({ sequence, confirmation: `Drip sequence "${parsed.data.name}" saved.` });
  });

  router.patch('/sequences/:id', async (req, res) => {
    const parsed = z
      .object({
        name: z.string().trim().min(1).max(160).optional(),
        steps: stepsSchema.optional(),
        templates: templatesSchema.optional(),
        status: z.enum(['active', 'archived']).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid sequence.' });
      return;
    }
    const [sequence] = await db
      .update(newsroomSequences)
      .set({
        ...(parsed.data.name ? { name: parsed.data.name } : {}),
        ...(parsed.data.steps ? { steps: normalizeDripSteps(parsed.data.steps) } : {}),
        ...(parsed.data.templates ? { templates: parsed.data.templates as Record<string, unknown> } : {}),
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
        updatedAt: new Date(),
      })
      .where(eq(newsroomSequences.id, req.params.id))
      .returning();
    if (!sequence) {
      res.status(404).json({ error: 'Sequence not found.' });
      return;
    }
    res.json({ sequence, confirmation: 'Sequence updated.' });
  });

  // POST /api/newsroom/feed/import — operator-configured RSS/Atom intake.
  // Imported articles land as drafts; publishing stays an operator action.
  router.post('/feed/import', async (req, res) => {
    const parsed = z
      .object({ feedUrl: z.string().trim().url().max(2000), limit: z.number().int().min(1).max(50).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'A valid feed URL is required.' });
      return;
    }
    const url = new URL(parsed.data.feedUrl);
    if (!['http:', 'https:'].includes(url.protocol) || isPrivateHost(url.hostname)) {
      res.status(400).json({ error: 'Feed URL must be a public http(s) address.' });
      return;
    }
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
        signal: AbortSignal.timeout(10_000),
        redirect: 'follow',
      });
      if (!response.ok) {
        res.status(502).json({ error: `Feed returned HTTP ${response.status}.` });
        return;
      }
      const xml = (await response.text()).slice(0, 2_000_000);
      const articles = parseFeed(xml, parsed.data.limit ?? 50);
      const existing = await db
        .select({ externalId: newsroomStories.externalId })
        .from(newsroomStories)
        .where(eq(newsroomStories.sourceKind, 'feed'))
        .limit(5000);
      const known = new Set(existing.map((row) => row.externalId).filter(Boolean));
      const imported: string[] = [];
      let skipped = 0;
      for (const article of articles) {
        if (known.has(article.externalId)) {
          skipped += 1;
          continue;
        }
        const now = new Date();
        const id = crypto.randomUUID();
        await db.insert(newsroomStories).values({
          id,
          headline: article.headline,
          summary: article.summary,
          body: article.body,
          category: article.topicTags[0] ?? 'general',
          urgency: 'standard',
          status: 'draft',
          sourceKind: 'feed',
          sourceUrl: article.sourceUrl,
          externalId: article.externalId,
          topicTags: article.topicTags,
          createdBy: 'operator',
          publishedAt: article.publishedAt ? new Date(article.publishedAt) : null,
          createdAt: now,
          updatedAt: now,
        });
        imported.push(id);
      }
      res.status(201).json({
        imported: imported.length,
        skippedDuplicates: skipped,
        found: articles.length,
        confirmation: `Imported ${imported.length} article draft(s); ${skipped} duplicate(s) skipped. Nothing published or sent.`,
      });
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  async function loadStory(id: string) {
    const [story] = await db
      .select()
      .from(newsroomStories)
      .where(eq(newsroomStories.id, id))
      .limit(1);
    return story ?? null;
  }

  // POST /api/newsroom/stories/:id/preview — dry run, writes nothing.
  router.post('/stories/:id/preview', async (req, res) => {
    const parsed = planSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid plan.' });
      return;
    }
    const storyRow = await loadStory(req.params.id);
    if (!storyRow) {
      res.status(404).json({ error: 'Story not found.' });
      return;
    }
    const plan = await resolvePlan(parsed.data);
    if ('error' in plan) {
      res.status(404).json({ error: plan.error });
      return;
    }
    const contacts = await loadHubContacts();
    const { selection, messages, blockedSteps } = buildPlan(toHubStory(storyRow), contacts, plan);
    res.json({
      dryRun: true,
      storyId: storyRow.id,
      steps: plan.steps,
      includedContacts: selection.included.length,
      excludedCounts: selection.excludedCounts,
      blockedSteps,
      messages: messages.map((message) => ({
        contactId: message.contact.id,
        contactName:
          [message.contact.firstName, message.contact.lastName].filter(Boolean).join(' ') ||
          message.contact.organizationName,
        stepIndex: message.stepIndex,
        channel: message.channel,
        scheduledAt: message.scheduledAt,
        destination: message.destination,
        subject: message.subject,
        body: message.body,
        priorDiscussionRef: message.priorDiscussionRef,
      })),
      confirmation: `Dry run only: ${messages.length} personalized message(s) for ${selection.included.length} contact(s). Nothing queued or sent.`,
    });
  });

  // POST /api/newsroom/stories/:id/enroll — create enrollments + audit
  // messages; due first steps stage into Pending Sends for operator approval.
  router.post('/stories/:id/enroll', async (req, res) => {
    const parsed = planSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid plan.' });
      return;
    }
    const storyRow = await loadStory(req.params.id);
    if (!storyRow) {
      res.status(404).json({ error: 'Story not found.' });
      return;
    }
    if (storyRow.status !== 'published') {
      res.status(409).json({ error: 'Publish the story before enrolling a drip.' });
      return;
    }
    const plan = await resolvePlan(parsed.data);
    if ('error' in plan) {
      res.status(404).json({ error: plan.error });
      return;
    }
    const story = toHubStory(storyRow);
    const contacts = await loadHubContacts();
    const { selection, messages, blockedSteps } = buildPlan(story, contacts, plan);

    const existing = await db
      .select()
      .from(newsroomDripEnrollments)
      .where(eq(newsroomDripEnrollments.storyId, story.id))
      .limit(5000);
    const alreadyEnrolled = new Set(
      existing
        .filter((row) => !row.status.startsWith('stopped') && row.status !== 'completed')
        .map((row) => row.contactId),
    );

    const now = new Date();
    const enrollmentByContact = new Map<string, string>();
    let duplicatesSkipped = 0;
    for (const contact of selection.included) {
      if (alreadyEnrolled.has(contact.id)) {
        duplicatesSkipped += 1;
        continue;
      }
      const state = scheduleEnrollment(plan.steps, plan.startAt);
      const id = crypto.randomUUID();
      await db.insert(newsroomDripEnrollments).values({
        id,
        storyId: story.id,
        segmentId: plan.segmentId,
        sequenceId: plan.sequenceId,
        contactId: contact.id,
        status: state.status,
        stepIndex: state.stepIndex,
        steps: plan.steps,
        templates: plan.templates as Record<string, unknown>,
        nextAt: state.nextAt ? new Date(state.nextAt) : null,
        enrolledAt: plan.startAt,
        createdAt: now,
        updatedAt: now,
      });
      enrollmentByContact.set(contact.id, id);
    }

    const messageRows: Array<{ messageId: string; planned: PlannedMessage }> = [];
    for (const planned of messages) {
      const enrollmentId = enrollmentByContact.get(planned.contact.id);
      if (!enrollmentId) continue;
      const messageId = crypto.randomUUID();
      await db.insert(newsroomMessages).values({
        id: messageId,
        storyId: story.id,
        enrollmentId,
        contactId: planned.contact.id,
        stepIndex: planned.stepIndex,
        channel: planned.channel,
        destination: planned.destination,
        subject: planned.subject,
        body: planned.body,
        priorDiscussionRef: planned.priorDiscussionRef,
        generator: planned.generator,
        status: 'planned',
        scheduledAt: new Date(planned.scheduledAt),
        createdAt: now,
        updatedAt: now,
      });
      messageRows.push({ messageId, planned });
    }

    // Stage due first steps, grouped by channel, into Pending Sends.
    const dueNow = messageRows.filter(
      (row) => row.planned.stepIndex === 0 && new Date(row.planned.scheduledAt).getTime() <= now.getTime(),
    );
    const stagedJobs: Array<{ channel: string; sendJobId: string; recipientCount: number }> = [];
    const stagingErrors: Array<{ channel: string; reason: string }> = [];
    for (const channel of [...new Set(dueNow.map((row) => row.planned.channel))]) {
      const rows = dueNow.filter((row) => row.planned.channel === channel);
      try {
        const sendJobId = await stageMessages(story, rows);
        for (const row of rows) {
          await db
            .update(newsroomMessages)
            .set({ status: 'awaiting_clearance', sendJobId, updatedAt: new Date() })
            .where(eq(newsroomMessages.id, row.messageId));
        }
        stagedJobs.push({ channel, sendJobId, recipientCount: rows.length });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        stagingErrors.push({ channel, reason });
        for (const row of rows) {
          await db
            .update(newsroomMessages)
            .set({ status: 'failed', detail: { reason }, updatedAt: new Date() })
            .where(eq(newsroomMessages.id, row.messageId));
        }
      }
    }
    // Advance enrollments whose first step staged.
    const stagedContactIds = new Set(
      dueNow
        .filter((row) => stagedJobs.some((job) => job.channel === row.planned.channel))
        .map((row) => row.planned.contact.id),
    );
    for (const contactId of stagedContactIds) {
      const enrollmentId = enrollmentByContact.get(contactId)!;
      const state = advanceDrip(scheduleEnrollment(plan.steps, plan.startAt), plan.steps, plan.startAt, {
        kind: 'step_staged',
        at: now,
      });
      await db
        .update(newsroomDripEnrollments)
        .set({
          status: state.status,
          stepIndex: state.stepIndex,
          nextAt: state.nextAt ? new Date(state.nextAt) : null,
          updatedAt: new Date(),
        })
        .where(eq(newsroomDripEnrollments.id, enrollmentId));
    }

    res.status(201).json({
      storyId: story.id,
      enrolled: enrollmentByContact.size,
      duplicatesSkipped,
      excludedCounts: selection.excludedCounts,
      blockedSteps: blockedSteps.length,
      plannedMessages: messageRows.length,
      stagedJobs,
      stagingErrors,
      confirmation:
        `Enrolled ${enrollmentByContact.size} contact(s); ${messageRows.length} personalized message(s) stored. ` +
        (stagedJobs.length > 0
          ? `${stagedJobs.reduce((sum, job) => sum + job.recipientCount, 0)} first-step message(s) are in Pending Sends awaiting your approval — nothing sent.`
          : 'No step is due yet — nothing queued or sent.'),
    });
  });

  // POST /api/newsroom/drip/process-due — stage due next steps after
  // re-checking reply/opt-out/suppression. Still only Pending Sends.
  router.post('/drip/process-due', async (req, res) => {
    const now = new Date();
    const due = await db
      .select()
      .from(newsroomDripEnrollments)
      .where(
        and(
          inArray(newsroomDripEnrollments.status, ['active', 'waiting']),
          lte(newsroomDripEnrollments.nextAt, now),
        ),
      )
      .limit(200);
    const contacts = await loadHubContacts();
    const contactById = new Map(contacts.map((contact) => [contact.id, contact]));
    let staged = 0;
    let stopped = 0;
    const errors: string[] = [];

    for (const enrollment of due) {
      const steps = normalizeDripSteps(enrollment.steps as DripStep[]);
      const state = {
        status: enrollment.status as 'active' | 'waiting',
        stepIndex: enrollment.stepIndex,
        nextAt: enrollment.nextAt ? new Date(enrollment.nextAt).toISOString() : null,
        stopReason: enrollment.stopReason,
      };
      if (!dripStepDue(state, now)) continue;
      const contact = contactById.get(enrollment.contactId);
      const enrolledAt = new Date(enrollment.enrolledAt);
      const stopWith = async (event: Parameters<typeof advanceDrip>[3]) => {
        const next = advanceDrip(state, steps, enrolledAt, event);
        await db
          .update(newsroomDripEnrollments)
          .set({ status: next.status, nextAt: null, stopReason: next.stopReason, updatedAt: new Date() })
          .where(eq(newsroomDripEnrollments.id, enrollment.id));
        await db
          .update(newsroomMessages)
          .set({ status: 'skipped_stopped', updatedAt: new Date() })
          .where(
            and(
              eq(newsroomMessages.enrollmentId, enrollment.id),
              eq(newsroomMessages.status, 'planned'),
            ),
          );
        stopped += 1;
      };
      if (!contact) {
        await stopWith({ kind: 'suppressed', at: now });
        continue;
      }
      if (replyStopsDrip(enrolledAt, contact.lastReplyAt)) {
        await stopWith({ kind: 'reply', at: now });
        continue;
      }
      const step = steps[enrollment.stepIndex];
      if (!step) {
        await db
          .update(newsroomDripEnrollments)
          .set({ status: 'completed', nextAt: null, updatedAt: new Date() })
          .where(eq(newsroomDripEnrollments.id, enrollment.id));
        continue;
      }
      const exclusion = channelExclusion(contact, step.channel);
      if (exclusion === 'do_not_contact' || exclusion === 'suppressed' || exclusion === 'consent_denied') {
        await stopWith({ kind: exclusion === 'consent_denied' ? 'opt_out' : 'suppressed', at: now });
        continue;
      }
      const storyRow = await loadStory(enrollment.storyId);
      if (!storyRow || storyRow.status !== 'published') {
        errors.push(`Enrollment ${enrollment.id}: story missing or unpublished.`);
        continue;
      }
      const [messageRow] = await db
        .select()
        .from(newsroomMessages)
        .where(
          and(
            eq(newsroomMessages.enrollmentId, enrollment.id),
            eq(newsroomMessages.stepIndex, enrollment.stepIndex),
            eq(newsroomMessages.status, 'planned'),
          ),
        )
        .limit(1);
      if (!messageRow) {
        errors.push(`Enrollment ${enrollment.id}: no planned message for step ${enrollment.stepIndex}.`);
        continue;
      }
      try {
        const planned: PlannedMessage = {
          contact,
          stepIndex: enrollment.stepIndex,
          channel: step.channel,
          scheduledAt: messageRow.scheduledAt ? new Date(messageRow.scheduledAt).toISOString() : now.toISOString(),
          subject: messageRow.subject,
          body: messageRow.body,
          destination: messageRow.destination,
          priorDiscussionRef: messageRow.priorDiscussionRef,
          generator: messageRow.generator,
        };
        const sendJobId = await stageMessages(toHubStory(storyRow), [
          { messageId: messageRow.id, planned },
        ]);
        await db
          .update(newsroomMessages)
          .set({ status: 'awaiting_clearance', sendJobId, updatedAt: new Date() })
          .where(eq(newsroomMessages.id, messageRow.id));
        const next = advanceDrip(state, steps, enrolledAt, { kind: 'step_staged', at: now });
        await db
          .update(newsroomDripEnrollments)
          .set({
            status: next.status,
            stepIndex: next.stepIndex,
            nextAt: next.nextAt ? new Date(next.nextAt) : null,
            updatedAt: new Date(),
          })
          .where(eq(newsroomDripEnrollments.id, enrollment.id));
        staged += 1;
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    res.json({
      due: due.length,
      staged,
      stopped,
      errors,
      confirmation: `Processed ${due.length} due enrollment(s): ${staged} step(s) staged in Pending Sends, ${stopped} stopped. Nothing sent.`,
    });
  });

  router.post('/enrollments/:id/stop', async (req, res) => {
    const parsed = z.object({ reason: z.string().trim().max(300).optional() }).safeParse(req.body ?? {});
    const [enrollment] = await db
      .select()
      .from(newsroomDripEnrollments)
      .where(eq(newsroomDripEnrollments.id, req.params.id))
      .limit(1);
    if (!enrollment) {
      res.status(404).json({ error: 'Enrollment not found.' });
      return;
    }
    if (enrollment.status.startsWith('stopped') || enrollment.status === 'completed') {
      res.json({ enrollment, confirmation: 'Enrollment already finished; nothing changed.' });
      return;
    }
    const [updated] = await db
      .update(newsroomDripEnrollments)
      .set({
        status: 'stopped_operator',
        nextAt: null,
        stopReason: parsed.success ? (parsed.data.reason ?? 'Stopped by operator') : 'Stopped by operator',
        updatedAt: new Date(),
      })
      .where(eq(newsroomDripEnrollments.id, req.params.id))
      .returning();
    await db
      .update(newsroomMessages)
      .set({ status: 'skipped_stopped', updatedAt: new Date() })
      .where(
        and(
          eq(newsroomMessages.enrollmentId, req.params.id),
          eq(newsroomMessages.status, 'planned'),
        ),
      );
    res.json({ enrollment: updated, confirmation: 'Enrollment stopped. Planned steps will not stage.' });
  });
}
