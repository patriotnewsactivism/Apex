/**
 * Guard: the Marcus fundraising outcome tool stores pledges distinctly from
 * sales outcomes, writes the same number-level DNC suppression, and that
 * suppression blocks a follow-up lookup — all against a throwaway Postgres.
 *
 * This pins the four behaviors the fundraising wiring depends on:
 *
 *   1. A pledge lands in call_outcomes with call_kind 'fundraising',
 *      created_by_agent_id 'apex-marcus-fundraising', the pledge amount, and
 *      the VIP acceptance — never as a sales row.
 *   2. A call_completed event for the same call never overwrites the
 *      disposition the mid-call tool already recorded.
 *   3. A DNC writes a channel 'all' suppression (source
 *      'cartesia_fundraising_call') and a follow-up lookup reports
 *      do_not_contact, and no later outcome can overwrite the DNC.
 *   4. Call events that name the Marcus agent id attribute to fundraising
 *      even when no tool ran; sales-agent events still land as sales, so the
 *      Alex path is unchanged.
 *
 * Needs APEX_MARCUS_FUNDRAISING_TEST_DATABASE_URL pointing at a throwaway
 * local database (apex_fundraising_test on localhost). Skips with a message
 * when unset outside CI, matching the other Postgres guards.
 */
import assert from 'node:assert/strict';
import express from 'express';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.GITHUB_WORKSPACE ?? path.resolve(here, '..');
const TOOL_SECRET = 'fundraising-guard-tool-secret';
const EVENT_SECRET = 'fundraising-guard-event-secret';
const MARCUS_CARTESIA_AGENT_ID = 'agent_9GYCFqMdkQkwdeWnpCiufN';

function assertLocalTestDatabase(target: string): void {
  const url = new URL(target);
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname) || !url.pathname.startsWith('/apex_fundraising_test')) {
    throw new Error('Refusing a non-local or non-test database. Use apex_fundraising_test on localhost.');
  }
}

