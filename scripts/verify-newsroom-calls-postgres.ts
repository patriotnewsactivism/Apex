/**
 * Newsroom calls end to end: the real routes, runner, safeguard and database,
 * with a stand-in for Telnyx. Nobody is dialed and nothing leaves this machine.
 * Needs a disposable local PostgreSQL named apex_crm_verify.
 * Run: pnpm --filter @workspace/api-server exec tsx scripts/verify-newsroom-calls-postgres.ts
 */
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

const target = process.env.CRM_TEST_DATABASE_URL;
const run = String(Date.now()).slice(-4);
/** Made-up numbers, different on every run. */
const phone = (n: number): string => `+1713${String(300 + n)}${run}`;
const FROM = '+17135550100';
const KEY = 'verify-newsroom-webhook-key';

async function main(): Promise<void> {
  if (!target) {
    if (process.env.CI) throw new Error('CI must set CRM_TEST_DATABASE_URL');
    console.log('Skipped. Set CRM_TEST_DATABASE_URL to run the newsroom call database checks.');
    return;
  }
  const url = new URL(target);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname) || !url.pathname.startsWith('/apex_crm_verify')) {
    throw new Error('Refusing a non-local or non-test database. Use apex_crm_verify on localhost.');
  }
  process.env.DATABASE_URL = target;
  process.env.NODE_ENV = 'test';
  process.env.TELNYX_API_KEY = 'not-a-real-key';
  process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET = KEY;
  delete process.env.APEX_OWNER_NUMBERS;

  const { db, migrate, newsroomCallOks, newsroomCalls, integrationSettings, suppressions, contacts } = await import('../lib/db/src/index.js');
  const { eq, sql } = await import('../lib/db/node_modules/drizzle-orm/index.js');
  const { claimNewsroomCall, listNewsroomCalls } = await import('../packages/core/src/index.js');
  const { createNewsroomCallsRouter, createNewsroomCallsWebhookRouter } = await import('../packages/api-server/src/routes/newsroom-calls.js');
  const { runNewsroomCallsOnce, setNewsroomFetchForTests } = await import('../packages/api-server/src/newsroom-caller.js');
  const { issueOperatorDashboardSession } = await import('../packages/api-server/src/operator-session.js');
  const { default: express } = await import('../packages/api-server/node_modules/express/index.js');

  await migrate();
  await migrate(); // boot runs it every time
  await db.delete(integrationSettings).where(eq(integrationSettings.key, 'NEWSROOM_CALL_SETTINGS'));
  await db.execute(sql`UPDATE newsroom_calls SET status = 'cancelled' WHERE status IN ('queued', 'dialing', 'talking')`);
  await db.execute(sql`UPDATE newsroom_calls SET cost_cents = 0`);
  await db.execute(sql`UPDATE newsroom_call_campaigns SET status = 'stopped' WHERE status <> 'done'`);

  // ── The stand-in for Telnyx ───────────────────────────────────────────────
  const assistants = new Map<string, Record<string, any>>();
  const dialed: Array<Record<string, any>> = [];
  const hungUp: string[] = [];
  const messages = new Map<string, Array<Record<string, unknown>>>();
  let dialAnswer: () => Response = () => Response.json({ call_sid: `v3:call-${dialed.length}`, status: 'queued' });
  setNewsroomFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input));
    const path = pathname.replace('/v2', '');
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    if (path === '/phone_numbers') {
      const asked = searchParams.get('filter[phone_number]');
      return Response.json({ data: asked === FROM ? [{ phone_number: FROM, status: 'active' }] : [] });
    }
    if (path === '/ai/assistants' && init?.method === 'GET') return Response.json({ data: [...assistants.values()] });
    if (path === '/ai/assistants') {
      const id = `assistant-${assistants.size + 1}`;
      assistants.set(id, { ...body, id, telephony_settings: { ...body.telephony_settings, default_texml_app_id: `app-${id}` } });
      return Response.json(assistants.get(id));
    }
    const assistant = /^\/ai\/assistants\/([\w-]+)$/.exec(path);
    if (assistant) {
      const found = assistants.get(assistant[1]!);
      if (init?.method === 'POST') Object.assign(found!, body, { telephony_settings: found!.telephony_settings });
      return found ? Response.json(found) : Response.json({}, { status: 404 });
    }
    if (path.startsWith('/texml_applications/')) return Response.json({ data: { outbound: { outbound_voice_profile_id: 'profile-1' } } });
    if (path.startsWith('/texml/ai_calls/')) {
      dialed.push(body);
      return dialAnswer();
    }
    if (path.startsWith('/texml/Accounts/')) {
      hungUp.push(decodeURIComponent(path));
      return Response.json({ status: 'completed' });
    }
    const conversation = /^\/ai\/conversations\/([\w-]+)\/(messages|conversations-insights)$/.exec(path);
    if (conversation?.[2] === 'messages') return Response.json({ data: messages.get(conversation[1]!) ?? [], meta: { total_pages: 1 } });
    if (conversation) return Response.json({ data: [{ conversation_insights: [{ result: 'They had a tip about the jail.' }] }] });
    if (path === '/ai/conversations') return Response.json({ data: [] });
    throw new Error(`The stand-in was asked for something new: ${init?.method} ${path}`);
  }) as typeof fetch);

  const app = express();
  app.use(express.json());
  app.use('/api/newsroom-calls', createNewsroomCallsWebhookRouter());
  app.use('/api/newsroom/calls', createNewsroomCallsRouter());
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((done) => server.once('listening', () => done()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const session = await issueOperatorDashboardSession('verify');
  const send = async (path: string, body: unknown = {}, signedIn = true, method = 'POST'): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}/newsroom/calls${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(signedIn ? { 'x-apex-operator-session': session } : {}) }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const report = (path: string, fields: Record<string, string>, callId = '', key = KEY) =>
    fetch(`${base}/newsroom-calls/${path}?${new URLSearchParams({ key, ...(callId ? { call: callId } : {}) })}`, { method: 'POST', body: new URLSearchParams(fields) });
  const reportJson = async (path: string, body: unknown, key = KEY): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}/newsroom-calls/${path}?key=${key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const callRow = async (id: string) => (await db.select().from(newsroomCalls).where(eq(newsroomCalls.id, id)))[0]!;
  // Always daytime, whatever hour this runs: a zone where it is about noon.
  const offset = 12 - new Date().getUTCHours();
  const timezone = offset === 0 ? 'Etc/GMT' : offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
  const midnight = offset >= 0 ? (offset === 12 ? 'Etc/GMT' : `Etc/GMT+${12 - offset}`) : `Etc/GMT-${12 + offset}`;
  const pitch = { caller: 'hank', callType: 'investigative', opening: 'I am working on a story.', brief: 'Ask what they saw at the jail on Friday.' };
  const single = (n: number, change: Record<string, unknown> = {}) => ({ ...pitch, phone: phone(n), name: 'Pat Example', timezone, ok: true, ...change });

  try {
    // ── Setup ───────────────────────────────────────────────────────────────
    assert.equal((await send('/calls', single(1))).status, 409, 'nobody can call before setup');
    assert.equal((await send('/setup', { caller: 'hank', fromNumber: FROM }, false)).status, 403, 'setup needs the signed-in operator');
    assert.equal((await send('/setup', { caller: 'hank', fromNumber: '+17135550111' })).status, 502, 'a number that is not on the account is refused');
    assert.equal(assistants.size, 0);
    assert.equal((await send('/setup', { caller: 'hank', fromNumber: FROM })).status, 200);
    assert.equal((await send('/setup', { caller: 'hank', fromNumber: FROM })).status, 200);
    assert.equal(assistants.size, 1, 'setting up twice keeps one caller');
    assert.equal((await send('/calls', single(1, { caller: 'marcus' }))).status, 409, 'Marcus still needs his own setup');
    assert.equal((await send('/setup', { caller: 'marcus', fromNumber: FROM })).status, 200);
    assert.equal(assistants.size, 2);
    assert.match(String(assistants.get('assistant-1')!.greeting), /Hank Vance, an AI/);
    console.log('  ok  setup makes one caller each, only for the signed-in operator');

    // ── One call ────────────────────────────────────────────────────────────
    assert.equal((await send('/calls', single(1), false)).status, 403, 'the admin token alone cannot call');
    assert.equal((await send('/calls', single(1, { ok: false }))).status, 400, 'no tap, no call');
    assert.equal((await send('/calls', single(1, { timezone: midnight }))).status, 409, 'not in the middle of their night');
    assert.equal((await send('/calls', single(1, { callType: 'news_alert', brief: 'Tell them the news, then please donate today.' }))).status, 400, 'asking for money has its own kind of call');
    assert.equal((await db.select().from(newsroomCallOks).where(eq(newsroomCallOks.phoneE164, phone(1)))).length, 0, 'a refused call records no OK');
    assert.equal(dialed.length, 0, 'and nothing was dialed');

    const placed = await send('/calls', single(1));
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    assert.equal(dialed.length, 1);
    assert.equal(dialed[0]!.To, phone(1));
    assert.equal(dialed[0]!.AIAssistantId, 'assistant-1', 'Hank places it');
    assert.equal(dialed[0]!.TimeLimit, 300);
    assert.equal(dialed[0]!.Record, true);
    assert.equal(dialed[0]!.AIAssistantDynamicVariables.call_brief, pitch.brief);
    const [ok] = await db.select().from(newsroomCallOks).where(eq(newsroomCallOks.phoneE164, phone(1)));
    assert.equal(ok!.wordingText, 'This person gave us this number or said it is OK to call them.', 'the tap is on record in its own words');
    const callId = String(placed.body.callId);
    assert.equal((await callRow(callId)).costCents, 35, 'its longest cost is set aside while it runs');
    console.log('  ok  one tap and one press place one call');

    // ── What Telnyx reports ─────────────────────────────────────────────────
    assert.equal((await report('status', { CallStatus: 'completed' }, callId, 'wrong-key-wrong-key-wrong-k')).status, 401, 'reports without the key are ignored');
    const asked = await reportJson('variables', { data: { payload: { telnyx_end_user_target: phone(1), assistant_id: 'assistant-1' } } });
    assert.equal(asked.body.dynamic_variables.call_id, callId, 'the brief can also be looked up');
    const stranger = await reportJson('variables', { data: { payload: { telnyx_end_user_target: phone(99), assistant_id: 'assistant-1' } } });
    assert.match(stranger.body.dynamic_variables.call_brief, /hang up now/, 'an unknown call apologizes and ends');
    await report('status', { CallSid: 'v3:call-1', AccountSid: 'acct', CallStatus: 'in-progress' }, callId);
    assert.equal((await callRow(callId)).status, 'talking');
    assert.equal((await send(`/calls/${callId}/hang-up`)).status, 200);
    assert.deepEqual(hungUp, ['/texml/Accounts/acct/Calls/v3:call-1'], 'a running call can be ended');
    messages.set('conv-1', [
      { role: 'user', text: 'Hello?', sent_at: '2026-12-28T18:00:01Z' },
      { role: 'assistant', text: 'Hi, this is Hank Vance.', sent_at: '2026-12-28T18:00:02Z' },
      { role: 'tool', text: 'ignored', sent_at: '2026-12-28T18:00:03Z' },
    ]);
    await fetch(`${base}/newsroom-calls/conversation?key=${KEY}&call=${callId}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { payload: { conversation_id: 'conv-1' } } }),
    });
    await report('status', { CallSid: 'v3:call-1', CallStatus: 'completed', CallDuration: '95' }, callId);
    await report('status', { CallSid: 'v3:call-1', CallStatus: 'failed' }, callId);
    let row = await callRow(callId);
    assert.equal(row.status, 'done', 'the first ending stands');
    assert.equal(row.costCents, 14, 'then it costs what it ran');
    await db.execute(sql`UPDATE newsroom_calls SET updated_at = now() - interval '1 minute' WHERE id = ${callId}`);
    await runNewsroomCallsOnce();
    row = await callRow(callId);
    assert.deepEqual(row.transcript, [{ who: 'person', text: 'Hello?' }, { who: 'caller', text: 'Hi, this is Hank Vance.' }]);
    assert.equal(row.summary, 'They had a tip about the jail.');
    console.log('  ok  status, cost, transcript and summary land on the call');

    // ── When Telnyx is unclear ──────────────────────────────────────────────
    dialAnswer = () => Response.json({ errors: [{ detail: 'busy' }] }, { status: 503 });
    assert.equal((await send('/calls', single(2))).status, 502);
    const [unclear] = await db.select().from(newsroomCalls).where(eq(newsroomCalls.phoneE164, phone(2)));
    assert.equal(unclear!.status, 'dialing', 'a call that may have gone out is not called failed');
    await db.execute(sql`UPDATE newsroom_calls SET updated_at = now() - interval '1 hour' WHERE id = ${unclear!.id}`);
    const before = dialed.length;
    await runNewsroomCallsOnce();
    assert.equal((await callRow(unclear!.id)).status, 'unknown');
    assert.equal((await callRow(unclear!.id)).costCents, 35, 'and still counts toward the limit');
    assert.equal(dialed.length, before, 'and is never dialed again by itself');
    dialAnswer = () => Response.json({ errors: [{ detail: 'bad number' }] }, { status: 422 });
    assert.equal((await send('/calls', single(3))).status, 409);
    assert.equal((await db.select().from(newsroomCalls).where(eq(newsroomCalls.phoneE164, phone(3))))[0]!.status, 'failed');
    dialAnswer = () => Response.json({ call_sid: `v3:call-${dialed.length}` });
    console.log('  ok  an unclear dial is never repeated, a refused one is marked failed');

    // ── A changed caller ────────────────────────────────────────────────────
    assert.equal((await send('/setup', { caller: 'hank', fromNumber: FROM })).status, 200, 'setup has the next call check again');
    assistants.get('assistant-1')!.greeting = 'Hi, this is Hank.';
    const changed = await send('/calls', single(4));
    assert.equal(changed.status, 409);
    assert.match(changed.body.error, /no longer matches/, 'a caller that lost its AI opening does not dial');
    assert.equal((await send('/setup', { caller: 'hank', fromNumber: FROM })).status, 200);
    assert.match(String(assistants.get('assistant-1')!.greeting), /an AI/, 'setup puts the right words back');
    console.log('  ok  a caller changed on Telnyx cannot dial');

    // ── Stop means stop ─────────────────────────────────────────────────────
    const polite = await send('/calls', single(5));
    assert.equal(polite.status, 201, JSON.stringify(polite.body));
    assert.equal((await reportJson('stop', { call_id: polite.body.callId, their_words: 'take me off your list' })).status, 200);
    await report('status', { CallStatus: 'completed', CallDuration: '20' }, polite.body.callId);
    assert.equal((await callRow(polite.body.callId)).optedOut, true);
    assert.equal((await db.select().from(suppressions).where(eq(suppressions.phoneE164, phone(5)))).length, 1);
    assert.equal((await db.select().from(contacts).where(eq(contacts.phoneE164, phone(5))))[0]!.doNotContact, true, 'for every channel');
    assert.ok((await db.select().from(newsroomCallOks).where(eq(newsroomCallOks.phoneE164, phone(5)))).every((entry) => entry.revokedAt), 'their OK is taken back');
    assert.equal((await send('/calls', single(5))).status, 409, 'and a new tap does not bring them back');
    // The caller forgot to use the tool; the transcript still catches it.
    const missed = await send('/calls', single(6));
    messages.set('conv-6', [{ role: 'user', text: 'Please stop calling me.', sent_at: '2026-12-28T18:00:01Z' }]);
    await fetch(`${base}/newsroom-calls/conversation?key=${KEY}&call=${missed.body.callId}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { payload: { conversation_id: 'conv-6' } } }),
    });
    await report('status', { CallStatus: 'completed', CallDuration: '9' }, missed.body.callId);
    await db.execute(sql`UPDATE newsroom_calls SET updated_at = now() - interval '1 minute' WHERE id = ${missed.body.callId}`);
    await runNewsroomCallsOnce();
    assert.equal((await callRow(missed.body.callId)).optedOut, true);
    console.log('  ok  stop sticks, from the tool or from the transcript');

    // ── A campaign ──────────────────────────────────────────────────────────
    const people = [10, 11, 12, 13].map((n) => ({ phone: phone(n), name: `Person ${n}`, timezone, ok: n !== 13 }));
    const made = await send('/campaigns', { ...pitch, caller: 'marcus', name: 'Jail story', people: [...people, { phone: phone(5), timezone, ok: true }], atOnce: 1, capCents: 500 });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.people, 3);
    assert.deepEqual(made.body.skipped.map((entry: { why: string }) => entry.why), ['Not marked as OK to call.', 'This person asked not to be contacted.']);
    const start = (body: unknown) => send(`/campaigns/${made.body.campaignId}/start`, body);
    let count = dialed.length;
    await runNewsroomCallsOnce();
    assert.equal(dialed.length, count, 'a campaign that was not started dials nobody');
    assert.equal((await start({ step: 1 })).body.needs, 'second_confirm');
    await runNewsroomCallsOnce();
    assert.equal(dialed.length, count, 'nor after one confirmation');
    assert.equal((await start({ step: 2 })).body.status, 'running');
    await runNewsroomCallsOnce();
    await runNewsroomCallsOnce();
    assert.equal(dialed.length, count + 1, 'one at a time means one at a time');
    assert.equal(dialed.at(-1)!.AIAssistantId, 'assistant-2', 'Marcus places it');
    const running = (await listNewsroomCalls({ campaignId: made.body.campaignId })).find((entry) => entry.status === 'dialing')!;
    await report('status', { CallStatus: 'no-answer', CallDuration: '0' }, running.id);
    assert.equal((await callRow(running.id)).costCents, 0, 'no answer costs nothing');
    await runNewsroomCallsOnce();
    assert.equal(dialed.length, count + 2, 'then the next person');
    assert.equal((await send(`/campaigns/${made.body.campaignId}/pause`)).status, 200);
    const second = (await listNewsroomCalls({ campaignId: made.body.campaignId })).find((entry) => entry.status === 'dialing')!;
    await report('status', { CallStatus: 'completed', CallDuration: '61', AnsweredBy: 'machine' }, second.id);
    assert.equal((await callRow(second.id)).status, 'machine');
    await runNewsroomCallsOnce();
    assert.equal(dialed.length, count + 2, 'paused means nobody new');
    assert.equal((await start({})).body.status, 'running', 'resuming needs no second round of confirmations');
    const stopped = await send(`/campaigns/${made.body.campaignId}/stop`);
    assert.equal(stopped.body.notCalled, 1);
    await runNewsroomCallsOnce();
    assert.equal(dialed.length, count + 2, 'stopped means nobody new, for good');
    assert.equal((await start({})).status, 409, 'and it cannot be started again');
    console.log('  ok  a campaign runs in order, pauses, resumes and stops');

    // ── Limits ──────────────────────────────────────────────────────────────
    const queue = async (cap: number, atOnce: number) => {
      const created = await send('/campaigns', { ...pitch, name: 'Limits', people: [20, 21, 22].map((n) => ({ phone: phone(n), timezone, ok: true })), atOnce, capCents: cap });
      const at = `/campaigns/${created.body.campaignId}/start`;
      await send(at, { step: 1 });
      await send(at, { step: 2 });
      return String(created.body.campaignId);
    };
    const capped = await queue(100, 5);
    count = dialed.length;
    await send('/limits', { atOnce: 5, dayCents: 10_000 }, true, 'PATCH');
    await runNewsroomCallsOnce();
    assert.equal(dialed.length, count + 2, 'a $1 campaign fits two 35 cent calls, not three');
    const seen = await (await fetch(`${base}/newsroom/calls`)).json() as { campaigns: Array<{ id: string; status: string; statusNote: string }> };
    const mine = seen.campaigns.find((entry) => entry.id === capped)!;
    assert.equal(mine.status, 'paused');
    assert.match(mine.statusNote, /spending limit/);
    await send(`/campaigns/${capped}/stop`);
    // Two claims at the same moment for the last slot.
    await db.execute(sql`UPDATE newsroom_calls SET status = 'done' WHERE status IN ('dialing', 'talking')`);
    await send('/limits', { atOnce: 1 }, true, 'PATCH');
    const [okRow] = await db.select().from(newsroomCallOks).where(eq(newsroomCallOks.phoneE164, phone(1)));
    const twins = await db.insert(newsroomCalls).values([30, 31].map((n) => ({
      ...pitch, maxMinutes: 5, okId: okRow!.id, phoneE164: phone(n), sendJobId: 'none',
    }))).returning();
    const claims = await Promise.all(twins.map((twin) => claimNewsroomCall(twin.id)));
    assert.equal(claims.filter((claim) => claim.ok).length, 1, 'two at once cannot both take the last slot');
    await db.execute(sql`UPDATE newsroom_calls SET status = 'cancelled' WHERE status IN ('queued', 'dialing')`);
    console.log('  ok  spending and calls-at-once limits hold');

    // ── The record cannot be rewritten ──────────────────────────────────────
    await assert.rejects(() => db.execute(sql`DELETE FROM newsroom_call_oks WHERE id = ${ok!.id}`), 'an OK cannot be deleted');
    await assert.rejects(() => db.execute(sql`UPDATE newsroom_call_oks SET basis = 'written' WHERE id = ${ok!.id}`), 'or upgraded to a written one');
    console.log('  ok  recorded OKs cannot be changed');
    console.log('\nNewsroom call database checks passed. Nobody was dialed.');
  } finally {
    setNewsroomFetchForTests(null);
    server.close();
  }
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
