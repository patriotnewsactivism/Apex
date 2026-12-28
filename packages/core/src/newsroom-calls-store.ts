// Database side of newsroom calls. The wording and the yes-or-no decision live
// in newsroom-calls.ts; the send check is in send-safeguard.ts.

import {
  db,
  integrationSettings,
  newsroomCallCampaigns,
  newsroomCallOks,
  newsroomCalls,
} from '@workspace/db';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { normalizeNanpPhone } from './ai-call-consent.js';
import { markDoNotContactByDestination } from './crm/store.js';
import {
  NEWSROOM_ACTIVE_STATUSES,
  NEWSROOM_LIMITS,
  NEWSROOM_OK_DAYS,
  NEWSROOM_OK_VERSION,
  clampLimit,
  newsroomCallCents,
  newsroomCallRoom,
  newsroomOkWording,
  type NewsroomCallOk,
  type NewsroomCallStatus,
  type NewsroomCallType,
  type NewsroomCallerId,
  type NewsroomOkBasis,
  type NewsroomPerson,
  type NewsroomRoom,
  type TranscriptLine,
} from './newsroom-calls.js';

const DAY = 24 * 60 * 60 * 1000;

export type NewsroomCallRow = typeof newsroomCalls.$inferSelect;
export type NewsroomCampaignRow = typeof newsroomCallCampaigns.$inferSelect;
type OkRow = typeof newsroomCallOks.$inferSelect;

// ─── OKs ──────────────────────────────────────────────────────────────────────

function toOk(row: OkRow): NewsroomCallOk {
  return {
    id: row.id,
    phoneE164: row.phoneE164,
    basis: row.basis as NewsroomOkBasis,
    wordingVersion: row.wordingVersion,
    wordingText: row.wordingText,
    timezones: row.timezones,
    grantedAt: row.grantedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
  };
}

export async function loadNewsroomOk(okId: string): Promise<NewsroomCallOk | null> {
  const [row] = await db.select().from(newsroomCallOks).where(eq(newsroomCallOks.id, okId)).limit(1);
  return row ? toOk(row) : null;
}

/** Save the operator's tap for each person, with the words they tapped. */
export async function recordNewsroomOks(input: {
  people: NewsroomPerson[];
  basis: NewsroomOkBasis;
  source: 'single' | 'list';
  note?: string | null;
  recordedBy: string;
  now?: Date;
}): Promise<NewsroomCallOk[]> {
  const wordingText = newsroomOkWording(input.basis);
  if (!wordingText || input.people.length === 0) return [];
  const grantedAt = input.now ?? new Date();
  const rows = await db.insert(newsroomCallOks).values(input.people.map((person) => ({
    phoneE164: person.phoneE164,
    personName: person.name,
    basis: input.basis,
    note: input.note?.trim().slice(0, 500) || null,
    wordingVersion: NEWSROOM_OK_VERSION,
    wordingText,
    timezones: person.timezones,
    source: input.source,
    recordedBy: input.recordedBy,
    grantedAt,
    expiresAt: new Date(grantedAt.getTime() + NEWSROOM_OK_DAYS * DAY),
  }))).returning();
  return rows.map(toOk);
}

export async function countNewsroomCallsTo(destination: string, since: Date): Promise<number> {
  const phone = normalizeNanpPhone(destination);
  if (!phone) return Number.POSITIVE_INFINITY;
  const [row] = await db.select({ n: count() }).from(newsroomCalls)
    .where(and(eq(newsroomCalls.phoneE164, phone), gte(newsroomCalls.dialedAt, since)));
  return row?.n ?? 0;
}

// ─── Settings ─────────────────────────────────────────────────────────────────

export interface NewsroomCallerSetup {
  assistantId: string;
  texmlAppId: string;
  fromNumber: string;
}

export interface NewsroomCallSettings {
  atOnce: number;
  dayCents: number;
  callers: Partial<Record<NewsroomCallerId, NewsroomCallerSetup>>;
}

const SETTINGS_KEY = 'NEWSROOM_CALL_SETTINGS';

