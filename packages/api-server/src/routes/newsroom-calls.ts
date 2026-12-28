import express, { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import {
  NEWSROOM_CALLERS,
  NEWSROOM_CALL_COUNT_DAYS,
  NEWSROOM_CALL_KIND,
  NEWSROOM_CALL_TYPES,
  NEWSROOM_CENTS_PER_MINUTE,
  NEWSROOM_LIMITS,
  NEWSROOM_OK_VERSION,
  SendSafeguardError,
  assertContactSendable,
  attachNewsroomSendJob,
  clampLimit,
  countNewsroomCallsTo,
  createNewsroomCall,
  createNewsroomCampaign,
  decideNewsroomCall,
  endNewsroomCall,
  getNewsroomCall,
  getNewsroomCampaign,
  getSendSafeguard,
  isNewsroomCallerId,
  listNewsroomCalls,
  listNewsroomCampaigns,
  loadNewsroomCallSettings,
  newsroomCallCents,
  newsroomGreeting,
  newsroomOkWording,
  newsroomPerson,
  newsroomSpendToday,
  normalizeNanpPhone,
  parseNewsroomList,
  pitchAsksForMoney,
  recordNewsroomOks,
  recordNewsroomOptOut,
  runWithSendCaller,
  saveNewsroomCallSettings,
  setNewsroomCampaignStatus,
  updateNewsroomCall,
  type NewCallPitch,
  type NewsroomCallType,
  type NewsroomOkBasis,
  type NewsroomPerson,
} from '@workspace/core';
import {
  handleNewsroomConversation,
  handleNewsroomStatus,
  handleNewsroomStop,
  handleNewsroomVariables,
  hangUpNewsroomCall,
  newsroomCampaignKey,
  placeNewsroomCall,
  setupNewsroomCaller,
  stopNewsroomCampaign,
} from '../newsroom-caller.js';
import { operatorDashboardSessionValid } from '../operator-session.js';

// Newsroom calls: Marcus Cole or Hank Vance, one person or a whole campaign.
// Reading is behind the owner-private Newsroom guard. Anything that can lead to
// a ringing phone also needs the operator's own signed-in dashboard session, so
// an agent or a bot holding the admin token cannot place a call.

const pitchSchema = z.object({
  caller: z.enum(['marcus', 'hank']),
  callType: z.enum(['fundraising', 'news_alert', 'investigative', 'custom']),
  opening: z.string().trim().min(3, 'Write the opening line.').max(400),
  brief: z.string().trim().min(10, 'Say what the call is for.').max(6000),
  maxMinutes: z.number().optional(),
});

const singleSchema = pitchSchema.extend({
  phone: z.string().max(40),
  name: z.string().max(120).optional(),
  timezone: z.string().max(60).optional(),
  /** The operator's tap. Only an explicit true counts. */
  ok: z.literal(true, { errorMap: () => ({ message: 'Tick the box that says this person is OK to call.' }) }),
  okNote: z.string().max(500).optional(),
});

const campaignSchema = pitchSchema.extend({
  name: z.string().trim().min(2, 'Name the campaign.').max(120),
  people: z.array(z.object({
    phone: z.string().max(40),
    name: z.string().max(120).nullish(),
    timezone: z.string().max(60).optional(),
    ok: z.boolean(),
  })).min(1, 'Add at least one person.').max(NEWSROOM_LIMITS.people, `A list can hold up to ${NEWSROOM_LIMITS.people} people.`),
  okNote: z.string().max(500).optional(),
  atOnce: z.number().optional(),
  capCents: z.number().optional(),
});

class Refusal extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body);
  if (!result.success) throw new Refusal(400, result.error.issues[0]?.message ?? 'Something in the form is missing.');
  return result.data;
}

