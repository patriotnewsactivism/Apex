/**
 * An AI sales call goes out only to a number whose owner signed the agreement.
 * Real form rules, real send safeguard, in-memory store: no database, no
 * provider, nothing sent. The Postgres half is verify-ai-call-consent-postgres.ts.
 * Run: pnpm --filter @workspace/core exec tsx scripts/verify-ai-call-consent.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  aiCallOpening,
  callFormUrl,
  campaignLabel,
  consentLifetimeDays,
  consentSellerName,
  consentSource,
  currentAiCallDisclosure,
  decideAiCallConsent,
  isOwnerPhone,
  normalizeNanpPhone,
  readEmailLink,
  sellerLegalName,
  signEmailLink,
  unsubscribeUrl,
  validateAiCallConsentForm,
  withAiCallOpening,
  withAiCallRules,
  type AiCallConsentRecord,
} from '../packages/core/src/ai-call-consent.ts';
import { appendComplianceFooter, emailReputationStop, unsubscribeHeaders } from '../packages/core/src/outbound-policy.ts';
import { AI_CALL_OPT_IN, listSalesPlaybooks, renderPlaybookTemplate } from '../packages/core/src/sales-playbooks.ts';
import {
  MemorySendSafeguardStore,
  SendSafeguard,
  SendSafeguardError,
  type CreateSendJobInput,
} from '../packages/core/src/send-safeguard.ts';
import { signedAgreement } from './ai-call-consent-fixture.ts';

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

const NOW = new Date('2026-12-28T18:00:00.000Z');
const LEAD = '+17135550142';

function engine(): { store: MemorySendSafeguardStore; safeguard: SendSafeguard } {
  const store = new MemorySendSafeguardStore();
  store.clock = new Date(NOW);
  return { store, safeguard: new SendSafeguard(store) };
}

/** Queue a call, confirm it twice as the operator, then ask to dial. */
async function tryCall(
  safeguard: SendSafeguard,
  job: Partial<CreateSendJobInput> = {},
  to = LEAD,
  payload: Record<string, unknown> = { kind: 'cartesia_call' },
): Promise<{ outcome: string; jobId: string }> {
  const created = await safeguard.createJob({
    caller: 'operator-dashboard',
    createdBy: 'verify',
    fullAuto: true,
    ...job,
    recipients: [{ channel: 'phone', destination: to, messageText: 'hello', payload }],
  });
  const jobId = created.job.id;
  if (!job.operatorDirect) {
    await safeguard.confirm(jobId, 'operator-dashboard', 1);
    await safeguard.confirm(jobId, 'operator-dashboard', 2);
  }
  try {
    const cleared = await safeguard.assertSendAllowed(jobId, to, 'phone');
    return { outcome: cleared.status, jobId };
  } catch (error) {
    return { outcome: error instanceof SendSafeguardError ? error.reason : `crash: ${String(error)}`, jobId };
  }
}

