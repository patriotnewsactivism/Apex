import crypto from 'crypto';
import { Router } from 'express';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { contacts, db, newsroomDisseminations, newsroomStories } from '@workspace/db';
import {
  cascadeCampaignCancellation,
  createQueuedEmailSend,
  openOutboundSendJob,
  SendSafeguardError,
} from '@workspace/core';
import { registerNewsroomHub } from './newsroom-hub.js';

// ─── Newsroom — mass news dissemination ──────────────────────────────────────
//
// One published story, pushed out over every channel the operator picks. This
// router never sends anything itself: email, SMS, and call rows are staged as
// send-safeguard jobs (full auto, operator dashboard) so nothing leaves until
// the operator confirms twice in Pending sends — and enters the four-digit code
// once a story's 24-hour volume reaches five. Social rows are prepared copy,
// because no social account is connected to APEX yet; the panel says so instead
// of pretending a post went out.

const CHANNELS = ['email', 'sms', 'phone', 'social'] as const;
type Channel = (typeof CHANNELS)[number];
type StagedChannel = 'email' | 'sms' | 'phone';

const SOCIAL_PLATFORMS = ['x', 'facebook', 'instagram', 'linkedin'] as const;

const storySchema = z.object({
  headline: z.string().trim().min(3).max(300),
  summary: z.string().max(4000).optional().default(''),
  body: z.string().max(50000).optional().default(''),
  category: z.string().trim().max(60).optional().default('general'),
  urgency: z.enum(['standard', 'developing', 'urgent']).optional().default('standard'),
  sourceUrl: z.string().trim().url().max(2000).optional(),
  topicTags: z.array(z.string().trim().min(1).max(80)).max(20).optional().default([]),
});

const updateStorySchema = storySchema.partial().extend({
  status: z.enum(['draft', 'published', 'archived']).optional(),
});

const audienceSchema = z.object({
  tag: z.string().trim().max(80).optional(),
  state: z.string().trim().max(80).optional(),
  lifecycleStage: z.string().trim().max(40).optional(),
});

const disseminateSchema = z.object({
  channels: z.array(z.enum(CHANNELS)).min(1),
  audience: audienceSchema.optional().default({}),
  email: z.object({
    subject: z.string().trim().min(1).max(300),
    html: z.string().max(50000).optional().default(''),
  }).optional(),
  sms: z.object({ text: z.string().trim().min(1).max(1600) }).optional(),
  call: z.object({
    script: z.string().trim().min(1).max(8000),
    openingLine: z.string().trim().max(1000).optional(),
  }).optional(),
  social: z.object({
    platforms: z.array(z.enum(SOCIAL_PLATFORMS)).min(1),
    text: z.string().trim().max(4000).optional().default(''),
  }).optional(),
});

type Person = {
  firstName: string | null;
  lastName: string | null;
  organizationName: string | null;
  email: string | null;
  phoneE164: string | null;
};

function fullName(person: Person): string | null {
  const name = [person.firstName, person.lastName].filter(Boolean).join(' ').trim();
  return name || person.organizationName || null;
}