/** Every step that can end in a call goes through here. */
function operatorOnly(handler: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      if (!await operatorDashboardSessionValid(req.header('x-apex-operator-session'))) {
        throw new Refusal(403, 'Sign in to the dashboard again to place calls.');
      }
      await runWithSendCaller('operator-dashboard', () => handler(req, res));
    } catch (error) {
      fail(res, error);
    }
  };
}

function reading(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response): void => {
    handler(req, res).catch((error) => fail(res, error));
  };
}

function fail(res: Response, error: unknown): void {
  if (error instanceof Refusal) res.status(error.status).json({ error: error.message });
  else if (error instanceof SendSafeguardError) res.status(409).json({ error: error.message, reason: error.reason });
  else {
    console.error('[newsroom-calls] request failed', error instanceof Error ? error.message : 'error');
    res.status(502).json({ error: error instanceof Error ? error.message : 'That did not work.' });
  }
}

const id = (req: Request): string => {
  const value = String(req.params.id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(value)) throw new Refusal(404, 'Not found.');
  return value;
};

function readPitch(input: z.output<typeof pitchSchema>): NewCallPitch {
  if (input.callType !== 'fundraising' && pitchAsksForMoney(input.callType, input.opening, input.brief)) {
    throw new Refusal(400, 'This pitch asks for money or sells something. Pick "Fundraising or selling" for it.');
  }
  return {
    caller: input.caller,
    callType: input.callType,
    opening: input.opening,
    brief: input.brief,
    maxMinutes: clampLimit(input.maxMinutes, NEWSROOM_LIMITS.maxMinutes),
  };
}

const basisFor = (callType: NewsroomCallType): NewsroomOkBasis =>
  (NEWSROOM_CALL_TYPES[callType].needsWrittenOk ? 'written' : 'gave_or_said');

async function requireSetup(caller: NewCallPitch['caller']): Promise<void> {
  if (!(await loadNewsroomCallSettings()).callers[caller]) {
    throw new Refusal(409, `${NEWSROOM_CALLERS[caller].name} is not set up to call yet. Set them up under Caller setup first.`);
  }
}

/** Why this person cannot be called with this pitch, or null. Hours are left out: they change. */
async function refusalFor(person: NewsroomPerson, callType: NewsroomCallType): Promise<{ message: string; hours: boolean } | null> {
  try {
    await assertContactSendable({ channel: 'phone', destination: person.phoneE164 });
  } catch {
    return { message: 'This person asked not to be contacted.', hours: false };
  }
  const now = new Date();
  const basis = basisFor(callType);
  const decision = decideNewsroomCall({
    destination: person.phoneE164,
    callType,
    now,
    recentCalls: await countNewsroomCallsTo(person.phoneE164, new Date(now.getTime() - NEWSROOM_CALL_COUNT_DAYS * 86_400_000)),
    ok: {
      id: 'about-to-be-recorded', phoneE164: person.phoneE164, basis, timezones: person.timezones,
      wordingVersion: NEWSROOM_OK_VERSION, wordingText: newsroomOkWording(basis)!,
      grantedAt: now, expiresAt: new Date(now.getTime() + 60_000), revokedAt: null,
    },
  });
  return decision.ok ? null : { message: decision.message, hours: decision.reason === 'outside_calling_hours' };
}

