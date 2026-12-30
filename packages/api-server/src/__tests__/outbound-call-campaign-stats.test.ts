import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  db: null as any,
  sqlite: null as any,
  queries: [] as string[],
  considered: [] as string[],
}));

vi.mock('@workspace/db', async () => {
  const schema = await import('../../../../lib/db/src/schema.js');
  const db = new Proxy({}, {
    get(_target, key) {
      const value = state.db[key];
      return typeof value === 'function' ? value.bind(state.db) : value;
    },
  });
  return {
    db,
    outboundCallCampaigns: schema.outboundCallCampaigns,
    outboundCallDnc: schema.outboundCallDnc,
    outboundCallEvents: schema.outboundCallEvents,
    outboundCallLeads: schema.outboundCallLeads,
    outboundCallSessions: schema.outboundCallSessions,
  };
});

vi.mock('@workspace/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@workspace/core')>();
  return {
    ...actual,
    // Observe which leads pass the redial guard without ever placing a call.
    decideDial: (input: { lead: { phoneE164: string } }) => {
      state.considered.push(input.lead.phoneE164);
      return { ok: false, reason: 'test: do not dial' };
    },
  };
});

import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import * as schema from '../../../../lib/db/src/schema.js';
import {
  activeCallCount,
  agentStats,
  callsInLastHour,
  campaignFunnel,
  listSessions,
  listTodayRedialSessions,
} from '../outbound-call-campaign-store.js';
import { runOutboundCampaignsOnce } from '../outbound-call-campaign-dialer.js';

// 11:00 PM Central on Dec 30, already Dec 31 in UTC.
const NOW = new Date('2026-12-31T05:00:00.000Z');
const tables = [
  schema.outboundCallCampaigns,
  schema.outboundCallDnc,
  schema.outboundCallEvents,
  schema.outboundCallLeads,
  schema.outboundCallSessions,
] as PgTable[];

type Values = Record<string, unknown>;

function quote(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}

function insert(table: PgTable, values: Values) {
  const cfg = getTableConfig(table);
  const columns = cfg.columns;
  const keys = Object.keys(values);
  const names: string[] = [];
  const params: Array<string | number | null> = [];
  for (const key of keys) {
    const col = columns.find((c) => (table as unknown as Record<string, unknown>)[key] === c);
    if (!col) throw new Error('Unknown column ' + key);
    let value = values[key];
    if (value instanceof Date) value = value.toISOString();
    else if (typeof value === 'boolean') value = value ? 1 : 0;
    else if (value !== null && typeof value === 'object') value = JSON.stringify(value);
    names.push(quote(col.name));
    params.push((value ?? null) as string | number | null);
  }
  state.sqlite.prepare(
    'insert into ' + quote(cfg.name) + ' (' + names.join(', ') + ') values (' + params.map(() => '?').join(', ') + ')',
  ).run(...params);
}

let seq = 0;
function session(values: Values = {}) {
  seq += 1;
  insert(schema.outboundCallSessions, {
    id: 'session-' + seq,
    campaignId: 'c1',
    testCall: false,
    status: 'ended',
    stage: 'opening',
    agentId: 'RT01',
    spokenName: 'Daniel',
    toNumber: '+1512555' + String(seq).padStart(4, '0'),
    transcript: '',
    voicemailLeft: false,
    createdAt: new Date(NOW.getTime() - (200 - seq) * 1000),
    updatedAt: NOW,
    ...values,
  });
}

function lead(phone: string) {
  seq += 1;
  insert(schema.outboundCallLeads, {
    id: 'lead-' + seq,
    campaignId: 'c1',
    businessName: 'Business ' + seq,
    state: 'TX',
    phoneE164: phone,
    callStatus: 'retry',
    attempts: 1,
    consentRecorded: true,
    createdAt: new Date(NOW.getTime() - 10_000_000 + seq * 1000),
    updatedAt: NOW,
  });
}