function readSetup(value: unknown): NewsroomCallerSetup | undefined {
  const setup = (value ?? {}) as Partial<NewsroomCallerSetup>;
  const fromNumber = normalizeNanpPhone(setup.fromNumber);
  return typeof setup.assistantId === 'string' && setup.assistantId && typeof setup.texmlAppId === 'string' && setup.texmlAppId && fromNumber
    ? { assistantId: setup.assistantId, texmlAppId: setup.texmlAppId, fromNumber }
    : undefined;
}

export async function loadNewsroomCallSettings(): Promise<NewsroomCallSettings> {
  const [row] = await db.select().from(integrationSettings).where(eq(integrationSettings.key, SETTINGS_KEY)).limit(1);
  let saved: { atOnce?: unknown; dayCents?: unknown; callers?: Record<string, unknown> } = {};
  try {
    saved = row ? JSON.parse(row.value) as typeof saved : {};
  } catch {
    saved = {};
  }
  const marcus = readSetup(saved.callers?.marcus);
  const hank = readSetup(saved.callers?.hank);
  return {
    atOnce: clampLimit(saved.atOnce, NEWSROOM_LIMITS.atOnce),
    dayCents: clampLimit(saved.dayCents, NEWSROOM_LIMITS.dayCents),
    callers: { ...(marcus ? { marcus } : {}), ...(hank ? { hank } : {}) },
  };
}

export async function saveNewsroomCallSettings(change: Partial<NewsroomCallSettings>): Promise<NewsroomCallSettings> {
  const current = await loadNewsroomCallSettings();
  const next = { ...current, ...change, callers: { ...current.callers, ...change.callers } };
  const value = JSON.stringify(next);
  await db.insert(integrationSettings).values({ key: SETTINGS_KEY, value, updatedAt: new Date(), updatedBy: 'newsroom' })
    .onConflictDoUpdate({ target: integrationSettings.key, set: { value, updatedAt: new Date(), updatedBy: 'newsroom' } });
  return loadNewsroomCallSettings();
}

// ─── Calls ────────────────────────────────────────────────────────────────────

export interface NewCallPitch {
  caller: NewsroomCallerId;
  callType: NewsroomCallType;
  opening: string;
  brief: string;
  maxMinutes: number;
}

export async function createNewsroomCall(pitch: NewCallPitch, person: NewsroomPerson, okId: string): Promise<NewsroomCallRow> {
  const [row] = await db.insert(newsroomCalls).values({
    ...pitch, okId, personName: person.name, phoneE164: person.phoneE164,
  }).returning();
  return row!;
}

export async function getNewsroomCall(id: string): Promise<NewsroomCallRow | null> {
  const [row] = await db.select().from(newsroomCalls).where(eq(newsroomCalls.id, id)).limit(1);
  return row ?? null;
}

export async function listNewsroomCalls(options: { campaignId?: string; limit?: number } = {}): Promise<NewsroomCallRow[]> {
  return db.select().from(newsroomCalls)
    .where(options.campaignId ? eq(newsroomCalls.campaignId, options.campaignId) : undefined)
    .orderBy(desc(sql`coalesce(${newsroomCalls.dialedAt}, ${newsroomCalls.createdAt})`))
    .limit(Math.min(Math.max(options.limit ?? 100, 1), 1000));
}

export async function updateNewsroomCall(id: string, change: Partial<typeof newsroomCalls.$inferInsert>): Promise<void> {
  await db.update(newsroomCalls).set({ ...change, updatedAt: new Date() }).where(eq(newsroomCalls.id, id));
}

/** The call being placed to this number right now, for a brief that has to be looked up. */
export async function activeNewsroomCallTo(destination: string, assistantId?: string | null): Promise<NewsroomCallRow | null> {
  const phone = normalizeNanpPhone(destination);
  if (!phone) return null;
  const rows = await db.select().from(newsroomCalls)
    .where(and(eq(newsroomCalls.phoneE164, phone), inArray(newsroomCalls.status, [...NEWSROOM_ACTIVE_STATUSES])))
    .orderBy(desc(newsroomCalls.updatedAt)).limit(5);
  if (!assistantId) return rows[0] ?? null;
  const { callers } = await loadNewsroomCallSettings();
  return rows.find((row) => callers[row.caller as NewsroomCallerId]?.assistantId === assistantId) ?? null;
}

