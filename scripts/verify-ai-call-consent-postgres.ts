/**
 * The signed form to the blocked or allowed call, end to end, against a
 * disposable local PostgreSQL named apex_crm_verify. Nothing is sent and no
 * provider is called: the last step here is the send safeguard's answer.
 * Run: pnpm --filter @workspace/api-server exec tsx scripts/verify-ai-call-consent-postgres.ts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';

const target = process.env.CRM_TEST_DATABASE_URL;

function assertLocalTestDatabase(value: string): void {
  const url = new URL(value);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname) || !url.pathname.startsWith('/apex_crm_verify')) {
    throw new Error('Refusing a non-local or non-test database. Use apex_crm_verify on localhost.');
  }
}

const run = String(Date.now()).slice(-4);
/** Made-up numbers, one per area code, different on every run. */
const phoneIn = (area: number): string => `+1${area}556${run}`;

async function main(): Promise<void> {
  if (!target) {
    if (process.env.CI) throw new Error('CI must set CRM_TEST_DATABASE_URL');
    console.log('Skipped. Set CRM_TEST_DATABASE_URL to run the AI call consent database checks.');
    return;
  }
  assertLocalTestDatabase(target);
  process.env.DATABASE_URL = target;
  process.env.NODE_ENV = 'test';
  process.env.APEX_LINK_SIGNING_SECRET = crypto.randomBytes(32).toString('hex');
  delete process.env.APEX_OPTIN_STAGE_CALLS;

  const { db, migrate, aiCallConsents, consentRecords, contacts, emailSends, sendJobs, suppressions } = await import('../lib/db/src/index.js');
  const { and, eq, sql } = await import('../lib/db/node_modules/drizzle-orm/index.js');
  const {
    OPERATOR_ACTOR,
    SendSafeguardError,
    assertOutboundAllowed,
    currentAiCallDisclosure,
    getSendSafeguard,
    recordAiCallConsent,
    setDoNotContact,
    stageConsentedCall,
    unsubscribeUrl,
  } = await import('../packages/core/src/index.js');
  const { signedForm } = await import('./ai-call-consent-fixture.js');
  const { createAiCallConsentPublicRouter } = await import('../packages/api-server/src/routes/ai-call-consent.js');
  const { default: express } = await import('../packages/api-server/node_modules/express/index.js');

  await migrate();
  await migrate(); // boot runs it every time

  const app = express();
  app.use(createAiCallConsentPublicRouter());
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((done) => server.once('listening', () => done()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, fields: Record<string, string>) =>
    fetch(`${base}${path}`, { method: 'POST', body: new URLSearchParams(fields) });

  const engine = await getSendSafeguard();
  /** Queue an AI call, confirm it twice, and ask to dial. */
  const tryCall = async (destination: string): Promise<string> => {
    const { job } = await engine.createJob({
      caller: 'tool',
      createdBy: 'verify-ai-call-consent',
      fullAuto: true,
      recipients: [{ channel: 'phone', destination, messageText: 'hello', payload: { kind: 'cartesia_call' } }],
    });
    await engine.setFullAuto(job.id, 'operator-dashboard', true);
    await engine.confirm(job.id, 'operator-dashboard', 1);
    await engine.confirm(job.id, 'operator-dashboard', 2);
    try {
      return (await engine.assertSendAllowed(job.id, destination, 'phone')).status;
    } catch (error) {
      return error instanceof SendSafeguardError ? error.reason : String(error);
    }
  };
  const consentsFor = (phone: string) => db.select().from(aiCallConsents).where(eq(aiCallConsents.phoneE164, phone));

  try {
    // ── No agreement, no call ───────────────────────────────────────────────
    const stranger = phoneIn(205);
    assert.equal(await tryCall(stranger), 'no_ai_call_consent', 'a confirmed AI call with no agreement is refused');
    await assert.rejects(() => assertOutboundAllowed({ channel: 'phone', destination: stranger }), /No signed agreement/, 'the compliance guard refuses it too');
    await assert.rejects(() => assertOutboundAllowed({ channel: 'email', destination: `cold-${run}@example.com` }), /Compliance denied email/, 'cold email is still refused');
    console.log('  ok  no agreement: call refused');

    // ── The form ────────────────────────────────────────────────────────────
    const visitor = phoneIn(206);
    delete process.env.APEX_SELLER_LEGAL_NAME;
    const closedForm = await fetch(`${base}/call-me`);
    const closedHtml = await closedForm.text();
    assert.ok(closedForm.status === 503 && closedHtml.includes('Not open yet') && !closedHtml.includes('<form'), 'the form is closed until a registered name is set');
    const closedWording = currentAiCallDisclosure();
    assert.equal((await post('/call-me', {
      full_name: 'Pat Example', signature: 'Pat Example', business_name: 'Example Plumbing', email: `form-${run}@example.com`,
      phone: visitor, timezone: 'America/Chicago', wording: closedWording.sha256, src: 'ad', c: 'spring', agree: 'yes',
    })).status, 503, 'a complete form is refused while closed');
    assert.equal((await consentsFor(visitor)).length, 0, 'a closed form records nothing');
    process.env.APEX_SELLER_LEGAL_NAME = 'Example Holdings LLC';
    const wording = currentAiCallDisclosure();
    const formHtml = await (await fetch(`${base}/call-me?src=ad&c=spring"><script>`)).text();
    assert.ok(formHtml.includes(wording.sha256) && formHtml.includes('type="checkbox" name="agree"'), 'the form shows the current wording');
    assert.ok(!formHtml.includes('<script>'), 'link text cannot inject markup');
    const fields = {
      full_name: 'Pat <b>Example</b>', signature: 'Pat <b>Example</b>', business_name: 'Example Plumbing', email: `form-${run}@example.com`,
      phone: visitor, timezone: 'America/Chicago', wording: wording.sha256, src: 'ad', c: 'spring',
    };
    const unticked = await post('/call-me', fields);
    const untickedHtml = await unticked.text();
    assert.equal(unticked.status, 400);
    assert.ok(untickedHtml.includes('Tick the box') && !untickedHtml.includes('<b>Example'), 'errors come back with the typed text escaped');
    assert.equal((await consentsFor(visitor)).length, 0, 'an unticked form records nothing');
    const jobsBefore = (await db.select({ id: sendJobs.id }).from(sendJobs)).length;
    assert.equal((await post('/call-me', { ...fields, agree: 'yes' })).status, 200);
    const [row] = await consentsFor(visitor);
    assert.ok(row, 'a signed form is recorded');
    assert.equal(row.disclosureText, wording.text, 'with the exact wording shown');
    assert.equal(row.signature, 'Pat <b>Example</b>');
    assert.equal(row.source, 'ad');
    assert.equal(row.campaign, 'spring');
    assert.ok(row.ipAddress, 'with where it came from');
    assert.equal((await db.select({ id: sendJobs.id }).from(sendJobs)).length, jobsBefore, 'signing lines up no call while that is switched off');
    const granted = await db.select().from(consentRecords).where(eq(consentRecords.contactId, row.contactId));
    assert.deepEqual(granted.map((entry) => `${entry.channel}:${entry.status}`), ['phone:granted'], 'phone only: email was not ticked');
    console.log('  ok  the form records the signed wording, and nothing without the tick');

    // ── The record cannot be rewritten ──────────────────────────────────────
    const refused = async (query: ReturnType<typeof sql>, what: string) => assert.rejects(() => db.execute(query), undefined, what);
    await refused(sql`DELETE FROM ai_call_consents WHERE id = ${row.id}`, 'an agreement cannot be deleted');
    await refused(sql`UPDATE ai_call_consents SET phone_e164 = ${stranger} WHERE id = ${row.id}`, 'or moved to another number');
    await refused(sql`UPDATE ai_call_consents SET expires_at = now() + interval '9 years' WHERE id = ${row.id}`, 'or extended');
    console.log('  ok  a signed agreement cannot be deleted, moved or extended');

    // ── A good agreement clears the call ────────────────────────────────────
    const now = new Date();
    const signer = phoneIn(207);
    const signed = await recordAiCallConsent({ form: signedForm(signer, now, { emailOptIn: true }), pageUrl: 'https://example.test/call-me' });
    assert.equal(await tryCall(signer), 'sending', 'the same call goes through for someone who signed');
    assert.deepEqual(await assertOutboundAllowed({ channel: 'phone', destination: signer }), { skipped: false });
    assert.deepEqual(await assertOutboundAllowed({ channel: 'email', destination: `pat-${signer.slice(2)}@example.com` }), { skipped: false }, 'email is allowed because they ticked it');
    const stale = phoneIn(208);
    await recordAiCallConsent({ form: signedForm(stale, now), pageUrl: 'https://example.test/call-me', now: new Date(now.getTime() - 100 * 24 * 60 * 60 * 1000) });
    assert.equal(await tryCall(stale), 'no_ai_call_consent', 'an old agreement has expired');
    console.log('  ok  a current agreement clears the call, an expired one does not');

    // ── Lining up the call ──────────────────────────────────────────────────
    const staged = await stageConsentedCall(signed.consentId);
    assert.ok(staged.ok, JSON.stringify(staged));
    const held = await engine.describe(staged.sendJobId);
    assert.equal(held.job.status, 'waiting_confirm', 'the call waits for the operator');
    assert.match(held.recipients[0]!.messageText, /^Hi, this is an AI assistant calling for BuildMyBot/);
    await assert.rejects(() => engine.assertSendAllowed(staged.sendJobId, signer, 'phone'), (error: unknown) => error instanceof SendSafeguardError && error.reason === 'awaiting_confirm');
    const again = await stageConsentedCall(signed.consentId);
    assert.ok(!again.ok && again.reason === 'already_staged', 'one call per agreement');
    const resigned = await recordAiCallConsent({ form: signedForm(signer, now), pageUrl: 'https://example.test/call-me' });
    const twice = await stageConsentedCall(resigned.consentId);
    assert.ok(!twice.ok && twice.reason === 'already_staged', 'sending the form twice does not earn two calls');
    console.log('  ok  the call waits in Pending sends, once');

    // ── Stop ────────────────────────────────────────────────────────────────
    assert.equal((await post('/stop', { phone: '12', email: '' })).status, 400);
    assert.equal((await post('/stop', { phone: signer, email: '' })).status, 200);
    assert.ok((await consentsFor(signer)).every((entry) => entry.revokedAt), 'stopping takes back every agreement for the number');
    assert.equal(await tryCall(signer), 'suppressed');
    // Even if the operator lifts the opt-out, the old agreement stays dead.
    await db.update(suppressions).set({ liftedAt: new Date(), liftedBy: 'verify' }).where(eq(suppressions.phoneE164, signer));
    await setDoNotContact({ contactId: signed.contactId, value: false, actor: OPERATOR_ACTOR });
    assert.equal(await tryCall(signer), 'no_ai_call_consent', 'lifting the opt-out does not bring the agreement back');
    await refused(sql`UPDATE ai_call_consents SET revoked_at = NULL WHERE phone_e164 = ${signer}`, 'a taken-back agreement cannot be restored');
    const blockedPhone = phoneIn(209);
    await post('/stop', { phone: blockedPhone, email: '' });
    const after = await recordAiCallConsent({ form: signedForm(blockedPhone, now), pageUrl: 'https://example.test/call-me' });
    assert.equal(after.doNotContact, true);
    assert.equal(await tryCall(blockedPhone), 'suppressed', 'signing again does not undo a stop');
    console.log('  ok  stop ends it, and only a new agreement after the operator clears it can start again');

    // ── Unsubscribe ─────────────────────────────────────────────────────────
    const sendId = crypto.randomUUID();
    const address = `unsub-${run}@example.com`;
    await db.insert(emailSends).values({ id: sendId, toEmail: address, subject: 'x', status: 'sent', createdAt: new Date() });
    const path = new URL(unsubscribeUrl(sendId)!).pathname;
    const optedOut = async () => (await db.select({ id: suppressions.id }).from(suppressions)
      .where(and(eq(suppressions.email, address), eq(suppressions.channel, 'email')))).length;
    assert.equal((await fetch(`${base}${path}`)).status, 200);
    assert.equal(await optedOut(), 0, 'a mail scanner opening the link unsubscribes nobody');
    assert.equal((await post(path, { 'List-Unsubscribe': 'One-Click' })).status, 200);
    assert.equal(await optedOut(), 1, 'the button does');
    assert.equal((await post(`${path}x`, {})).status, 404, 'a changed link does nothing');
    const [person] = await db.select().from(contacts).where(eq(contacts.email, address));
    assert.equal(person?.doNotContact, true);
    console.log('  ok  one-click unsubscribe works, and only when pressed');
  } finally {
    await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  }
  console.log('\nAI call consent database checks passed.');
}

main().then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});
