/**
 * Newsroom calls: who Marcus and Hank may call, what they have to say, and that
 * nothing gets round the send safeguard. Real rules, real safeguard, in-memory
 * store: no database, no provider, nobody dialed. The Postgres half is
 * verify-newsroom-calls-postgres.ts.
 * Run: pnpm --filter @workspace/core exec tsx scripts/verify-newsroom-calls.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NEWSROOM_CALLERS,
  NEWSROOM_CALL_KIND,
  NEWSROOM_CALL_TYPES,
  NEWSROOM_DEFAULT_VARIABLES,
  NEWSROOM_OK_VERSION,
  decideNewsroomCall,
  insideNewsroomHours,
  newsroomCallCents,
  newsroomCallRoom,
  newsroomCallVariables,
  newsroomGreeting,
  newsroomInstructions,
  newsroomOkWording,
  newsroomPerson,
  newsroomStatusFromProvider,
  parseNewsroomList,
  pitchAsksForMoney,
  spokenOptOut,
  timezonesForPhone,
  transcriptOptOut,
  type NewsroomCallOk,
  type NewsroomCallType,
  type NewsroomCallerId,
  type NewsroomOkBasis,
} from '../packages/core/src/newsroom-calls.ts';
import {
  MemorySendSafeguardStore,
  SendSafeguard,
  SendSafeguardError,
  hashOperatorSendCode,
  type CreateSendJobInput,
} from '../packages/core/src/send-safeguard.ts';

let failures = 0;
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.error(`  FAIL ${name}${detail === '' ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8');

/** Monday noon in Chicago. */
const NOW = new Date('2026-12-28T18:00:00.000Z');
const PERSON = '+17135550142';
const DAY = 86_400_000;

function okFor(phoneE164 = PERSON, basis: NewsroomOkBasis = 'gave_or_said', change: Partial<NewsroomCallOk> = {}): NewsroomCallOk {
  return {
    id: `ok-${phoneE164}`, phoneE164, basis, timezones: 'America/Chicago',
    wordingVersion: NEWSROOM_OK_VERSION, wordingText: newsroomOkWording(basis)!,
    grantedAt: new Date(NOW.getTime() - DAY), expiresAt: new Date(NOW.getTime() + 30 * DAY), revokedAt: null, ...change,
  };
}

function engine(...oks: NewsroomCallOk[]): { store: MemorySendSafeguardStore; safeguard: SendSafeguard } {
  const store = new MemorySendSafeguardStore();
  store.clock = new Date(NOW);
  for (const ok of oks) store.newsroomOks.set(ok.id, ok);
  return { store, safeguard: new SendSafeguard(store) };
}

const recipient = (phone = PERSON, okId: string | undefined = `ok-${phone}`, payload: Record<string, unknown> = {}): CreateSendJobInput['recipients'][number] =>
  ({ channel: 'phone', destination: phone, messageText: 'hello', payload: { kind: NEWSROOM_CALL_KIND, ...payload }, newsroomOkId: okId });

async function reasonOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'allowed';
  } catch (error) {
    return error instanceof SendSafeguardError ? error.reason : `crash: ${String(error)}`;
  }
}

/** One call, the way the Newsroom's Call button makes it. */
async function callNow(safeguard: SendSafeguard, callType: NewsroomCallType = 'news_alert', change: Partial<CreateSendJobInput> = {}): Promise<string> {
  return reasonOf(async () => {
    const { job } = await safeguard.createJob({
      caller: 'operator-dashboard', operatorDirect: true, newsroomCall: { callType }, createdBy: 'verify', recipients: [recipient()], ...change,
    });
    await safeguard.assertSendAllowed(job.id, PERSON, 'phone');
  });
}

