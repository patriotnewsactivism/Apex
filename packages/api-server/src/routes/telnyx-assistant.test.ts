import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'node:http';
import {
  createTelnyxAssistantRouter,
  filterSlotsByTimeOfDay,
  formatSlotLabel,
  parseAvailabilityArgs,
  parseBookingArgs,
  parseSlotTime,
} from './telnyx-assistant.js';

// Calendar tool boundary for the Telnyx front-desk assistant (Barbara).
// These tests never reach a database or a live calendar: auth and payload
// validation run first, and the calendar is left unconfigured so a valid
// payload stops at the plain "not connected" answer.
describe('Telnyx assistant calendar tools', () => {
  let server: Server;
  let base: string;
  const key = 'test-assistant-key';

  beforeEach(async () => {
    process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET = key;
    delete process.env.APEX_GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.APEX_GOOGLE_OAUTH_CLIENT_SECRET;
    const app = express();
    app.use(express.json());
    app.use('/api/telnyx-assistant', createTelnyxAssistantRouter({
      submitGoal: async () => 'goal-test',
    } as never));
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test listener');
    base = `http://127.0.0.1:${address.port}/api/telnyx-assistant`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET;
  });

  const post = (path: string, body: unknown, withKey = true) => fetch(
    `${base}${path}${withKey ? `?key=${key}` : ''}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
  );

  it('rejects calendar and lookup tools without the ?key= secret', async () => {
    for (const path of [
      '/tools/check-calendar-availability',
      '/tools/book-appointment',
      '/tools/lookup-caller-history',
    ]) {
      expect((await post(path, {}, false)).status).toBe(403);
      expect((await fetch(`${base}${path}?key=wrong`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      })).status).toBe(403);
    }
  });

  it('validates availability input before any calendar access', async () => {
    const cases = [
      { start_date: 'tomorrow', end_date: '2026-12-20', timezone: 'America/Chicago' },
      { start_date: '2026-02-31', end_date: '2026-03-02', timezone: 'America/Chicago' },
      { start_date: '2026-12-20', end_date: '2026-12-18', timezone: 'America/Chicago' },
      { start_date: '2026-12-01', end_date: '2026-12-31', timezone: 'America/Chicago' },
      { start_date: '2026-12-18', end_date: '2026-12-20', timezone: 'Not/AZone' },
    ];
    for (const body of cases) {
      const response = await post('/tools/check-calendar-availability', body);
      expect(response.status).toBe(400);
      const json = await response.json() as { result: { success: boolean; slots: unknown[]; message: string } };
      expect(json.result.success).toBe(false);
      expect(json.result.slots).toEqual([]);
      expect(json.result.message.length).toBeGreaterThan(10);
    }
  });

  it('does not claim availability without a connected calendar', async () => {
    const response = await post('/tools/check-calendar-availability', {
      start_date: '2026-12-18', end_date: '2026-12-20',
      timezone: 'America/Chicago', preferred_time_of_day: 'morning',
    });
    expect(response.status).toBe(503);
    const json = await response.json() as { result: { message: string } };
    expect(json.result.message).toContain('not connected');
  });

  it('validates booking input before any database or calendar access', async () => {
    const future = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const cases = [
      { caller_email: 'buyer@example.com', caller_phone: '+18325550100', slot_time: future, timezone: 'America/Chicago' },
      { caller_name: 'Buyer', caller_email: 'not-an-email', caller_phone: '+18325550100', slot_time: future, timezone: 'America/Chicago' },
      { caller_name: 'Buyer', caller_email: 'buyer@example.com', caller_phone: '123', slot_time: future, timezone: 'America/Chicago' },
      { caller_name: 'Buyer', caller_email: 'buyer@example.com', caller_phone: '+18325550100', slot_time: 'tomorrow at two', timezone: 'America/Chicago' },
      { caller_name: 'Buyer', caller_email: 'buyer@example.com', caller_phone: '+18325550100', slot_time: '2020-01-01T14:00:00Z', timezone: 'America/Chicago' },
      { caller_name: 'Buyer', caller_email: 'buyer@example.com', caller_phone: '+18325550100', slot_time: future, timezone: 'Not/AZone' },
    ];
    for (const body of cases) {
      const response = await post('/tools/book-appointment', body);
      expect(response.status).toBe(400);
      const json = await response.json() as { result: { booked: boolean; message: string } };
      expect(json.result.booked).toBe(false);
      expect(json.result.message.length).toBeGreaterThan(10);
    }
  });

  it('does not claim a booking without a connected calendar', async () => {
    const response = await post('/tools/book-appointment', {
      caller_name: 'Buyer', caller_email: 'buyer@example.com', caller_phone: '+18325550100',
      slot_time: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      timezone: 'America/Chicago', notes: 'Wants a demo', call_id: 'call-test-1',
    });
    expect(response.status).toBe(503);
    const json = await response.json() as { result: { booked: boolean; message: string } };
    expect(json.result.booked).toBe(false);
    expect(json.result.message).toContain('not connected');
  });

  it('accepts the Telnyx arguments wrapper and camelCase aliases', async () => {
    const response = await post('/tools/check-calendar-availability', {
      arguments: { startDate: '2026-12-18', endDate: '2026-12-20', timeZone: 'America/Chicago' },
    });
    // Past validation, stopped only by the unconfigured calendar.
    expect(response.status).toBe(503);
  });
});

describe('Telnyx assistant calendar parsing', () => {
  it('defaults availability to today through six days out in the caller timezone', () => {
    const parsed = parseAvailabilityArgs({}, new Date('2026-12-17T18:00:00Z'));
    expect(parsed).toEqual({
      ok: true,
      value: {
        startDate: '2026-12-17', endDate: '2026-12-23',
        timezone: 'America/Chicago', preferredTimeOfDay: 'any',
      },
    });
  });

  it('reads a naive slot_time as wall-clock in the caller timezone', () => {
    // 2:00 PM in Chicago (CST, UTC-6) is 20:00 UTC.
    expect(parseSlotTime('2026-12-18T14:00:00', 'America/Chicago')?.toISOString())
      .toBe('2026-12-18T20:00:00.000Z');
    expect(parseSlotTime('2026-12-18T14:00:00Z', 'America/Chicago')?.toISOString())
      .toBe('2026-12-18T14:00:00.000Z');
    expect(parseSlotTime('tomorrow at two', 'America/Chicago')).toBeNull();
  });

  it('filters slots by preferred time of day in the caller timezone', () => {
    const slots = [
      { start: new Date('2026-12-18T15:00:00Z') }, // 9 AM Chicago
      { start: new Date('2026-12-18T20:00:00Z') }, // 2 PM Chicago
      { start: new Date('2026-12-19T00:00:00Z') }, // 6 PM Chicago
    ];
    expect(filterSlotsByTimeOfDay(slots, 'America/Chicago', 'morning')).toEqual([slots[0]]);
    expect(filterSlotsByTimeOfDay(slots, 'America/Chicago', 'afternoon')).toEqual([slots[1]]);
    expect(filterSlotsByTimeOfDay(slots, 'America/Chicago', 'evening')).toEqual([slots[2]]);
    expect(filterSlotsByTimeOfDay(slots, 'America/Chicago', 'any')).toEqual(slots);
  });

  it('labels slots in spoken form', () => {
    expect(formatSlotLabel(new Date('2026-12-18T20:00:00Z'), 'America/Chicago'))
      .toBe('Friday, December 18 at 2:00 PM');
  });

  it('falls back to the connected caller number and call id when booking', () => {
    const parsed = parseBookingArgs(
      {
        caller_name: 'Buyer', caller_email: 'Buyer@Example.com',
        slot_time: '2026-12-18T14:00:00', timezone: 'America/Chicago',
      },
      '+18325550100',
      'call-abc',
      new Date('2026-12-17T18:00:00Z'),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.callerPhone).toBe('+18325550100');
      expect(parsed.value.callerEmail).toBe('buyer@example.com');
      expect(parsed.value.callId).toBe('call-abc');
      expect(parsed.value.slotStart.toISOString()).toBe('2026-12-18T20:00:00.000Z');
    }
  });
});
