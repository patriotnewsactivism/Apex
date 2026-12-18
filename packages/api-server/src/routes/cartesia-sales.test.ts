import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import {
  createCartesiaSalesRouter, followUpPlanForDisposition, isExplicitOptOut,
  leadStatusForDisposition, mergeOutcomeFields, nextLeadStatus,
  normalizeEventPhone, secretMatches,
} from './cartesia-sales.js';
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


describe('Cartesia CRM loop helpers', () => {
  it('normalizes provider phones and rejects unusable ones', () => {
    expect(normalizeEventPhone('8325551234')).toBe('+18325551234');
    expect(normalizeEventPhone('+1 (832) 555-1234')).toBe('+18325551234');
    expect(normalizeEventPhone('123')).toBeNull();
    expect(normalizeEventPhone(undefined)).toBeNull();
  });

  it('maps dispositions to lead statuses, forward only', () => {
    expect(leadStatusForDisposition('callback_requested')).toBe('callback_requested');
    expect(leadStatusForDisposition('qualified')).toBe('qualified');
    expect(leadStatusForDisposition('appointment_booked')).toBe('appointment_booked');
    expect(leadStatusForDisposition('voicemail')).toBe('contacted');
    expect(leadStatusForDisposition('failed_to_dial')).toBeNull();
    expect(nextLeadStatus('new', 'contacted')).toBe('contacted');
    expect(nextLeadStatus('qualified', 'contacted')).toBe('qualified');
    expect(nextLeadStatus('appointment_booked', 'callback_requested')).toBe('appointment_booked');
    expect(nextLeadStatus('rejected', 'qualified')).toBe('rejected');
    expect(nextLeadStatus(null, 'qualified')).toBe('qualified');
  });

  it('plans follow-up tasks only for callback, qualified, and booked', () => {
    const now = new Date('2026-12-17T12:00:00Z');
    expect(followUpPlanForDisposition('callback_requested', now)?.dueAt.toISOString())
      .toBe('2026-12-18T12:00:00.000Z');
    expect(followUpPlanForDisposition('qualified', now)?.dueAt.toISOString())
      .toBe('2026-12-19T12:00:00.000Z');
    const at = new Date('2026-12-20T15:00:00Z');
    expect(followUpPlanForDisposition('appointment_booked', now, at))
      .toMatchObject({ kind: 'meeting', dueAt: at });
    expect(followUpPlanForDisposition('not_interested', now)).toBeNull();
    expect(followUpPlanForDisposition('no_decision', now)).toBeNull();
  });

  it('mergeOutcomeFields does not null-clobber earlier tool writes', () => {
    const appointmentAt = new Date('2026-12-20T15:00:00Z');
    const merged = mergeOutcomeFields({
      customerNumber: '+18325551234', customerName: 'Pat Prospect', leadId: 'lead-1',
      disposition: 'appointment_booked', appointmentAt, contactEmail: 'pat@example.com',
      nextAction: 'Send invite', callKind: 'sales', createdByAgentId: 'apex-sales-cartesia',
      pledgeAmountUsd: null, vipOfferAccepted: null,
    }, {
      phone: '+18325551234', disposition: 'no_decision',
      callKind: 'sales', agentId: 'apex-sales-cartesia',
    });
    expect(merged).toMatchObject({
      customerName: 'Pat Prospect', leadId: 'lead-1', appointmentAt,
      contactEmail: 'pat@example.com', nextAction: 'Send invite',
    });
    const stated = mergeOutcomeFields(merged, {
      phone: '+18325551234', disposition: 'callback_requested', notes: 'Call Tuesday',
      callKind: 'fundraising', agentId: 'apex-marcus-fundraising',
    });
    expect(stated.nextAction).toBe('Call Tuesday');
    expect(stated.callKind).toBe('sales');
    expect(stated.createdByAgentId).toBe('apex-sales-cartesia');
  });
});

describe('slot labels, disposition inference, agent attribution (2026-12-17 fixes)', () => {
  it('labels a 15:30Z slot as 9:30 AM Central, never 3:30 PM', async () => {
    const { formatSalesSlotLabel } = await import('./cartesia-sales.js');
    expect(formatSalesSlotLabel(new Date('2026-12-18T15:30:00Z'), 'America/Chicago'))
      .toBe('Friday, December 18 at 9:30 AM Central');
    expect(formatSalesSlotLabel(new Date('2026-12-18T21:30:00Z'), 'America/Chicago'))
      .toBe('Friday, December 18 at 3:30 PM Central');
  });

  it('does not map a live conversation mentioning voicemail to voicemail', async () => {
    const { inferCartesiaLifecycleDisposition } = await import('./cartesia-sales.js');
    const live = {
      end_reason: 'client_hangup',
      summary: 'Dispute over limited admissions; no booking.',
      transcript: [
        { role: 'assistant', text: 'Missed calls turn into booked jobs instead of going to voicemail.' },
        { role: 'user', text: 'I am not claiming slots are filling fast.' },
        { role: 'assistant', text: 'Understood.' },
        { role: 'user', text: 'Sell them once they are real.' },
      ],
    };
    expect(inferCartesiaLifecycleDisposition('call_completed', live, 'no_decision')).toBe('no_decision');
    expect(inferCartesiaLifecycleDisposition('call_completed',
      { end_reason: 'voicemail', transcript: [] }, null)).toBe('voicemail');
    expect(inferCartesiaLifecycleDisposition('call_completed',
      { answering_machine_detection: 'machine detected', transcript: [] }, null)).toBe('voicemail');
  });

  it('attributes Daniel, Don, and Marcus by Cartesia agent id', async () => {
    const { agentIdForEvent } = await import('./cartesia-sales.js');
    expect(agentIdForEvent({ agent_id: 'agent_FX1xUmyETaASKEeJwUx9S2' })).toBe('apex-sales-daniel');
    expect(agentIdForEvent({ call: { agent_id: 'agent_mUkKnm3VBPTV3QMkxVQqxa' } })).toBe('apex-sales-don');
    expect(agentIdForEvent({ agent_id: 'agent_9GYCFqMdkQkwdeWnpCiufN' })).toBe('apex-marcus-fundraising');
    expect(agentIdForEvent({})).toBe('apex-sales-cartesia');
  });
});