async function main(): Promise<void> {
  const target = process.env.APEX_MARCUS_FUNDRAISING_TEST_DATABASE_URL;
  if (!target) {
    if (process.env.CI) throw new Error('CI must set APEX_MARCUS_FUNDRAISING_TEST_DATABASE_URL');
    console.log('Set APEX_MARCUS_FUNDRAISING_TEST_DATABASE_URL to a local apex_fundraising_test database to run this check.');
    return;
  }
  assertLocalTestDatabase(target);
  process.env.DATABASE_URL = target;
  process.env.CARTESIA_TOOL_SECRET = TOOL_SECRET;
  process.env.CARTESIA_WEBHOOK_SECRET = EVENT_SECRET;
  process.env.NODE_ENV = 'test';

  console.log('Verifying the Marcus fundraising outcome tool against Postgres...\n');

  const dbMod = (await import(path.join(root, 'lib/db/src/index.js'))) as typeof import('../lib/db/src/index.js');
  const { db, migrate, callOutcomes, suppressions } = dbMod;
  const { eq } = await import(path.join(root, 'lib/db/node_modules/drizzle-orm/index.js'));
  const { createCartesiaSalesRouter } = (await import(
    path.join(root, 'packages/api-server/src/routes/cartesia-sales.ts')
  )) as typeof import('../packages/api-server/src/routes/cartesia-sales.js');

  await migrate();

  const app = express();
  app.use(express.json());
  app.use('/api/cartesia', createCartesiaSalesRouter());
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test listener');
  const base = `http://127.0.0.1:${address.port}/api/cartesia`;
  const toolHeaders = { Authorization: `Bearer ${TOOL_SECRET}`, 'Content-Type': 'application/json' };
  const eventHeaders = { 'x-webhook-secret': EVENT_SECRET, 'Content-Type': 'application/json' };

  try {
    // 1. A pledge lands distinctly from sales outcomes.
    const pledge = await fetch(base + '/tools/record-fundraising-outcome', { method: 'POST', headers: toolHeaders,
      body: JSON.stringify({ call_id: 'fund_marcus_1', phone_number: '+18325550101', disposition: 'donation_pledged', donor_name: 'Test Donor', pledge_amount: 150, vip_offer_accepted: true, notes: 'Pledged $150 for the journalism fund.' }) });
    assert.equal(pledge.status, 200, 'pledge tool call succeeds');
    assert.deepEqual(await pledge.json(), { recorded: true, do_not_contact: false });
    const [pledgeRow] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, 'cartesia:fund_marcus_1')).limit(1);
    assert.ok(pledgeRow, 'pledge row exists');
    assert.equal(pledgeRow.disposition, 'donation_pledged');
    assert.equal(pledgeRow.callKind, 'fundraising');
    assert.equal(pledgeRow.createdByAgentId, 'apex-marcus-fundraising');
    assert.equal(pledgeRow.pledgeAmountUsd, 150);
    assert.equal(pledgeRow.vipOfferAccepted, true);
    assert.equal(pledgeRow.customerNumber, '+18325550101');
    console.log('  ✅ pledge row lands distinctly (fundraising, $150, VIP accepted)');

    // 2. A lifecycle event for the same call never overwrites the pledge.
    const completed = await fetch(base + '/events', { method: 'POST', headers: eventHeaders,
      body: JSON.stringify({ webhook_request_id: 'evt-1', call_id: 'fund_marcus_1', type: 'call_completed',
        agent_id: MARCUS_CARTESIA_AGENT_ID,
        call: { telephony_params: { direction: 'outbound', to: '+18325550101' }, summary: 'Donor pledged $150.' } }) });
    assert.equal(completed.status, 200, 'call_completed event accepted');
    const [keptRow] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, 'cartesia:fund_marcus_1')).limit(1);
    assert.equal(keptRow.disposition, 'donation_pledged', 'mid-call disposition preserved');
    assert.equal(keptRow.pledgeAmountUsd, 150, 'pledge amount preserved');
    assert.equal(keptRow.callKind, 'fundraising', 'kind preserved');
    console.log('  ✅ call_completed event preserves the mid-call pledge');

    // 3. A DNC writes the suppression, and a follow-up lookup sees it.
    const dnc = await fetch(base + '/tools/record-fundraising-outcome', { method: 'POST', headers: toolHeaders,
      body: JSON.stringify({ call_id: 'fund_marcus_2', phone_number: '+18325550102', disposition: 'dnc', opt_out_quote: 'Please do not call me again.' }) });
    assert.equal(dnc.status, 200, 'dnc tool call succeeds');
    assert.deepEqual(await dnc.json(), { recorded: true, do_not_contact: true });
    const [suppression] = await db.select().from(suppressions).where(eq(suppressions.phoneE164, '+18325550102')).limit(1);
    assert.ok(suppression, 'suppression row exists');
    assert.equal(suppression.channel, 'all');
    assert.equal(suppression.source, 'cartesia_fundraising_call');
    const lookup = await fetch(base + '/tools/lookup-lead', { method: 'POST', headers: toolHeaders,
      body: JSON.stringify({ phone_number: '+18325550102' }) });
    assert.equal(lookup.status, 200, 'lookup after DNC succeeds');
    assert.equal((await lookup.json() as { do_not_contact: boolean }).do_not_contact, true, 'suppression blocks the follow-up lookup');
    console.log('  ✅ DNC writes the suppression and blocks a follow-up lookup');

    // 4. A later outcome on a DNC call cannot overwrite the DNC.
    const after = await fetch(base + '/tools/record-fundraising-outcome', { method: 'POST', headers: toolHeaders,
      body: JSON.stringify({ call_id: 'fund_marcus_2', phone_number: '+18325550102', disposition: 'donation_pledged', pledge_amount: 100 }) });
    assert.deepEqual(await after.json(), { recorded: true, do_not_contact: true });
    const [dncRow] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, 'cartesia:fund_marcus_2')).limit(1);
    assert.equal(dncRow.disposition, 'dnc', 'DNC disposition preserved');
    console.log('  ✅ later outcome cannot overwrite a DNC');

    // 5. A Marcus event with no tool row still attributes to fundraising.
    const voicemail = await fetch(base + '/events', { method: 'POST', headers: eventHeaders,
      body: JSON.stringify({ webhook_request_id: 'evt-2', call_id: 'fund_marcus_3', type: 'call_completed',
        agent_id: MARCUS_CARTESIA_AGENT_ID,
        call: { telephony_params: { direction: 'outbound', to: '+18325550103' }, end_reason: 'voicemail', transcript: [] } }) });
    assert.equal(voicemail.status, 200, 'voicemail event accepted');
    const [vmRow] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, 'cartesia:fund_marcus_3')).limit(1);
    assert.ok(vmRow, 'voicemail row exists');
    assert.equal(vmRow.callKind, 'fundraising', 'Marcus event attributed to fundraising');
    assert.equal(vmRow.createdByAgentId, 'apex-marcus-fundraising');
    assert.equal(vmRow.disposition, 'voicemail');
    console.log('  ✅ Marcus event without a tool row attributes to fundraising');

    // 6. A sales-agent event still lands as sales (Alex path unchanged).
    const salesEvent = await fetch(base + '/events', { method: 'POST', headers: eventHeaders,
      body: JSON.stringify({ webhook_request_id: 'evt-3', call_id: 'sales_guard_1', type: 'call_completed',
        call: { telephony_params: { direction: 'outbound', to: '+18325550104' }, end_reason: 'voicemail', transcript: [] } }) });
    assert.equal(salesEvent.status, 200, 'sales event accepted');
    const [salesRow] = await db.select().from(callOutcomes).where(eq(callOutcomes.callId, 'cartesia:sales_guard_1')).limit(1);
    assert.equal(salesRow.callKind, 'sales');
    assert.equal(salesRow.createdByAgentId, 'apex-sales-cartesia');
    console.log('  ✅ sales-agent event still lands as sales');

    console.log('\nAll Marcus fundraising outcome checks passed.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