export function createNewsroomCallsRouter(): Router {
  const router = Router();

  router.get('/', reading(async (_req, res) => {
    const [settings, campaigns, calls, spentCents] = await Promise.all([
      loadNewsroomCallSettings(), listNewsroomCampaigns(), listNewsroomCalls({ limit: 100 }), newsroomSpendToday(),
    ]);
    res.json({
      callers: Object.values(NEWSROOM_CALLERS).map(({ id: callerId, name, role }) => ({
        id: callerId,
        name,
        role,
        greeting: newsroomGreeting(callerId).replace(/ \{\{call_opening\}\}$/, ''),
        fromNumber: settings.callers[callerId]?.fromNumber ?? null,
      })),
      callTypes: Object.entries(NEWSROOM_CALL_TYPES).map(([typeId, type]) => ({
        id: typeId, label: type.label, opening: type.opening, brief: type.brief,
        okText: newsroomOkWording(basisFor(typeId as NewsroomCallType)),
      })),
      limits: {
        atOnce: settings.atOnce, dayCents: settings.dayCents, spentCents,
        centsPerMinute: NEWSROOM_CENTS_PER_MINUTE, maxMinutes: NEWSROOM_LIMITS.maxMinutes.fallback, people: NEWSROOM_LIMITS.people,
      },
      campaigns,
      calls: calls.map(({ transcript, ...call }) => ({ ...call, hasTranscript: Boolean(transcript?.length) })),
    });
  }));

  router.get('/calls/:id', reading(async (req, res) => {
    const call = await getNewsroomCall(id(req));
    if (!call) throw new Refusal(404, 'That call was not found.');
    res.json({ call });
  }));

  // Reads a pasted list. Saves nothing and calls nobody.
  router.post('/list', reading(async (req, res) => {
    const text = parse(z.object({ text: z.string().max(200_000) }), req.body).text;
    const rows = parseNewsroomList(text);
    if (rows.length > NEWSROOM_LIMITS.people) throw new Refusal(400, `A list can hold up to ${NEWSROOM_LIMITS.people} people.`);
    res.json({ people: rows.map(({ person, phone, ...row }) => ({ ...row, phone: person?.phoneE164 ?? phone, timezone: person?.timezones ?? null })) });
  }));

  router.post('/setup', operatorOnly(async (req, res) => {
    const input = parse(z.object({ caller: z.string(), fromNumber: z.string().max(40) }), req.body);
    const fromNumber = normalizeNanpPhone(input.fromNumber);
    if (!isNewsroomCallerId(input.caller) || !fromNumber) throw new Refusal(400, 'Pick a caller and one of your Telnyx numbers.');
    const setup = await setupNewsroomCaller(input.caller, fromNumber);
    res.json({ caller: input.caller, fromNumber: setup.fromNumber });
  }));

  router.patch('/limits', operatorOnly(async (req, res) => {
    const input = parse(z.object({ atOnce: z.number().optional(), dayCents: z.number().optional() }), req.body);
    const saved = await saveNewsroomCallSettings({
      ...(input.atOnce === undefined ? {} : { atOnce: clampLimit(input.atOnce, NEWSROOM_LIMITS.atOnce) }),
      ...(input.dayCents === undefined ? {} : { dayCents: clampLimit(input.dayCents, NEWSROOM_LIMITS.dayCents) }),
    });
    res.json({ atOnce: saved.atOnce, dayCents: saved.dayCents });
  }));

  // ── One call ──────────────────────────────────────────────────────────────
  router.post('/calls', operatorOnly(async (req, res) => {
    const input = parse(singleSchema, req.body);
    const pitch = readPitch(input);
    const person = newsroomPerson(input);
    if (typeof person === 'string') throw new Refusal(400, person);
    await requireSetup(pitch.caller);
    const refusal = await refusalFor(person, pitch.callType);
    if (refusal) throw new Refusal(409, refusal.message);
    const [ok] = await recordNewsroomOks({
      people: [person], basis: basisFor(pitch.callType), source: 'single', note: input.okNote, recordedBy: 'operator',
    });
    const call = await createNewsroomCall(pitch, person, ok!.id);
    const engine = await getSendSafeguard();
    const { job } = await engine.createJob({
      // One call, placed by the operator pressing Call for this person.
      caller: 'operator-dashboard',
      operatorDirect: true,
      newsroomCall: { callType: pitch.callType },
      createdBy: 'newsroom-calls',
      recipients: [{
        channel: 'phone', destination: person.phoneE164, messageText: `${pitch.opening}\n${pitch.brief}`,
        payload: { kind: NEWSROOM_CALL_KIND, callId: call.id }, newsroomOkId: ok!.id,
      }],
    }).catch(async (error) => {
      await endNewsroomCall(call.id, { status: 'blocked', note: error instanceof Error ? error.message : 'Not cleared to send.' });
      throw error;
    });
    await updateNewsroomCall(call.id, { sendJobId: job.id });
    const placed = await placeNewsroomCall(call.id);
    if (!placed.placed) {
      if (placed.retry) {
        // A single call is placed now or not at all.
        await endNewsroomCall(call.id, { status: 'cancelled', note: placed.message });
        await engine.stop(job.id, 'operator-dashboard');
      }
      throw new Refusal(placed.reason === 'unknown' ? 502 : 409, placed.message);
    }
    res.status(201).json({ callId: call.id });
  }));

  router.post('/calls/:id/hang-up', operatorOnly(async (req, res) => {
    const call = await getNewsroomCall(id(req));
    if (!call) throw new Refusal(404, 'That call was not found.');
    if (!await hangUpNewsroomCall(call)) throw new Refusal(409, 'This call cannot be ended from here yet. Try again in a few seconds.');
    res.json({ ok: true });
  }));

  router.post('/calls/:id/do-not-call', operatorOnly(async (req, res) => {
    const call = await getNewsroomCall(id(req));
    if (!call) throw new Refusal(404, 'That call was not found.');
    await recordNewsroomOptOut(call, 'marked by the operator');
    res.json({ ok: true });
  }));

  // ── Campaigns ─────────────────────────────────────────────────────────────
  router.post('/campaigns', operatorOnly(async (req, res) => {
    const input = parse(campaignSchema, req.body);
    const pitch = readPitch(input);
    await requireSetup(pitch.caller);
    const skipped: Array<{ phone: string; name: string | null; why: string }> = [];
    const people = new Map<string, NewsroomPerson>();
    for (const entry of input.people) {
      const skip = (why: string): void => { skipped.push({ phone: entry.phone, name: entry.name ?? null, why }); };
      const person = newsroomPerson(entry);
      if (typeof person === 'string') skip(person);
      else if (!entry.ok) skip('Not marked as OK to call.');
      else if (people.has(person.phoneE164)) skip('This number is already on the list.');
      else {
        const refusal = await refusalFor(person, pitch.callType);
        if (refusal && !refusal.hours) skip(refusal.message);
        else people.set(person.phoneE164, person);
      }
    }
    if (people.size === 0) throw new Refusal(400, 'Nobody on this list can be called. Mark the people who are OK to call.');
    const oks = await recordNewsroomOks({
      people: [...people.values()], basis: basisFor(pitch.callType), source: 'list', note: input.okNote, recordedBy: 'operator',
    });
    const { campaign, calls } = await createNewsroomCampaign({
      name: input.name,
      pitch,
      people: oks.map((ok) => ({ person: people.get(ok.phoneE164)!, okId: ok.id })),
      atOnce: clampLimit(input.atOnce, NEWSROOM_LIMITS.atOnce),
      capCents: clampLimit(input.capCents, NEWSROOM_LIMITS.campaignCents),
    });
    const engine = await getSendSafeguard();
    const { job } = await engine.createJob({
      caller: 'operator-dashboard',
      campaignKey: newsroomCampaignKey(campaign.id),
      fullAuto: true,
      newsroomCall: { callType: pitch.callType },
      createdBy: 'newsroom-calls',
      recipients: calls.map((call) => ({
        channel: 'phone' as const, destination: call.phoneE164, messageText: `${pitch.opening}\n${pitch.brief}`,
        payload: { kind: NEWSROOM_CALL_KIND, callId: call.id }, newsroomOkId: call.okId,
      })),
    }).catch(async (error) => {
      await stopNewsroomCampaign(campaign, error instanceof Error ? error.message : 'Not cleared to send.');
      throw error;
    });
    await attachNewsroomSendJob(campaign.id, job.id);
    res.status(201).json({
      campaignId: campaign.id, people: calls.length, skipped,
      mostCents: Math.min(campaign.capCents, calls.length * newsroomCallCents(pitch.maxMinutes * 60)),
    });
  }));

  // Start takes the same two confirmations, and the four-digit code for five or
  // more people, as every other send. Nothing dials until all of them are in.
  router.post('/campaigns/:id/start', operatorOnly(async (req, res) => {
    const campaign = await getNewsroomCampaign(id(req));
    if (!campaign?.sendJobId) throw new Refusal(404, 'That campaign was not found.');
    const input = parse(z.object({ step: z.union([z.literal(1), z.literal(2)]).optional(), code: z.string().max(10).optional() }), req.body);
    if (campaign.status !== 'ready' && campaign.status !== 'paused') throw new Refusal(409, `This campaign is ${campaign.status}.`);
    const engine = await getSendSafeguard();
    let { job } = await engine.describe(campaign.sendJobId);
    if (input.step) job = await engine.confirm(job.id, 'operator-dashboard', input.step);
    if (input.code) job = await engine.submitCode(job.id, 'operator-dashboard', input.code);
    if (job.status === 'sending') {
      await setNewsroomCampaignStatus(campaign.id, ['ready', 'paused'], 'running');
      res.json({ status: 'running' });
      return;
    }
    res.json({ status: 'waiting', needs: job.status === 'waiting_code' ? 'code' : job.confirm1At ? 'second_confirm' : 'first_confirm' });
  }));

  router.post('/campaigns/:id/pause', operatorOnly(async (req, res) => {
    if (!await setNewsroomCampaignStatus(id(req), ['running'], 'paused', 'Paused by you.')) throw new Refusal(409, 'This campaign is not running.');
    res.json({ status: 'paused' });
  }));

  router.post('/campaigns/:id/stop', operatorOnly(async (req, res) => {
    const campaign = await getNewsroomCampaign(id(req));
    if (!campaign) throw new Refusal(404, 'That campaign was not found.');
    res.json({ status: 'stopped', notCalled: await stopNewsroomCampaign(campaign, 'Stopped by you.') });
  }));

  return router;
}

