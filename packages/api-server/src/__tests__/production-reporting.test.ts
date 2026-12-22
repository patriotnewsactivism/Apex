import { describe, expect, it } from 'vitest';
import {
  CONNECTED_DISPOSITIONS,
  PRODUCTION_INTERNAL_NUMBER,
  normalizeProductionParams,
  resolveRange,
} from '@workspace/core';

describe('resolveRange (Chicago, end-exclusive)', () => {
  it('treats bare dates as Chicago days and includes the whole to-day', () => {
    // December is CST (UTC-6): Chicago midnight is 06:00Z.
    const range = resolveRange({ from: '2026-12-17', to: '2026-12-17' });
    expect(range.from?.toISOString()).toBe('2026-12-17T06:00:00.000Z');
    expect(range.to?.toISOString()).toBe('2026-12-18T06:00:00.000Z');
  });

  it('uses CDT (UTC-5) in summer and crosses DST as wall-clock midnights', () => {
    const summer = resolveRange({ from: '2026-07-01', to: '2026-07-01' });
    expect(summer.from?.toISOString()).toBe('2026-07-01T05:00:00.000Z');
    expect(summer.to?.toISOString()).toBe('2026-07-02T05:00:00.000Z');
    // Spring forward 2026-03-08: that Chicago day is 23 hours long.
    const dst = resolveRange({ from: '2026-03-08', to: '2026-03-08' });
    expect(dst.from?.toISOString()).toBe('2026-03-08T06:00:00.000Z');
    expect(dst.to?.toISOString()).toBe('2026-03-09T05:00:00.000Z');
  });

  it('keeps full ISO datetimes as exact instants and open ends open', () => {
    const range = resolveRange({ from: '2026-12-17T12:00:00.000Z', to: null });
    expect(range.from?.toISOString()).toBe('2026-12-17T12:00:00.000Z');
    expect(range.to).toBeNull();
    expect(resolveRange({})).toEqual({ from: null, to: null });
    expect(resolveRange({ from: 'not-a-date' }).from).toBeNull();
  });
});

describe('normalizeProductionParams', () => {
  it('defaults to day/agent/all kinds with internal rehearsal counted', () => {
    const params = normalizeProductionParams({});
    expect(params.granularity).toBe('day');
    expect(params.groupBy).toBe('agent');
    expect(params.callKind).toBeNull();
    expect(params.excludeInternal).toBe(false);
  });

  it('accepts week/month, every groupBy, callKind and excludeInternal', () => {
    for (const groupBy of ['none', 'agent', 'contact', 'industry', 'category']) {
      expect(normalizeProductionParams({ groupBy }).groupBy).toBe(groupBy);
    }
    const params = normalizeProductionParams({
      granularity: 'week',
      groupBy: 'industry',
      callKind: 'sales',
      excludeInternal: 'true',
      from: '2026-12-14',
      to: '2026-12-20',
    });
    expect(params.granularity).toBe('week');
    expect(params.callKind).toBe('sales');
    expect(params.excludeInternal).toBe(true);
    expect(normalizeProductionParams({ callKind: 'all' }).callKind).toBeNull();
    expect(normalizeProductionParams({ excludeInternal: true }).excludeInternal).toBe(true);
    expect(normalizeProductionParams({ excludeInternal: 'false' }).excludeInternal).toBe(false);
  });

  it('rejects unknown granularity/groupBy/callKind instead of guessing', () => {
    expect(() => normalizeProductionParams({ granularity: 'hour' })).toThrow(RangeError);
    expect(() => normalizeProductionParams({ groupBy: 'city' })).toThrow(RangeError);
    expect(() => normalizeProductionParams({ callKind: 'sales; drop' })).toThrow(RangeError);
  });

  it('connected includes qualified and excludes voicemail/no-answer', () => {
    expect(CONNECTED_DISPOSITIONS).toContain('qualified');
    expect(CONNECTED_DISPOSITIONS).toContain('appointment_booked');
    expect(CONNECTED_DISPOSITIONS).toContain('callback_requested');
    expect(CONNECTED_DISPOSITIONS).not.toContain('voicemail');
    expect(CONNECTED_DISPOSITIONS).not.toContain('no_answer');
    expect(CONNECTED_DISPOSITIONS).not.toContain('failed_to_dial');
    expect(PRODUCTION_INTERNAL_NUMBER).toBe('+18328804970');
  });
});