async function main(): Promise<void> {
  console.log('── no agreement, no call ──');
  {
    const { store, safeguard } = engine();
    const none = await tryCall(safeguard);
    check('a fully confirmed AI call with no agreement on file is refused', none.outcome === 'no_ai_call_consent', none);
    const { recipients } = await safeguard.describe(none.jobId);
    check('the refused call is marked blocked, so releasing it again cannot dial', recipients[0]?.status === 'blocked');
    check('the refusal is written to the audit log', store.events.some((event) => event.detail.result === 'blocked' && event.detail.reason === 'no_ai_call_consent'));

    const direct = await tryCall(safeguard, { operatorDirect: true });
    check('starting it as an operator-direct call does not get round it', direct.outcome === 'no_ai_call_consent', direct);

    const forged = await tryCall(safeguard, {}, LEAD, { kind: 'cartesia_call', callLeg: 'operator_led', operatorRehearsal: true });
    check('a caller cannot mark its own call as operator-led in the payload', forged.outcome === 'no_ai_call_consent', forged);

    store.aiCallConsents.set('+17135550143', signedAgreement('+17135550143', NOW));
    const neighbor = await tryCall(safeguard);
    check('an agreement for another number does not cover this one', neighbor.outcome === 'no_ai_call_consent', neighbor);

    store.aiCallConsents.set(LEAD, signedAgreement(LEAD, NOW));
    const signed = await tryCall(safeguard);
    check('the same call goes through once the person has signed', signed.outcome === 'sending', signed);
  }

  console.log('── an agreement has to be good, not just present ──');
  {
    const cases: Array<[string, Partial<AiCallConsentRecord>, string]> = [
      ['taken back', { revokedAt: NOW }, 'no_ai_call_consent'],
      ['expired', { expiresAt: NOW }, 'no_ai_call_consent'],
      ['dated in the future', { grantedAt: new Date(NOW.getTime() + 60_000) }, 'no_ai_call_consent'],
      ['unsigned', { signature: '  ' }, 'no_ai_call_consent'],
      ['made with another business', { sellerName: 'Someone Else LLC' }, 'no_ai_call_consent'],
      ['reworded after signing', { disclosureText: 'I agree to anything.' }, 'no_ai_call_consent'],
      ['in wording we never used', { disclosureVersion: '1999-01-01' }, 'no_ai_call_consent'],
      ['with a wording version that is an object property name', { disclosureVersion: 'constructor' }, 'no_ai_call_consent'],
      ['with no usable time zone', { timezone: 'Nowhere/Land' }, 'outside_calling_hours'],
      ['at 3 AM where they are', { timezone: 'Etc/GMT-9' }, 'outside_calling_hours'],
    ];
    for (const [name, change, expected] of cases) {
      const { store, safeguard } = engine();
      store.aiCallConsents.set(LEAD, signedAgreement(LEAD, NOW, change));
      const result = await tryCall(safeguard);
      check(`refused when the agreement is ${name}`, result.outcome === expected, result);
    }
    const early = engine();
    early.store.aiCallConsents.set(LEAD, signedAgreement(LEAD, NOW, { timezone: 'Etc/GMT-9' }));
    const { jobId } = await tryCall(early.safeguard);
    early.store.aiCallConsents.set(LEAD, signedAgreement(LEAD, NOW));
    const later = await early.safeguard.assertSendAllowed(jobId, LEAD, 'phone').catch((error: SendSafeguardError) => error.reason);
    check('a call held for the hour can still go out in the daytime', typeof later === 'object' && later.status === 'sending', later);
  }

  console.log('── when the check itself fails, the answer is no ──');
  {
    const broken = engine();
    broken.store.aiCallConsent = async () => { throw new Error('database down'); };
    check('refused when the agreement cannot be looked up', (await tryCall(broken.safeguard)).outcome === 'no_ai_call_consent');
    const missing = engine();
    (missing.store as { aiCallConsent?: unknown }).aiCallConsent = undefined;
    check('refused when the store cannot look agreements up at all', (await tryCall(missing.safeguard)).outcome === 'no_ai_call_consent');
    const optedOut = engine();
    optedOut.store.aiCallConsents.set(LEAD, signedAgreement(LEAD, NOW));
    optedOut.store.suppressed.add(`all:${LEAD}`);
    check('a do-not-contact request beats a signed agreement', (await tryCall(optedOut.safeguard)).outcome === 'suppressed');
  }

  console.log('── calls this does not cover ──');
  {
    const { store, safeguard } = engine();
    check('a call the operator places and talks on needs no AI agreement', (await tryCall(safeguard, { callLeg: 'operator_led' })).outcome === 'sending');
    const revised = await safeguard.createJob({
      caller: 'operator-dashboard', createdBy: 'verify', fullAuto: true, callLeg: 'operator_led',
      recipients: [{ channel: 'phone', destination: LEAD, messageText: 'one' }],
    });
    await safeguard.revise(revised.job.id, 'tool', [{ channel: 'phone', destination: LEAD, messageText: 'two', payload: { callLeg: 'operator_led' } }]);
    await safeguard.confirm(revised.job.id, 'operator-dashboard', 1);
    await safeguard.confirm(revised.job.id, 'operator-dashboard', 2);
    const reason = await safeguard.assertSendAllowed(revised.job.id, LEAD, 'phone').then(() => 'sent', (error: SendSafeguardError) => error.reason);
    check('editing an operator-led call turns it back into one that needs an agreement', reason === 'no_ai_call_consent', reason);
    store.rehearsal = { phone: '+17135550177', email: null };
    check('a practice call to the saved rehearsal phone still works', (await tryCall(safeguard, {}, '+17135550177')).outcome === 'sending');
    const before = process.env.APEX_OWNER_NUMBERS;
    process.env.APEX_OWNER_NUMBERS = '+17135550188';
    check('the owner line is recognized from the setting', isOwnerPhone('(713) 555-0188') && !isOwnerPhone(LEAD) && !isOwnerPhone(''));
    if (before === undefined) delete process.env.APEX_OWNER_NUMBERS; else process.env.APEX_OWNER_NUMBERS = before;
  }

  console.log('── the form ──');
  {
    const named = { APEX_SELLER_LEGAL_NAME: 'Example Holdings LLC' };
    check('no business is named until its registered name is set', sellerLegalName({}) === null && sellerLegalName({ APEX_SELLER_LEGAL_NAME: '  ' }) === null && consentSellerName({}) === 'BuildMyBot' && !/, from /.test(aiCallOpening({})));
    check('the registered name goes in the agreement and the opening', consentSellerName(named) === 'BuildMyBot (Example Holdings LLC)' && /for BuildMyBot, from Example Holdings LLC\. /.test(aiCallOpening(named)));
    check('the agreement names the registered business', /BuildMyBot \(Example Holdings LLC\)/.test(currentAiCallDisclosure(named).text), currentAiCallDisclosure(named).text);
    const wording = currentAiCallDisclosure();
    const good = {
      full_name: 'Pat Example', signature: 'pat example', business_name: 'Example Plumbing', email: 'Pat@Example.com',
      phone: '(713) 555-0142', timezone: 'America/Chicago', agree: 'yes', wording: wording.sha256, src: 'email', c: 'fall-1',
    };
    const ok = validateAiCallConsentForm(good);
    check('a complete, signed form is accepted', ok.ok && ok.form.phoneE164 === LEAD && ok.form.email === 'pat@example.com' && ok.form.source === 'email' && ok.form.campaign === 'fall-1', ok);
    check('email is not opted in unless they ask for it', ok.ok && ok.form.emailOptIn === false);
    const bad = (change: Record<string, unknown>, field: string): boolean => {
      const result = validateAiCallConsentForm({ ...good, ...change });
      return !result.ok && !result.spam && Boolean(result.errors[field]);
    };
    check('an unticked box is not agreement', bad({ agree: undefined }, 'agree') && bad({ agree: 'on' }, 'agree') && bad({ agree: ['yes'] }, 'agree'));
    check('a missing or different signature is not agreement', bad({ signature: '' }, 'signature') && bad({ signature: 'Someone Else' }, 'signature'));
    check('wording they did not see is not agreement', bad({ wording: 'f'.repeat(64) }, 'agree'));
    check('a bad phone, email or time zone is refused', bad({ phone: '555-0142' }, 'phone') && bad({ phone: '+44 20 7946 0958' }, 'phone') && bad({ email: 'nope' }, 'email') && bad({ timezone: 'Mars/Base' }, 'timezone'));
    const spam = validateAiCallConsentForm({ ...good, website_url: 'http://spam.test' });
    check('a filled trap field is treated as spam', !spam.ok && spam.spam);
    check('only full US-style numbers count', normalizeNanpPhone('1 713 555 0142') === LEAD && normalizeNanpPhone('713555014') === null && normalizeNanpPhone('call 713 555 0142') === null && normalizeNanpPhone('0135550142') === null);
    const text = wording.text;
    for (const [what, pattern] of [
      ['names the seller', /BuildMyBot/],
      ['says the calls sell something', /sell them to me/],
      ['says the voice may be AI, artificial or prerecorded', /artificial voice made by AI, a prerecorded voice/],
      ['says dialing may be automatic', /dials automatically/],
      ['ties the agreement to the number entered', /phone number I entered on this form/],
      ['says agreeing is not required to buy', /do not have to agree to these calls to buy anything/],
      ['says how to stop', /saying "stop" on a call or by entering my number at https:\/\/\S+\/stop/],
      ['says calls may be recorded', /recorded and transcribed/],
    ] as const) check(`the wording ${what}`, pattern.test(text), text);
    check('agreements last 90 days unless set, and never over a year', consentLifetimeDays({}) === 90 && consentLifetimeDays({ APEX_AI_CALL_CONSENT_DAYS: '30' }) === 30 && consentLifetimeDays({ APEX_AI_CALL_CONSENT_DAYS: '9999' }) === 365 && consentLifetimeDays({ APEX_AI_CALL_CONSENT_DAYS: '0' }) === 90);
    const record = signedAgreement(LEAD, NOW);
    check('changing the seller name makes old agreements unusable', !decideAiCallConsent(LEAD, record, NOW, { APEX_SELLER_LEGAL_NAME: 'New Name LLC' }).ok);
  }

  console.log('── what the call says ──');
  {
    const opening = aiCallOpening();
    check('the first words say it is an AI, who is calling, and how to stop', /AI assistant/.test(opening) && /BuildMyBot/.test(opening) && /Say "stop"/.test(opening));
    check('the opening is added once', withAiCallOpening(withAiCallOpening('Hi there.')) === `${opening} Hi there.`);
    const once = withAiCallRules('You are Don, a sales rep.', '+18325550100');
    check('the rules come before any campaign prompt and are added once', once.startsWith('CALL RULES') && withAiCallRules(once, '+18325550100') === once);
    check('the rules bar posing as a person', /Never say or hint that you are a person/.test(once));
    const client = read('packages/core/src/cartesia-sales-client.ts');
    check('the calling client adds both to every call that is not the operator practicing',
      client.includes('withAiCallOpening(input.firstMessage)') && client.includes('withAiCallRules(input.assistantPrompt') && client.indexOf('withAiCallOpening(input.firstMessage)') < client.indexOf('await assertSendAllowed('));
    check('the shared sales agent opens with that line when the rules are present', /CALLS WITH CALL RULES:[^\n]*\{\{campaign_first_message\}\}/.test(read('packages/api-server/src/cartesia-sales-reconciler.ts')));
  }

  console.log('── the emails ──');
  {
    check('the intro playbook is still first, so existing screens do not change', listSalesPlaybooks()[0]?.id === 'buildmybot-intro');
    for (const [name, email] of [['first', AI_CALL_OPT_IN.openEmail], ['second', AI_CALL_OPT_IN.followUpEmail]] as const) {
      check(`the ${name} email links the form, says it is a sales email, and promises no call without the form`,
        email.html.includes('{{callFormLink}}') && email.text.includes('{{callFormLink}}') && /sales email from BuildMyBot/.test(email.text) && /(No form, no call|we will not call)/.test(email.text));
    }
    const call = renderPlaybookTemplate(AI_CALL_OPT_IN.call.assistantPrompt, { buyerName: 'Pat', companyName: 'Example Plumbing' });
    check('the call prompt needs only what the form collects', call.missing.length === 0 && renderPlaybookTemplate(AI_CALL_OPT_IN.call.firstMessage, { buyerName: 'Pat', companyName: 'Example Plumbing' }).missing.length === 0, call.missing);
    const env = { APEX_LINK_SIGNING_SECRET: 'x'.repeat(32), APEX_PUBLIC_SITE_URL: 'https://example.test' };
    const token = signEmailLink('unsubscribe', 'send-1', env);
    check('an unsubscribe link reads back to its email', readEmailLink('unsubscribe', token, env) === 'send-1');
    check('a changed, reused or unsigned link does not', readEmailLink('unsubscribe', `${token}x`, env) === null && readEmailLink('form', token, env) === null && readEmailLink('unsubscribe', token, { ...env, APEX_LINK_SIGNING_SECRET: 'y'.repeat(32) }) === null && signEmailLink('form', 'send-1', {}) === null && readEmailLink('form', 'c2VuZC0x.', env) === null);
    const url = unsubscribeUrl('send-1', env)!;
    const headers = unsubscribeHeaders(url, 'stop@example.test');
    check('mail apps get a one-click unsubscribe', headers['List-Unsubscribe'] === `<${url}>, <mailto:stop@example.test?subject=Unsubscribe>` && headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click', headers);
    check('one-click is not claimed without a link', !('List-Unsubscribe-Post' in unsubscribeHeaders(null, 'stop@example.test')) && Object.keys(unsubscribeHeaders(null, null)).length === 0);
    check('the footer carries the postal address and the link', (() => { const f = appendComplianceFooter('<p>x</p>', 'x', '1 Test St', null, url); return f.html.includes(url) && f.text.includes(url) && f.text.includes('1 Test St'); })());
    check('the form link works with no secret set', callFormUrl('send-1', { APEX_PUBLIC_SITE_URL: 'https://example.test' }) === 'https://example.test/call-me?src=email');
    check('sending stops on bounces and complaints', emailReputationStop({ sent: 100, bounced: 5, complained: 0 }) !== null && emailReputationStop({ sent: 1000, bounced: 0, complained: 2 }) !== null);
    check('a clean run carries on', emailReputationStop({ sent: 0, bounced: 0, complained: 0 }) === null && emailReputationStop({ sent: 1000, bounced: 10, complained: 0 }) === null && emailReputationStop({ sent: 40, bounced: 2, complained: 1 }) === null);
    const delivery = read('packages/core/src/email-delivery.ts');
    check('live email without a working unsubscribe is refused before Resend is called', delivery.includes('Live email needs a working unsubscribe') && delivery.indexOf('Live email needs a working unsubscribe') < delivery.indexOf('await postResendEmail('));
  }

  console.log('── wiring ──');
  {
    const bridge = read('packages/api-server/src/routes/call-bridge.ts');
    const aiFirst = bridge.slice(bridge.indexOf('export async function startAiFirstSession'), bridge.indexOf('export async function joinBridgeSession'));
    check('the AI-first call is not marked as operator-led', aiFirst.includes("role: 'customer'") && !aiFirst.includes('operatorLed'));
    check('only the two calls made after the operator answers are operator-led', (bridge.match(/operatorLed: true/g) ?? []).length === 2);
    check('the compliance guard asks for the agreement before the evaluator', (() => { const g = read('packages/core/src/outbound-compliance-guard.ts'); return g.indexOf('checkAiCallConsent(destination)') > 0 && g.indexOf('checkAiCallConsent(destination)') < g.indexOf('await evaluateOutboundAction('); })());
    check('the live store looks agreements up in the database', read('packages/core/src/send-safeguard-store.ts').includes('loadAiCallConsent(destination)'));
    const index = read('packages/api-server/src/index.ts');
    check('the form is public and the agreement list is not', index.indexOf('app.use(createAiCallConsentPublicRouter())') < index.indexOf("app.use('/api', requireAdminAuth)") && index.indexOf("createAiCallConsentAdminRouter())") > index.indexOf("app.use('/api', requireAdminAuth)"));
    const routes = read('packages/api-server/src/routes/ai-call-consent.ts');
    check('the form is closed until the registered name is set', (routes.match(/if \(!sellerLegalName\(\)\) return closed\(res\);/g) ?? []).length === 2);
    check('the form never ticks a box for anyone', !/type="checkbox"[^>]*\schecked/.test(routes));
    const spot = read('docs/ai-call-signup-spot.html');
    const links = [...spot.matchAll(/href="([^"]+)"/g)].map((match) => new URL(match[1]!.replace(/&amp;/g, '&')));
    check('every sign-up spot links to the form with a label the form keeps', links.length === 3 && links.every((url) => url.origin === 'https://apexwork.org' && url.pathname === '/call-me' && consentSource(url.searchParams.get('src')) === 'web' && campaignLabel(url.searchParams.get('c')) === url.searchParams.get('c')), links.map(String));
    check('a sign-up spot collects nothing itself', !/<(form|input|script)\b/i.test(spot));
    check('lining up calls from the form is off unless set', routes.includes("process.env.APEX_OPTIN_STAGE_CALLS === 'true'"));
  }

  if (failures > 0) {
    console.error(`\n${failures} AI call consent check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll AI call consent checks passed.');
}

void main();