// ─── Telnyx reports ───────────────────────────────────────────────────────────

function fromTelnyx(req: Request): boolean {
  const secret = process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET ?? '';
  const given = typeof req.query.key === 'string' ? req.query.key : '';
  return secret.length > 0 && given.length === secret.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret));
}

/** Mounted before the admin check: Telnyx cannot sign in. It proves itself with the shared key. */
export function createNewsroomCallsWebhookRouter(): Router {
  const router = Router();
  router.use((req, res, next) => {
    if (fromTelnyx(req)) next();
    else res.status(401).json({ error: 'Unauthorized' });
  });
  router.use(express.urlencoded({ extended: false, limit: '200kb' }));

  const callId = (req: Request): string => (/^[0-9a-f-]{36}$/i.test(String(req.query.call ?? '')) ? String(req.query.call) : '');
  const hook = (handler: (req: Request) => Promise<unknown>) => (req: Request, res: Response): void => {
    handler(req).then((body) => res.json(body ?? { ok: true })).catch((error) => {
      console.error('[newsroom-calls] report failed', error instanceof Error ? error.message : 'error');
      res.status(500).json({ error: 'Not saved.' });
    });
  };

  router.post('/variables', hook((req) => handleNewsroomVariables(req.body ?? {})));
  router.post('/status', hook(async (req) => { if (callId(req)) await handleNewsroomStatus(callId(req), req.body ?? {}); }));
  router.post('/conversation', hook(async (req) => { if (callId(req)) await handleNewsroomConversation(callId(req), req.body ?? {}); }));
  router.post('/stop', hook(async (req) => ({
    result: await handleNewsroomStop(req.body ?? {})
      ? 'Saved. They will not be called again. Say goodbye and hang up.'
      : 'Say goodbye and hang up. The newsroom will take them off the list.',
  })));
  return router;
}