/** Plain-text paragraphs → email HTML. Operator-authored copy, not escaped. */
function toHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${paragraph.replace(/\n/g, '<br/>')}</p>`)
    .join('');
}

function firstLine(text: string): string {
  const line = text.split('\n').map((part) => part.trim()).find(Boolean) ?? text;
  return line.length > 400 ? `${line.slice(0, 397)}…` : line;
}

function audienceLabel(audience: z.infer<typeof audienceSchema>): string {
  const parts: string[] = [];
  if (audience.tag) parts.push(`tag: ${audience.tag}`);
  if (audience.state) parts.push(`state: ${audience.state}`);
  if (audience.lifecycleStage) parts.push(`stage: ${audience.lifecycleStage}`);
  return parts.length > 0 ? parts.join(' · ') : 'all contacts';
}

/** What each channel can actually do right now, read from the environment. */
function channelReadiness() {
  return [
    {
      channel: 'email',
      configured: Boolean(process.env.RESEND_API_KEY),
      provider: 'Resend',
      note: 'Staged in Pending sends, released through the send safeguard.',
    },
    {
      channel: 'sms',
      configured: Boolean(process.env.TELNYX_API_KEY && process.env.APEX_FRONT_DESK_NUMBER),
      provider: 'Telnyx',
      note: 'Staged in Pending sends, released through the send safeguard.',
    },
    {
      channel: 'phone',
      configured: Boolean(process.env.CARTESIA_API_KEY),
      provider: 'Cartesia outbound calls',
      note: 'Uses the sales voice and needs a signed form for each person. For Marcus or Hank, use Calls from the newsroom.',
    },
    {
      channel: 'social',
      configured: false,
      provider: 'No social account connected',
      note: 'APEX prepares the posts here; copy them to publish by hand.',
    },
  ];
}

export function createNewsroomRouter() {
  const router = Router();

  // GET /api/newsroom — stories, dissemination history, channel readiness
  router.get('/', async (_req, res) => {
    const stories = await db
      .select()
      .from(newsroomStories)
      .orderBy(desc(newsroomStories.createdAt))
      .limit(200);
    const disseminations = await db
      .select()
      .from(newsroomDisseminations)
      .orderBy(desc(newsroomDisseminations.createdAt))
      .limit(200);
    res.json({ stories, disseminations, channels: channelReadiness() });
  });

  // GET /api/newsroom/audience — who can actually be reached, per channel
  router.get('/audience', async (_req, res) => {
    try {
      const [reach] = await db
        .select({
          total: sql<number>`count(*)::int`,
          email: sql<number>`count(*) FILTER (WHERE coalesce(email, '') <> '')::int`,
          phone: sql<number>`count(*) FILTER (WHERE coalesce(phone_e164, '') <> '')::int`,
        })
        .from(contacts)
        .where(and(eq(contacts.status, 'active'), eq(contacts.doNotContact, false)));
      const tagRows = await db
        .select({ tags: contacts.tags })
        .from(contacts)
        .where(and(eq(contacts.status, 'active'), eq(contacts.doNotContact, false)))
        .limit(2000);
      const tags = [...new Set(tagRows.flatMap((row) => row.tags ?? []))].sort();
      res.json({ reach: reach ?? { total: 0, email: 0, phone: 0 }, tags });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // POST /api/newsroom/stories — write a story
  router.post('/stories', async (req, res) => {
    const parsed = storySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid story.' });
      return;
    }
    const now = new Date();
    const [story] = await db
      .insert(newsroomStories)
      .values({
        id: crypto.randomUUID(),
        headline: parsed.data.headline,
        summary: parsed.data.summary,
        body: parsed.data.body,
        category: parsed.data.category,
        urgency: parsed.data.urgency,
        status: 'draft',
        sourceKind: 'manual',
        sourceUrl: parsed.data.sourceUrl ?? null,
        topicTags: parsed.data.topicTags,
        createdBy: 'operator',
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    res.status(201).json({ story });
  });

  // PATCH /api/newsroom/stories/:id — edit, publish, or archive
  router.patch('/stories/:id', async (req, res) => {
    const parsed = updateStorySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid story.' });
      return;
    }
    const [existing] = await db
      .select()
      .from(newsroomStories)
      .where(eq(newsroomStories.id, req.params.id))
      .limit(1);
    if (!existing) {
      res.status(404).json({ error: 'Story not found.' });
      return;
    }
    const now = new Date();
    const [story] = await db
      .update(newsroomStories)
      .set({
        ...parsed.data,
        updatedAt: now,
        ...(parsed.data.status === 'published' && !existing.publishedAt ? { publishedAt: now } : {}),
      })
      .where(eq(newsroomStories.id, req.params.id))
      .returning();
    res.json({ story });
  });

  router.delete('/stories/:id', async (req, res) => {
    // A staged campaign must not outlive its story: stop any send-safeguard job
    // still waiting in Pending sends, so a deleted release cannot be confirmed
    // and sent afterwards.
    try {
      await cascadeCampaignCancellation(`newsroom:${req.params.id}`);
    } catch {
      // Stopping is best effort — the story still has to be removable.
    }
    await db.delete(newsroomDisseminations).where(eq(newsroomDisseminations.storyId, req.params.id));
    const deleted = await db
      .delete(newsroomStories)
      .where(eq(newsroomStories.id, req.params.id))
      .returning({ id: newsroomStories.id });
    if (deleted.length === 0) {
      res.status(404).json({ error: 'Story not found.' });
      return;
    }
    res.json({ ok: true, id: deleted[0]!.id });
  });

  // POST /api/newsroom/stories/:id/disseminate — stage the chosen channels.
  // Nothing here sends; email, SMS and call rows land in Pending sends for the
  // operator. Social rows are prepared copy because no social account exists.
  router.post('/stories/:id/disseminate', async (req, res) => {
    const parsed = disseminateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid dissemination.' });
      return;
    }
    const [story] = await db
      .select()
      .from(newsroomStories)
      .where(eq(newsroomStories.id, req.params.id))
      .limit(1);
    if (!story) {
      res.status(404).json({ error: 'Story not found.' });
      return;
    }
    if (story.status !== 'published') {
      res.status(409).json({ error: 'Publish the story before disseminating it.' });
      return;
    }

    const input = parsed.data;
    const audience = input.audience;
    const label = audienceLabel(audience);

    const conditions: SQL[] = [eq(contacts.status, 'active'), eq(contacts.doNotContact, false)];
    if (audience.tag) conditions.push(sql`${contacts.tags} @> ARRAY[${audience.tag}]::text[]`);
    if (audience.state) conditions.push(eq(contacts.state, audience.state));
    if (audience.lifecycleStage) conditions.push(eq(contacts.lifecycleStage, audience.lifecycleStage));

    const people = (await db
      .select({
        firstName: contacts.firstName,
        lastName: contacts.lastName,
        organizationName: contacts.organizationName,
        email: contacts.email,
        phoneE164: contacts.phoneE164,
      })
      .from(contacts)
      .where(and(...conditions))
      .limit(5000)) as Person[];

    type StagedResult = {
      channel: Channel;
      platform: string | null;
      status: string;
      recipientCount: number;
      sendJobId: string | null;
      reason?: string;
    };
    const staged: StagedResult[] = [];

    const persist = async (
      channel: Channel,
      status: string,
      recipientCount: number,
      extra: {
        subject?: string | null;
        messageText?: string;
        platform?: string | null;
        sendJobId?: string | null;
        detail?: Record<string, unknown>;
        reason?: string;
      } = {},
    ): Promise<void> => {
      const now = new Date();
      await db.insert(newsroomDisseminations).values({
        id: crypto.randomUUID(),
        storyId: story.id,
        channel,
        status,
        audience: label,
        recipientCount,
        subject: extra.subject ?? null,
        messageText: extra.messageText ?? '',
        platform: extra.platform ?? null,
        sendJobId: extra.sendJobId ?? null,
        detail: extra.detail ?? (extra.reason ? { reason: extra.reason } : {}),
        createdAt: now,
        updatedAt: now,
      });
      staged.push({
        channel,
        platform: extra.platform ?? null,
        status,
        recipientCount,
        sendJobId: extra.sendJobId ?? null,
        ...(extra.reason ? { reason: extra.reason } : {}),
      });
    };

    const stageJob = async (
      channel: StagedChannel,
      recipients: Array<{
        channel: StagedChannel;
        destination: string;
        messageText: string;
        payload: Record<string, unknown>;
      }>,
    ): Promise<string> => {
      const opened = await openOutboundSendJob({
        caller: 'operator-dashboard',
        fullAuto: true,
        createdBy: 'newsroom',
        campaignKey: `newsroom:${story.id}`,
        storyKey: story.id,
        recipients,
      });
      return opened.jobId;
    };

    const reasonFor = (error: unknown): string => {
      if (error instanceof SendSafeguardError) return error.message;
      return error instanceof Error ? error.message : String(error);
    };

    // ── Email ──────────────────────────────────────────────────────────────
    if (input.channels.includes('email')) {
      const subject = input.email?.subject ?? '';
      const html = input.email?.html?.trim() || toHtml(`${story.summary}\n\n${story.body}`);
      const reachable = people.filter((person) => Boolean(person.email?.trim()));
      if (!input.email) {
        await persist('email', 'blocked', 0, { reason: 'Email subject and copy are required.' });
      } else if (reachable.length === 0) {
        await persist('email', 'blocked', 0, {
          subject,
          messageText: html,
          reason: 'No contacts in this audience have an email address.',
        });
      } else {
        const rows = reachable.map((person) => ({ person, sendId: crypto.randomUUID() }));
        try {
          const sendJobId = await stageJob(
            'email',
            rows.map(({ person, sendId }) => ({
              channel: 'email',
              destination: person.email!.trim(),
              messageText: `${subject}\n${html}`,
              payload: { kind: 'email', sendId, subject, html, purpose: 'newsroom_broadcast' },
            })),
          );
          for (const { person, sendId } of rows) {
            await createQueuedEmailSend({
              id: sendId,
              toEmail: person.email!.trim(),
              toName: fullName(person),
              subject,
              body: html,
              createdByAgentId: 'newsroom',
            });
          }
          await persist('email', 'awaiting_clearance', rows.length, {
            subject,
            messageText: html,
            sendJobId,
          });
        } catch (error) {
          await persist('email', 'failed', 0, { subject, messageText: html, reason: reasonFor(error) });
        }
      }
    }

    // ── SMS ────────────────────────────────────────────────────────────────
    if (input.channels.includes('sms')) {
      const text = input.sms?.text ?? '';
      const reachable = people.filter((person) => Boolean(person.phoneE164?.trim()));
      if (!input.sms) {
        await persist('sms', 'blocked', 0, { reason: 'SMS text is required.' });
      } else if (reachable.length === 0) {
        await persist('sms', 'blocked', 0, {
          messageText: text,
          reason: 'No contacts in this audience have a phone number.',
        });
      } else {
        try {
          const from = process.env.APEX_FRONT_DESK_NUMBER;
          const sendJobId = await stageJob(
            'sms',
            reachable.map((person) => ({
              channel: 'sms',
              destination: person.phoneE164!.trim(),
              messageText: text,
              payload: { kind: 'telnyx_sms', from, text },
            })),
          );
          await persist('sms', 'awaiting_clearance', reachable.length, { messageText: text, sendJobId });
        } catch (error) {
          await persist('sms', 'failed', 0, { messageText: text, reason: reasonFor(error) });
        }
      }
    }

    // ── Phone (outbound broadcast call) ────────────────────────────────────
    if (input.channels.includes('phone')) {
      const script = input.call?.script ?? '';
      const openingLine = input.call?.openingLine?.trim() || firstLine(script);
      const reachable = people.filter((person) => Boolean(person.phoneE164?.trim()));
      if (!input.call) {
        await persist('phone', 'blocked', 0, { reason: 'A call script is required.' });
      } else if (reachable.length === 0) {
        await persist('phone', 'blocked', 0, {
          messageText: script,
          reason: 'No contacts in this audience have a phone number.',
        });
      } else {
        try {
          const sendJobId = await stageJob(
            'phone',
            reachable.map((person) => ({
              channel: 'phone',
              destination: person.phoneE164!.trim(),
              messageText: `${openingLine}\n${script}`,
              payload: {
                kind: 'cartesia_call',
                customerName: fullName(person),
                assistantPrompt: script,
                firstMessage: openingLine,
                createdByAgentId: 'newsroom',
              },
            })),
          );
          await persist('phone', 'awaiting_clearance', reachable.length, {
            messageText: script,
            sendJobId,
          });
        } catch (error) {
          await persist('phone', 'failed', 0, { messageText: script, reason: reasonFor(error) });
        }
      }
    }

    // ── Social ─────────────────────────────────────────────────────────────
    if (input.channels.includes('social')) {
      const text = input.social?.text?.trim() || `${story.headline}\n\n${story.summary}`.trim();
      if (!input.social) {
        await persist('social', 'blocked', 0, { reason: 'Choose at least one social platform.' });
      } else {
        for (const platform of input.social.platforms) {
          await persist('social', 'ready', 0, {
            platform,
            messageText: text,
            detail: { note: 'No social account is connected — copy this post and publish it manually.' },
          });
        }
      }
    }

    res.status(201).json({ storyId: story.id, audience: label, reachableContacts: people.length, staged });
  });

  registerNewsroomHub(router);

  return router;
}