async function spentCents(executor: Pick<typeof db, 'select'>, where: ReturnType<typeof and>): Promise<number> {
  const [row] = await executor.select({ cents: sql<number>`coalesce(sum(${newsroomCalls.costCents}), 0)::int` })
    .from(newsroomCalls).where(where);
  return Number(row?.cents ?? 0);
}

/** Calls dialed in the last 24 hours, and ones just claimed that have not dialed yet. */
const lastDay = (now: Date): ReturnType<typeof and> => and(
  gte(newsroomCalls.costCents, 1),
  or(isNull(newsroomCalls.dialedAt), gte(newsroomCalls.dialedAt, new Date(now.getTime() - DAY))),
);

export async function newsroomSpendToday(now = new Date()): Promise<number> {
  return spentCents(db, lastDay(now));
}

/**
 * Take one queued call for dialing, if there is room for it. One claim at a
 * time across the whole app, so two of them cannot both take the last slot or
 * the last dollar. The longest the call could cost is counted until it ends.
 */
export async function claimNewsroomCall(callId: string, now = new Date()): Promise<
  { ok: true; call: NewsroomCallRow } | (Extract<NewsroomRoom, { ok: false }>) | { ok: false; reason: 'not_queued'; message: string }
> {
  const settings = await loadNewsroomCallSettings();
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('newsroom-calls', 0))`);
    const [call] = await tx.select().from(newsroomCalls).where(eq(newsroomCalls.id, callId)).limit(1);
    if (!call || call.status !== 'queued') return { ok: false as const, reason: 'not_queued' as const, message: 'This call is not waiting to be placed.' };
    const [campaign] = call.campaignId
      ? await tx.select().from(newsroomCallCampaigns).where(eq(newsroomCallCampaigns.id, call.campaignId)).limit(1)
      : [];
    if (call.campaignId && campaign?.status !== 'running') {
      return { ok: false as const, reason: 'not_queued' as const, message: 'This campaign is not running.' };
    }
    const active = await tx.select({ campaignId: newsroomCalls.campaignId }).from(newsroomCalls)
      .where(inArray(newsroomCalls.status, [...NEWSROOM_ACTIVE_STATUSES]));
    const nextCents = newsroomCallCents(call.maxMinutes * 60);
    const executor = tx as unknown as Pick<typeof db, 'select'>;
    const room = newsroomCallRoom({
      active: active.length,
      atOnce: settings.atOnce,
      dayCents: await spentCents(executor, lastDay(now)),
      dayCap: settings.dayCents,
      campaignCents: campaign ? await spentCents(executor, and(eq(newsroomCalls.campaignId, campaign.id))) : null,
      campaignCap: campaign?.capCents ?? null,
      nextCents,
    });
    if (!room.ok) return room;
    if (campaign && active.filter((row) => row.campaignId === campaign.id).length >= campaign.atOnce) {
      return { ok: false as const, reason: 'at_once' as const, message: 'This campaign has as many calls running as it may.' };
    }
    const [claimed] = await tx.update(newsroomCalls)
      .set({ status: 'dialing', costCents: nextCents, note: null, updatedAt: now })
      .where(eq(newsroomCalls.id, callId)).returning();
    return { ok: true as const, call: claimed! };
  });
}

/** Close a call once. A call that already ended keeps its first ending, unless
 *  that was "unknown" and word came later. */
export async function endNewsroomCall(id: string, input: {
  status: Exclude<NewsroomCallStatus, 'queued' | 'dialing' | 'talking'>;
  seconds?: number | null;
  note?: string | null;
  /** Keep the reserved cost when nobody knows how long it ran. */
  keepCost?: boolean;
}): Promise<boolean> {
  const seconds = input.seconds ?? null;
  const rows = await db.update(newsroomCalls).set({
    status: input.status,
    endedAt: new Date(),
    seconds,
    ...(input.keepCost ? {} : { costCents: newsroomCallCents(seconds ?? 0) }),
    ...(input.note !== undefined ? { note: input.note } : {}),
    updatedAt: new Date(),
  }).where(and(
    eq(newsroomCalls.id, id),
    inArray(newsroomCalls.status, ['queued', ...NEWSROOM_ACTIVE_STATUSES, ...(input.status === 'unknown' ? [] : ['unknown'])]),
  )).returning({ id: newsroomCalls.id });
  return rows.length > 0;
}

/** A person said stop. Nobody in Apex may call, text or email them after this. */
export async function recordNewsroomOptOut(call: NewsroomCallRow, words: string): Promise<void> {
  if (call.optedOut) return;
  await markDoNotContactByDestination({
    destination: call.phoneE164,
    reason: `Asked on a newsroom call not to be called: "${words.trim().slice(0, 200)}"`,
    setBy: 'newsroom-calls',
  });
  await updateNewsroomCall(call.id, { optedOut: true });
  // Anyone still waiting on another list goes too.
  await db.update(newsroomCalls)
    .set({ status: 'blocked', note: 'They asked not to be called.', endedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(newsroomCalls.phoneE164, call.phoneE164), eq(newsroomCalls.status, 'queued')));
}

/** Ended calls whose transcript has not arrived yet. */
export async function newsroomCallsNeedingTranscript(now = new Date()): Promise<NewsroomCallRow[]> {
  return db.select().from(newsroomCalls).where(and(
    inArray(newsroomCalls.status, ['done', 'unknown', 'machine']),
    isNotNull(newsroomCalls.providerCallId),
    isNull(newsroomCalls.transcript),
    lt(newsroomCalls.transcriptTries, 8),
    lte(newsroomCalls.updatedAt, new Date(now.getTime() - 15_000)),
    gte(newsroomCalls.createdAt, new Date(now.getTime() - 60 * DAY)),
  )).orderBy(asc(newsroomCalls.updatedAt)).limit(5);
}

export async function saveNewsroomTranscript(id: string, input: {
  transcript: TranscriptLine[] | null;
  summary?: string | null;
  conversationId?: string | null;
}): Promise<void> {
  await db.update(newsroomCalls).set({
    transcriptTries: sql`${newsroomCalls.transcriptTries} + 1`,
    ...(input.transcript ? { transcript: input.transcript } : {}),
    ...(input.summary ? { summary: input.summary.slice(0, 4000) } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    updatedAt: new Date(),
  }).where(eq(newsroomCalls.id, id));
}

/** Calls that should have ended by now, whose ending never reached us. */
export async function overdueNewsroomCalls(now = new Date()): Promise<NewsroomCallRow[]> {
  return db.select().from(newsroomCalls).where(and(
    inArray(newsroomCalls.status, [...NEWSROOM_ACTIVE_STATUSES]),
    lte(newsroomCalls.updatedAt, sql`${now.toISOString()}::timestamptz - make_interval(mins => ${newsroomCalls.maxMinutes} + 3)`),
  )).limit(20);
}

// ─── Campaigns ────────────────────────────────────────────────────────────────

export async function createNewsroomCampaign(input: {
  name: string;
  pitch: NewCallPitch;
  people: Array<{ person: NewsroomPerson; okId: string }>;
  atOnce: number;
  capCents: number;
}): Promise<{ campaign: NewsroomCampaignRow; calls: NewsroomCallRow[] }> {
  return db.transaction(async (tx) => {
    const [campaign] = await tx.insert(newsroomCallCampaigns).values({
      name: input.name, ...input.pitch, atOnce: input.atOnce, capCents: input.capCents,
    }).returning();
    const calls = await tx.insert(newsroomCalls).values(input.people.map(({ person, okId }) => ({
      ...input.pitch, campaignId: campaign!.id, okId, personName: person.name, phoneE164: person.phoneE164,
    }))).returning();
    return { campaign: campaign!, calls };
  });
}

export async function attachNewsroomSendJob(campaignId: string, sendJobId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.update(newsroomCallCampaigns).set({ sendJobId, updatedAt: new Date() }).where(eq(newsroomCallCampaigns.id, campaignId));
    await tx.update(newsroomCalls).set({ sendJobId }).where(eq(newsroomCalls.campaignId, campaignId));
  });
}

export async function getNewsroomCampaign(id: string): Promise<NewsroomCampaignRow | null> {
  const [row] = await db.select().from(newsroomCallCampaigns).where(eq(newsroomCallCampaigns.id, id)).limit(1);
  return row ?? null;
}

/** Move a campaign on, but only from where it is expected to be. */
export async function setNewsroomCampaignStatus(
  id: string,
  from: string[],
  to: string,
  note: string | null = null,
): Promise<boolean> {
  const rows = await db.update(newsroomCallCampaigns).set({ status: to, statusNote: note, updatedAt: new Date() })
    .where(and(eq(newsroomCallCampaigns.id, id), inArray(newsroomCallCampaigns.status, from))).returning({ id: newsroomCallCampaigns.id });
  return rows.length > 0;
}

export async function noteNewsroomCampaign(id: string, note: string | null): Promise<void> {
  await db.update(newsroomCallCampaigns).set({ statusNote: note }).where(eq(newsroomCallCampaigns.id, id));
}

/** Everyone not called yet comes off the list. Calls already running are left to end. */
export async function cancelQueuedNewsroomCalls(campaignId: string): Promise<number> {
  const rows = await db.update(newsroomCalls).set({ status: 'cancelled', note: 'Stopped before this call.', endedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(newsroomCalls.campaignId, campaignId), eq(newsroomCalls.status, 'queued'))).returning({ id: newsroomCalls.id });
  return rows.length;
}

export async function runningNewsroomCampaigns(): Promise<NewsroomCampaignRow[]> {
  return db.select().from(newsroomCallCampaigns).where(eq(newsroomCallCampaigns.status, 'running')).orderBy(asc(newsroomCallCampaigns.createdAt));
}

/** Next people to call: waiting, and not put off to a later time. */
export async function nextNewsroomCalls(campaignId: string, limit: number, now = new Date()): Promise<NewsroomCallRow[]> {
  return db.select().from(newsroomCalls).where(and(
    eq(newsroomCalls.campaignId, campaignId),
    eq(newsroomCalls.status, 'queued'),
    or(isNull(newsroomCalls.notBefore), lte(newsroomCalls.notBefore, now)),
  )).orderBy(asc(newsroomCalls.createdAt), asc(newsroomCalls.id)).limit(limit);
}

export interface NewsroomCampaignSummary extends NewsroomCampaignRow {
  counts: Record<string, number>;
  spentCents: number;
}

export async function listNewsroomCampaigns(limit = 25): Promise<NewsroomCampaignSummary[]> {
  const campaigns = await db.select().from(newsroomCallCampaigns).orderBy(desc(newsroomCallCampaigns.createdAt)).limit(limit);
  if (campaigns.length === 0) return [];
  const totals = await db.select({
    campaignId: newsroomCalls.campaignId,
    status: newsroomCalls.status,
    n: count(),
    cents: sql<number>`coalesce(sum(${newsroomCalls.costCents}), 0)::int`,
  }).from(newsroomCalls).where(inArray(newsroomCalls.campaignId, campaigns.map((row) => row.id)))
    .groupBy(newsroomCalls.campaignId, newsroomCalls.status);
  return campaigns.map((campaign) => {
    const mine = totals.filter((row) => row.campaignId === campaign.id);
    return {
      ...campaign,
      counts: Object.fromEntries(mine.map((row) => [row.status, row.n])),
      spentCents: mine.reduce((sum, row) => sum + Number(row.cents), 0),
    };
  });
}