beforeAll(() => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  state.sqlite = sqlite;

  sqlite.function('chicago_day', (value: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(value)));

  for (const table of tables) {
    const cfg = getTableConfig(table);
    const defs = cfg.columns.map((col) => {
      const type = col.dataType === 'number' || col.dataType === 'boolean' ? 'numeric' : 'text';
      let def = quote(col.name) + ' ' + type;
      if (col.default === false) def += ' default 0';
      else if (col.default === true) def += ' default 1';
      else if (typeof col.default === 'string') def += " default '" + col.default.replaceAll("'", "''") + "'";
      else if (typeof col.default === 'number') def += ' default ' + col.default;
      return def;
    });
    sqlite.exec('create table ' + quote(cfg.name) + ' (' + defs.join(', ') + ')');
  }
  sqlite.exec('create table contacts (phone_e164 text, do_not_contact integer)');

  // Execute the store's actual Drizzle queries in an in-memory database.
  state.db = drizzle(async (query: string, params: any[]) => {
    state.queries.push(query);
    const translated = query
      .replace(/to_char\((.+?) AT TIME ZONE 'America\/Chicago', 'YYYY-MM-DD'\)/g, 'chicago_day($1)')
      .replace(/::int\b/g, '')
      .replace(/\$(\d+)/g, '?$1');
    const stmt = sqlite.prepare(translated);
    const bound = params.map((p) => typeof p === 'boolean' ? Number(p) : p);
    const rows = stmt.all(...bound) as Record<string, unknown>[];
    const table = tables.find((t) => query.includes('from ' + quote(getTableConfig(t).name)));
    const cfg = table ? getTableConfig(table) : null;
    const booleanNames = new Set(cfg?.columns.filter((c) => c.dataType === 'boolean').map((c) => c.name));
    const jsonNames = new Set(cfg?.columns.filter((c) => c.getSQLType() === 'jsonb').map((c) => c.name));
    const selected = (query.match(/^select (.*?) from /s)?.[1] ?? '').split(', ');
    return {
      rows: rows.map((row) => Object.entries(row).map(([name, value], i) => {
        if (value === null) return null;
        const source = selected[i]?.match(/\."([^"]+)"$/)?.[1] ?? name;
        if (booleanNames.has(source)) return Boolean(value);
        if (jsonNames.has(source) && typeof value === 'string') return JSON.parse(value);
        return value;
      })),
    };
  });

  vi.stubGlobal('fetch', async () => { throw new Error('External requests are disabled in this test'); });
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const table of tables) state.sqlite.exec('delete from ' + quote(getTableConfig(table).name));
  seq = 0;
  state.queries = [];
  state.considered = [];
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  state.sqlite?.close();
});