async function main(): Promise<void> {
  console.log('── a person marked OK can be called, and nobody else ──');
  {
    check('a person marked OK can be called with no signed form', await callNow(engine(okFor()).safeguard) === 'allowed');
    check('with no OK on file, nothing dials', await callNow(engine().safeguard) === 'no_newsroom_ok');
    check('someone else\'s OK does not count', await callNow(engine(okFor('+17135550143')).safeguard, 'news_alert', {
      recipients: [recipient(PERSON, 'ok-+17135550143')],
    }) === 'no_newsroom_ok');
    check('an OK taken back stops the call', await callNow(engine(okFor(PERSON, 'gave_or_said', { revokedAt: NOW })).safeguard) === 'no_newsroom_ok');
    check('an old OK stops the call', await callNow(engine(okFor(PERSON, 'gave_or_said', { expiresAt: NOW })).safeguard) === 'no_newsroom_ok');
    check('an OK in unknown wording stops the call', await callNow(engine(okFor(PERSON, 'gave_or_said', { wordingText: 'whatever' })).safeguard) === 'no_newsroom_ok');
    const { store, safeguard } = engine(okFor());
    store.newsroomDials.push(...[1, 5, 29].map((days) => ({ destination: PERSON, at: new Date(NOW.getTime() - days * DAY) })));
    check('a fourth call in 30 days is refused', await callNow(safeguard) === 'no_newsroom_ok');
    store.newsroomDials.pop();
    check('a third one is fine', await callNow(safeguard) === 'allowed');
    const broken = engine(okFor());
    broken.store.newsroomCallOk = async () => { throw new Error('database down'); };
    check('if the OK cannot be checked, nothing dials', await callNow(broken.safeguard) === 'newsroom_ok_unavailable');
  }

  console.log('── asking for money needs a written OK ──');
  {
    check('a fundraising call on a spoken OK is refused', await callNow(engine(okFor()).safeguard, 'fundraising') === 'no_newsroom_ok');
    check('a fundraising call on a written OK goes through', await callNow(engine(okFor(PERSON, 'written')).safeguard, 'fundraising') === 'allowed');
    const { store, safeguard } = engine(okFor(PERSON, 'written'));
    store.clock = new Date('2026-12-27T18:00:00.000Z');
    check('but not on a Sunday', await callNow(safeguard, 'fundraising') === 'outside_calling_hours');
    check('a news alert that asks for money is caught', pitchAsksForMoney('news_alert', 'Please donate today'));
    check('a custom pitch that sells is caught', pitchAsksForMoney('custom', 'We have a special offer on the book'));
    check('plain news about a donation is not', !pitchAsksForMoney('news_alert', 'The sheriff took a $5,000 donation from a towing company.'));
    check('digging into who paid whom is not', !pitchAsksForMoney('investigative', 'Ask who donated to the campaign, and how much.'));
  }

  console.log('── hours ──');
  {
    const at = (time: string, callType: NewsroomCallType = 'news_alert', zones = 'America/Chicago'): boolean => insideNewsroomHours(zones, new Date(time), callType);
    check('8 AM is the first minute', at('2026-12-28T14:00:00Z') && !at('2026-12-28T13:59:00Z'));
    check('8 PM is too late', at('2026-12-29T01:59:00Z') && !at('2026-12-29T02:00:00Z'));
    check('an area code in two zones has to fit both', !at('2026-12-28T13:30:00Z', 'news_alert', 'America/New_York,America/Chicago'));
    check('an unknown zone is a no', !at('2026-12-28T18:00:00Z', 'news_alert', 'Mars/Base') && !at('2026-12-28T18:00:00Z', 'news_alert', ''));
    const { store, safeguard } = engine(okFor());
    store.clock = new Date('2026-12-28T09:00:00.000Z');
    const { job } = await safeguard.createJob({ caller: 'operator-dashboard', operatorDirect: true, newsroomCall: { callType: 'news_alert' }, createdBy: 'verify', recipients: [recipient()] });
    check('at 3 AM nothing dials', await reasonOf(() => safeguard.assertSendAllowed(job.id, PERSON, 'phone')) === 'outside_calling_hours');
    store.clock = new Date(NOW);
    check('and the same call can still go out at noon', await reasonOf(() => safeguard.assertSendAllowed(job.id, PERSON, 'phone')) === 'allowed');
  }

  console.log('── every other safeguard still stands ──');
  {
    const optedOut = engine(okFor());
    optedOut.store.suppressed.add(`all:${PERSON}`);
    check('do-not-contact beats an OK', await callNow(optedOut.safeguard) === 'suppressed');
    const off = engine(okFor());
    off.store.killSwitch = true;
    check('the kill switch beats an OK', await callNow(off.safeguard) === 'kill_switch');
    for (const caller of ['agent', 'tool', 'api-token', 'voice', 'chat', 'background-job'] as const) {
      check(`${caller} cannot line up a newsroom call`, await callNow(engine(okFor()).safeguard, 'news_alert', { caller, operatorDirect: false }) === 'newsroom_call_rejected');
    }
    check('it cannot double as an operator-led call', await callNow(engine(okFor()).safeguard, 'news_alert', { callLeg: 'operator_led' }) === 'newsroom_call_rejected');
    check('a made-up kind of call is refused', await callNow(engine(okFor()).safeguard, 'blast' as NewsroomCallType) === 'newsroom_call_rejected');
    check('a recipient without an OK id is refused', await callNow(engine(okFor()).safeguard, 'news_alert', { recipients: [{ ...recipient(), newsroomOkId: undefined }] }) === 'newsroom_call_rejected');
    check('a sales call cannot use this path', await callNow(engine(okFor()).safeguard, 'news_alert', { recipients: [recipient(PERSON, undefined, { kind: 'cartesia_call' })] }) === 'newsroom_call_rejected');
    check('a sales call with a forged newsroom mark still needs the signed form', await callNow(engine(okFor()).safeguard, 'news_alert', {
      newsroomCall: undefined,
      recipients: [recipient(PERSON, `ok-${PERSON}`, { kind: 'cartesia_call', newsroomCall: { callType: 'news_alert', okId: `ok-${PERSON}` } })],
    }) === 'no_ai_call_consent');

    const people = ['1', '2', '3', '4', '5'].map((last) => `+1713555014${last}`);
    const { store, safeguard } = engine(...people.map((phone) => okFor(phone)));
    const { job } = await safeguard.createJob({
      caller: 'operator-dashboard', fullAuto: true, campaignKey: 'newsroom-calls:test', newsroomCall: { callType: 'investigative' },
      createdBy: 'verify', recipients: people.map((phone) => recipient(phone)),
    });
    const first = (): Promise<string> => reasonOf(() => safeguard.assertSendAllowed(job.id, people[0]!, 'phone'));
    check('a campaign waits for the operator', await first() === 'awaiting_confirm');
    await safeguard.confirm(job.id, 'operator-dashboard', 1);
    await safeguard.confirm(job.id, 'operator-dashboard', 2);
    check('five people need the four-digit code too', await first() === 'awaiting_code');
    const code = await hashOperatorSendCode('4821');
    store.code = { ...store.code, codeHash: code.hash, salt: code.salt };
    await safeguard.submitCode(job.id, 'operator-dashboard', '4821');
    check('then the first call goes out', await first() === 'allowed');
    check('the same person is never dialed twice from it', await first() === 'already_sending');
    await safeguard.stopCampaign('newsroom-calls:test');
    check('Stop ends it for everyone left', await reasonOf(() => safeguard.assertSendAllowed(job.id, people[1]!, 'phone')) === 'stopped');
    const edited = await safeguard.createJob({ caller: 'operator-dashboard', newsroomCall: { callType: 'news_alert' }, createdBy: 'verify', recipients: [recipient()] });
    store.newsroomOks.set(`ok-${PERSON}`, okFor());
    await safeguard.revise(edited.job.id, 'agent', [{ channel: 'phone', destination: PERSON, messageText: 'something else', payload: { kind: NEWSROOM_CALL_KIND } }]);
    check('rewriting a staged call drops it back to the sales rules', await reasonOf(() => safeguard.assertSendAllowed(edited.job.id, PERSON, 'phone')) === 'no_ai_call_consent');
  }

  console.log('── what the caller says ──');
  for (const caller of Object.keys(NEWSROOM_CALLERS) as NewsroomCallerId[]) {
    const { name } = NEWSROOM_CALLERS[caller];
    const greeting = newsroomGreeting(caller);
    const rules = newsroomInstructions(caller);
    check(`${name} opens with the name, AI, the outlet and the recording`, greeting.startsWith(`Hi, this is ${name}, an AI `) && greeting.includes('We The People News') && greeting.includes('recorded line'));
    check(`${name} never claims to be human`, rules.includes('Never say or hint that you are human'));
    check(`${name} honors stop, voicemail, recording and emergency lines`, ['we will not call you again', 'do_not_call', 'voicemail', 'do not want to be recorded', '911'].every((part) => rules.includes(part)));
    const used = new Set([...`${greeting}\n${rules}`.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]!));
    check(`${name}'s blanks all have a safe filling`, [...used].every((key) => key in NEWSROOM_DEFAULT_VARIABLES), [...used]);
  }
  {
    const variables = newsroomCallVariables({ id: 'c1', callType: 'news_alert', personName: 'Pat', opening: 'Hello {{call_brief}}', brief: 'News.', callbackNumber: '+17135550100' });
    check('a pitch cannot smuggle in a blank of its own', !variables.call_opening.includes('{{'));
    check('a news call is told not to ask for money', /Do not ask for money/.test(variables.call_money_rule));
    check('the callback number is spoken digit by digit', variables.call_back_number === '7 1 3, 5 5 5, 0 1 0 0', variables.call_back_number);
    check('a call whose brief never arrived apologizes and ends', /mistake/.test(NEWSROOM_DEFAULT_VARIABLES.call_opening) && /hang up now/.test(NEWSROOM_DEFAULT_VARIABLES.call_brief));
  }

  console.log('── stop means stop ──');
  for (const words of ['Stop calling me.', 'please don\'t call me again', 'Do not call this number', 'take me off your list', 'Take my name off that', 'stop', 'remove me', 'lose my number', 'Never call here again']) {
    check(`"${words}" is an opt-out`, spokenOptOut(words) !== null);
  }
  for (const words of ['The deputies would not stop', 'They never call people back', 'Stop by the courthouse and ask', 'He said do not contact the mayor']) {
    check(`"${words}" is not`, spokenOptOut(words) === null);
  }
  check('only the person can opt out, not our own caller', transcriptOptOut([{ who: 'caller', text: 'We will stop calling me' }, { who: 'person', text: 'Thanks' }]) === null);

  console.log('── lists ──');
  {
    const rows = parseNewsroomList('Name,Phone,OK\n"Example, Pat",(713) 555-0142,yes\nLee Sample,713-555-0143,\nPat Again,7135550142,yes\nBad Row,555,yes\n');
    check('reads names with commas, numbers and the OK mark', rows[0]?.person?.phoneE164 === PERSON && rows[0].person.name === 'Example, Pat' && rows[0].ok);
    check('no mark means not OK', rows[1]?.person !== null && rows[1]?.ok === false);
    check('a repeated number is left out', rows[2]?.person === null && Boolean(rows[2]?.problem));
    check('a broken number is left out', rows[3]?.person === null && Boolean(rows[3]?.problem));
    const plainRows = parseNewsroomList('Pat Example, 713-555-0142, ok\n205-555-0100');
    check('works without a header', plainRows[0]?.person?.name === 'Pat Example' && plainRows[0].ok && plainRows[1]?.person?.name === null && !plainRows[1]?.ok);
    check('area codes give time zones', timezonesForPhone('+18505550100') === 'America/New_York,America/Chicago' && timezonesForPhone('+18085550100') === 'Pacific/Honolulu');
    check('a number with no known zone asks for one', typeof newsroomPerson({ phone: '+18005550100' }) === 'string' && typeof newsroomPerson({ phone: '8765550100', timezone: 'America/New_York' }) !== 'string');
    check('pay-per-call numbers are refused', typeof newsroomPerson({ phone: '9005550100', timezone: 'America/New_York' }) === 'string');
  }

  console.log('── money and limits ──');
  {
    check('billed by the whole minute, nothing for no answer', newsroomCallCents(0) === 0 && newsroomCallCents(1) === 7 && newsroomCallCents(61) === 14);
    const base = { active: 0, atOnce: 2, dayCents: 0, dayCap: 1000, campaignCents: 0, campaignCap: 500, nextCents: 35 };
    const refused = (change: Partial<typeof base>): string => { const room = newsroomCallRoom({ ...base, ...change }); return room.ok ? 'room' : room.reason; };
    check('there is room to start with', refused({}) === 'room');
    check('not past the calls-at-once limit', refused({ active: 2 }) === 'at_once');
    check('not past the daily limit, longest call included', refused({ dayCents: 966 }) === 'day_cap' && refused({ dayCents: 965 }) === 'room');
    check('not past the campaign limit', refused({ campaignCents: 470 }) === 'campaign_cap');
    check('statuses from Telnyx map to ours', newsroomStatusFromProvider('completed', null) === 'done' && newsroomStatusFromProvider('busy', null) === 'no_answer' && newsroomStatusFromProvider('answered', 'machine') === 'machine' && newsroomStatusFromProvider('analyzed', null) === null);
    process.env.APEX_OWNER_NUMBERS = '+17135550199';
    const mine = decideNewsroomCall({ destination: '+17135550199', callType: 'news_alert', ok: okFor('+17135550199'), recentCalls: 9, now: new Date('2026-12-28T09:00:00Z') });
    check('the operator can practice on their own phone at any hour', mine.ok);
    check('but still only after a tap', !decideNewsroomCall({ destination: '+17135550199', callType: 'news_alert', ok: null, recentCalls: 0, now: NOW }).ok);
  }

  console.log('── wiring ──');
  {
    const routes = read('packages/api-server/src/routes/newsroom-calls.ts');
    const unguarded = [...routes.matchAll(/router\.(post|patch|put|delete)\('([^']+)', (\w+)\(/g)].filter((match) => match[3] !== 'operatorOnly' && match[3] !== 'hook' && match[2] !== '/list').map((match) => match[2]);
    check('every step that can lead to a call needs the operator session', unguarded.length === 0, unguarded);
    const index = read('packages/api-server/src/index.ts');
    check('reports from Telnyx are mounted before the admin check, the calls after it', index.indexOf("'/api/newsroom-calls'") < index.indexOf("app.use('/api', requireAdminAuth)") && index.indexOf("'/api/newsroom/calls', requireOwnerPrivate") > index.indexOf("app.use('/api', requireAdminAuth)"));
    const dialer = read('packages/api-server/src/newsroom-caller.ts');
    check('the dialer asks the safeguard before Telnyx', dialer.indexOf('await assertSendAllowed(') > 0 && dialer.indexOf('await assertSendAllowed(') < dialer.indexOf('/texml/ai_calls/'));
    check('there is one place that dials', (dialer.match(/\/texml\/ai_calls\//g) ?? []).length === 1);
    check('no phone numbers in the new files', ![routes, dialer, read('packages/core/src/newsroom-calls.ts'), read('packages/core/src/newsroom-calls-store.ts')].some((source) => /\+1[2-9]\d{9}/.test(source.replace(/\+1555\d{7}/g, ''))));
    check('every kind of call has a tap wording', (Object.keys(NEWSROOM_CALL_TYPES) as NewsroomCallType[]).every((type) => Boolean(newsroomOkWording(NEWSROOM_CALL_TYPES[type].needsWrittenOk ? 'written' : 'gave_or_said'))));
  }

  if (failures > 0) {
    console.error(`\n${failures} newsroom call check(s) failed.`);
    process.exit(1);
  }
  console.log('\nNewsroom call checks passed.');
}

void main();
