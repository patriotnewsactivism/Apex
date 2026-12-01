import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { createCartesiaSalesRouter, isExplicitOptOut, secretMatches } from './cartesia-sales.js';
import { cartesiaFundraisingToolName, cartesiaSalesToolNames, cartesiaToolSecret, cartesiaWebhookSecret } from '../cartesia-sales-auth.js';

describe('Cartesia sales webhook boundary', () => {
  let server: Server;
  let base: string;

  beforeEach(async () => {
    process.env.CARTESIA_TOOL_SECRET = 'test-tool-secret';
    process.env.CARTESIA_WEBHOOK_SECRET = 'test-event-secret';
    const app = express();
    app.use(express.json());
    app.use('/api/cartesia', createCartesiaSalesRouter());
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test listener');
    base = `http://127.0.0.1:${address.port}/api/cartesia`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.CARTESIA_TOOL_SECRET;
    delete process.env.CARTESIA_WEBHOOK_SECRET;
    delete process.env.CARTESIA_API_KEY;
  });

  it('rejects missing or wrong secrets without reaching a database action', async () => {
    for (const [path, headers] of [
      ['/tools/lookup-lead', {}],
      ['/tools/lookup-lead', { Authorization: 'Bearer wrong' }],
      ['/tools/record-fundraising-outcome', {}],
      ['/tools/record-fundraising-outcome', { Authorization: 'Bearer wrong' }],
      ['/events', { 'x-webhook-secret': 'wrong' }],
    ] as const) {
      const response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
      expect(response.status).toBe(401);
    }
    expect(secretMatches('test-tool-secret', 'test-tool-secret')).toBe(true);
    expect(secretMatches('test-tool-secret', undefined)).toBe(false);
    expect(secretMatches('é', 'ab')).toBe(false);
  });

  it('derives separate durable tool and webhook credentials when Railway explicit secrets are absent', () => {
    delete process.env.CARTESIA_TOOL_SECRET;
    delete process.env.CARTESIA_WEBHOOK_SECRET;
    process.env.CARTESIA_API_KEY = 'test-cartesia-api-key';
    const tool = cartesiaToolSecret();
    const webhook = cartesiaWebhookSecret();
    expect(tool).toBeTruthy();
    expect(webhook).toBeTruthy();
    expect(tool).not.toBe(webhook);
    expect(tool).toBe(cartesiaToolSecret());
    expect(webhook).toBe(cartesiaWebhookSecret());
    const firstGeneration = cartesiaSalesToolNames();
    expect(firstGeneration).toHaveLength(7);
    expect(firstGeneration.every((name) => /_[0-9a-f]{8}$/.test(name))).toBe(true);
    process.env.CARTESIA_API_KEY = 'rotated-test-cartesia-api-key';
    expect(cartesiaSalesToolNames()).not.toEqual(firstGeneration);
  });

  it('validates phone, booking, and consent input before external effects', async () => {
    const cases = [
      ['/tools/lookup-lead', { phone_number: 'not-a-phone' }],
      ['/tools/book-consultation', { slot_time: 'tomorrow at two' }],
      ['/tools/send-demo-link', { phone_number: '+18328804970', demo_type: 'buildmybot_live_demo', consent_to_text: false }],
      ['/tools/send-requested-followup-email', { call_id: 'ac_test', phone_number: '+18328804970', prospect_email: 'buyer@example.com', follow_up_type: 'buildmybot_overview', requested_by_prospect: false }],
    ] as const;
    for (const [path, body] of cases) {
      const response = await fetch(base + path, { method: 'POST', headers: {
        Authorization: 'Bearer test-tool-secret', 'Content-Type': 'application/json',
      }, body: JSON.stringify(body) });
      expect(response.status).toBe(400);
    }
  });

  it('rejects an inferred DNC before any database write', async () => {
    expect(isExplicitOptOut('Yep.')).toBe(false);
    expect(isExplicitOptOut('Yeah.')).toBe(false);
    expect(isExplicitOptOut('Not interested.')).toBe(false);
    expect(isExplicitOptOut("Don't stop calling me.")).toBe(false);
    expect(isExplicitOptOut("Please don't remove me from your list.")).toBe(false);
    expect(isExplicitOptOut("I don't want any more calls.")).toBe(true);
    expect(isExplicitOptOut('Please stop calling me.')).toBe(true);
    expect(isExplicitOptOut('Remove us from your list.')).toBe(true);
    expect(isExplicitOptOut('Do not call this number.')).toBe(true);
    expect(isExplicitOptOut('Take my number off your list.')).toBe(true);
    expect(isExplicitOptOut('Put me on your do not call list.')).toBe(true);
    for (const quote of [undefined, 'Yep.', 'Not interested.']) {
      const response = await fetch(base + '/tools/record-outcome', {
        method: 'POST', headers: { Authorization: 'Bearer test-tool-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ call_id: 'ac_test', phone_number: '+18328804970', disposition: 'dnc', opt_out_quote: quote }),
      });
      expect(response.status).toBe(400);
    }
  });

  it('validates fundraising outcome input before any database write', async () => {
    const cases = [
      { disposition: 'maybe_later' },
      { call_id: 'ac_test', phone_number: 'not-a-phone', disposition: 'donation_pledged', pledge_amount: 150 },
      { call_id: 'ac_test', phone_number: '+18328804970', disposition: 'donation_pledged', pledge_amount: -5 },
      { call_id: 'ac_test', phone_number: '+18328804970', disposition: 'donation_pledged', pledge_amount: 0 },
      { call_id: 'ac_test', phone_number: '+18328804970', disposition: 'donation_pledged', pledge_amount: 'lots' },
      { call_id: 'ac_test', phone_number: '+18328804970', disposition: 'donation_made', vip_offer_accepted: 'yes' },
      { call_id: 'ac_test', phone_number: '+18328804970', disposition: 'dnc' },
      { call_id: 'ac_test', phone_number: '+18328804970', disposition: 'dnc', opt_out_quote: 'Not interested.' },
    ] as const;
    for (const body of cases) {
      const response = await fetch(base + '/tools/record-fundraising-outcome', {
        method: 'POST', headers: { Authorization: 'Bearer test-tool-secret', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
  });

  it('versions the fundraising tool name with the same credential generation, apart from the sales tools', () => {
    delete process.env.CARTESIA_TOOL_SECRET;
    process.env.CARTESIA_API_KEY = 'test-cartesia-api-key';
    const first = cartesiaFundraisingToolName();
    expect(first).toMatch(/^record_fundraising_outcome_v1_[0-9a-f]{8}$/);
    expect(cartesiaSalesToolNames()).toHaveLength(7);
    expect(cartesiaSalesToolNames()).not.toContain(first);
    process.env.CARTESIA_API_KEY = 'rotated-test-cartesia-api-key';
    expect(cartesiaFundraisingToolName()).not.toBe(first);
  });

  it('does not claim calendar availability without a connected calendar', async () => {
    delete process.env.APEX_CAL_API_KEY;
    delete process.env.APEX_CAL_EVENT_TYPE_ID;
    delete process.env.APEX_GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.APEX_GOOGLE_OAUTH_CLIENT_SECRET;
    const response = await fetch(base + '/tools/check-calendar-availability', {
      method: 'POST', headers: { Authorization: 'Bearer test-tool-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ start_date: '2026-10-01', end_date: '2026-10-03', timezone: 'America/Chicago' }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('not connected') });
  });
});