describe('outbound campaign sessions beyond the newest 100', () => {
  it('counts every campaign session in funnel and agent stats, excluding test calls', async () => {
    // Oldest calls, which the former 100-session cap dropped.
    session({ answeredAt: new Date('2026-12-30T05:31:00Z'), createdAt: new Date('2026-12-30T05:30:00Z'), durationMs: 600_000, stage: 'decision_maker' });
    session({ outcome: 'voicemail', voicemailLeft: true, answeredAt: NOW, durationMs: 60_000 });
    session({ outcome: 'voicemail_no_message', answeredAt: NOW, durationMs: 60_000 });
    session({ answeredAt: NOW, durationMs: 60_000, transcript: 'Them: Please leave a message after the tone.' });
    session({ answeredAt: NOW, outcome: 'pickup_hangup', durationMs: 60_000 });
    session({ answeredAt: NOW, durationMs: 60_000, agentId: 'RT02', spokenName: 'Old name', transcript: 'Agent: Hello\nThem: Hi' });

    for (let i = 0; i < 140; i += 1) {
      if (i % 2 === 0) {
        session({ answeredAt: NOW, outcome: 'connected', durationMs: 30_000, transcript: 'Agent: Hello\nThem: We already have a new website going up' });
      } else {
        session({ outcome: 'no_answer', durationMs: 0 });
      }
    }
    session({ testCall: true, answeredAt: NOW, durationMs: 120_000, agentId: 'RT02', spokenName: 'Archie' });
    session({ campaignId: 'other', answeredAt: NOW, durationMs: 600_000, agentId: 'RT03' });
    session({ campaignId: 'other', testCall: true });

    const funnel = await campaignFunnel('c1');
    expect(funnel).toMatchObject({
      dialed: 146,
      answered: 73,
      pickupHangup: 2,
      voicemail: 3,
      voicemailLeft: 1,
      voicemailNoMessage: 2,
      reachedDecisionMaker: 1,
      // Existing minute totals also include test calls: 5 + 35 + 2 minutes today.
      minutesToday: 42,
    });
    expect(await agentStats('c1')).toEqual([
      { agentId: 'RT02', spokenName: 'Archie', dialed: 1, answered: 1, testCalls: 1 },
      { agentId: 'RT01', spokenName: 'Daniel', dialed: 145, answered: 75, testCalls: 0 },
    ]);

    const statsQueries = state.queries.filter((q) => q.includes('from "outbound_call_sessions"'));
    expect(statsQueries).toHaveLength(2);
    for (const q of statsQueries) {
      expect(q).not.toMatch(/\blimit\b/i);
      expect(q).not.toContain('"summary"');
      expect(q).not.toContain('"recording_url"');
    }
    expect(statsQueries[1]).not.toContain('"transcript"');
  });

  it('keeps the recent-call list capped and returns complete rows', async () => {
    for (let i = 0; i < 145; i += 1) session({ summary: 'summary ' + i });
    session({ campaignId: 'other' });
    const recent = await listSessions('c1');
    expect(recent).toHaveLength(100);
    expect(recent[0]).toMatchObject({ id: 'session-145', summary: 'summary 144' });
    expect(recent[99]!.id).toBe('session-46');
  });

  it('counts all live calls and all calls in the last hour', async () => {
    session({ status: 'dialing', createdAt: new Date(NOW.getTime() - 55 * 60_000) });
    session({ status: 'connected', testCall: true, createdAt: new Date(NOW.getTime() - 50 * 60_000) });
    session({ status: 'dialing', campaignId: 'other' });
    session({ status: 'failed', createdAt: new Date(NOW.getTime() - 61 * 60_000) });
    session({ createdAt: new Date(NOW.getTime() - 60 * 60_000) });
    for (let i = 0; i < 145; i += 1) session({ status: i % 2 ? 'ended' : 'failed' });

    expect((await listSessions('c1', true)).map((s) => s.id)).toEqual(['session-2', 'session-1']);
    expect(await activeCallCount('c1')).toBe(1);
    expect(await callsInLastHour('c1')).toBe(147);
    expect(await callsInLastHour('empty')).toBe(0);
  });

  it('loads every non-test session from the current Central day, including DST changes', async () => {
    session({ toNumber: 'before', createdAt: new Date('2026-12-30T05:59:59.999Z') });
    session({ toNumber: 'start', createdAt: new Date('2026-12-30T06:00:00.000Z') });
    for (let i = 0; i < 145; i += 1) session();
    session({ toNumber: 'test', testCall: true });
    session({ toNumber: 'other', campaignId: 'other' });
    session({ toNumber: 'next', createdAt: new Date('2026-12-31T06:00:00.000Z') });

    const today = await listTodayRedialSessions('c1', NOW);
    expect(today).toHaveLength(146);
    expect(today.map((s) => s.toNumber)).toContain('start');
    for (const excluded of ['before', 'test', 'other', 'next']) {
      expect(today.map((s) => s.toNumber)).not.toContain(excluded);
    }
    expect(Object.keys(today[0]!).sort()).toEqual(['answeredAt', 'createdAt', 'outcome', 'testCall', 'toNumber']);

    for (const [day, start, end] of [
      ['2026-03-08', '2026-03-08T06:00:00Z', '2026-03-09T05:00:00Z'],
      ['2026-11-01', '2026-11-01T05:00:00Z', '2026-11-02T06:00:00Z'],
    ]) {
      state.sqlite.exec('delete from outbound_call_sessions');
      const a = new Date(start!).getTime();
      const b = new Date(end!).getTime();
      session({ toNumber: 'before', createdAt: new Date(a - 1) });
      session({ toNumber: 'start', createdAt: new Date(a) });
      session({ toNumber: 'last', createdAt: new Date(b - 1) });
      session({ toNumber: 'next', createdAt: new Date(b) });
      const rows = await listTodayRedialSessions('c1', new Date(day + 'T18:00:00Z'));
      expect(rows.map((s) => s.toNumber).sort()).toEqual(['last', 'start']);
    }
  });

  it('prevents same-day redials even when the earlier answered call is older than the newest 100', async () => {
    insert(schema.outboundCallCampaigns, {
      id: 'c1', name: 'Campaign', status: 'running', killSwitch: false,
      config: { cadence: { concurrency: 4, callsPerHour: 120 } },
      createdAt: NOW, updatedAt: NOW,
    });
    const phones = {
      answered: '+15125559001',
      outcome: '+15125559002',
      yesterday: '+15125559003',
      test: '+15125559004',
      unanswered: '+15125559005',
      other: '+15125559006',
    };
    session({ toNumber: phones.answered, createdAt: new Date('2026-12-30T06:01:00Z'), answeredAt: new Date('2026-12-30T06:01:05Z') });
    session({ toNumber: phones.outcome, createdAt: new Date('2026-12-30T07:00:00Z'), outcome: 'pickup_hangup' });
    session({ toNumber: phones.yesterday, createdAt: new Date('2026-12-30T05:59:00Z'), answeredAt: new Date('2026-12-30T05:59:05Z') });
    session({ toNumber: phones.test, testCall: true, answeredAt: NOW });
    session({ toNumber: phones.unanswered, outcome: 'no_answer' });
    session({ toNumber: phones.other, campaignId: 'other', answeredAt: NOW });
    for (let i = 0; i < 145; i += 1) session({ outcome: 'no_answer', createdAt: new Date('2026-12-30T20:00:00Z') });
    for (const phone of Object.values(phones)) lead(phone);

    await runOutboundCampaignsOnce();
    expect(state.considered.sort()).toEqual([phones.yesterday, phones.test, phones.unanswered, phones.other].sort());
  });

  it('enforces the hourly calling limit after more than 100 calls', async () => {
    insert(schema.outboundCallCampaigns, {
      id: 'c1', name: 'Campaign', status: 'running', killSwitch: false,
      config: { cadence: { concurrency: 4, callsPerHour: 120 } },
      createdAt: NOW, updatedAt: NOW,
    });
    for (let i = 0; i < 145; i += 1) session({ outcome: 'no_answer' });
    lead('+15125559007');
    await runOutboundCampaignsOnce();
    expect(state.considered).toEqual([]);
  });
});
