/**
 * Briefing guard. Pure only: proves counter/headline reconciliation to the
 * shared record predicate, dedupe, timezone/DST windows, empty vs
 * unavailable, and week outcome ranking on crafted rows, plus source-checks
 * the wiring. Never touches Postgres.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  briefingWindow,
  buildBriefing,
  isValidTimezone,
  leadDedupeKey,
  selectBriefingRecords,
  type BriefingFacts,
} from '../packages/core/src/crm/briefing.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.GITHUB_WORKSPACE ?? path.resolve(here, '..');
const read = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');
const d = (iso: string): Date => new Date(iso);
const TZ = 'America/Chicago';

// 2026-12-05 is a Saturday; week window is Mon 2026-11-30 .. Mon 2026-12-07 local.
const now = d('2026-12-05T18:00:00Z'); // 12:00 CST
const today = briefingWindow('today', now, TZ);
const week = briefingWindow('week', now, TZ);
assert.equal(today.from.toISOString(), '2026-12-05T06:00:00.000Z');
assert.equal(today.to.toISOString(), '2026-12-06T06:00:00.000Z');
assert.equal(week.from.toISOString(), '2026-11-30T06:00:00.000Z');
assert.equal(week.to.toISOString(), '2026-12-07T06:00:00.000Z');

// DST: spring-forward day is 23h, fall-back day is 25h in America/Chicago.
const spring = briefingWindow('today', d('2026-03-08T18:00:00Z'), TZ);
assert.equal((spring.to.getTime() - spring.from.getTime()) / 3_600_000, 23);
const fall = briefingWindow('today', d('2026-11-01T18:00:00Z'), TZ);
assert.equal((fall.to.getTime() - fall.from.getTime()) / 3_600_000, 25);
assert.equal(isValidTimezone(TZ), true);
assert.equal(isValidTimezone('Not/AZone'), false);

const facts: BriefingFacts = {
  calls: [
    { id: 'c1', callId: 'call-1', disposition: 'appointment_booked', customerName: 'A', customerNumber: '+1', createdAt: d('2026-12-05T15:00:00Z') },
    // Duplicate provider row for the same call: counts once.
    { id: 'c1b', callId: 'call-1', disposition: 'appointment_booked', customerName: 'A', customerNumber: '+1', createdAt: d('2026-12-05T15:01:00Z') },
    { id: 'c2', callId: 'call-2', disposition: 'voicemail', customerName: null, customerNumber: '+2', createdAt: d('2026-12-05T16:00:00Z') },
    { id: 'c3', callId: 'call-3', disposition: 'no_answer', customerName: null, customerNumber: '+3', createdAt: d('2026-12-05T16:30:00Z') },
    // Requested, never dialed: not attempted.
    { id: 'c4', callId: 'call-4', disposition: 'failed_to_dial', customerName: null, customerNumber: '+4', createdAt: d('2026-12-05T17:00:00Z') },
    // Yesterday local (23:30 CST Dec 4): outside today, inside week.
    { id: 'c5', callId: 'call-5', disposition: 'callback_requested', customerName: null, customerNumber: '+5', createdAt: d('2026-12-05T05:30:00Z') },
  ],
  contacts: [
    { id: 'k1', label: 'Kim', source: 'import', city: 'Houston', status: 'active', createdAt: d('2026-12-05T15:00:00Z') },
    { id: 'k2', label: 'Kai', source: 'import', city: null, status: 'active', createdAt: d('2026-12-05T15:30:00Z') },
    { id: 'k3', label: 'Archived', source: 'import', city: null, status: 'archived', createdAt: d('2026-12-05T15:45:00Z') },
  ],
  leads: [
    { id: 'l1', companyName: 'Acme', website: 'https://www.acme.com/about', city: 'Houston', source: 'osm', discoveredAt: d('2026-12-05T14:00:00Z'), createdAt: d('2026-12-05T14:00:00Z'), qualifiedAt: d('2026-12-05T17:00:00Z'), pipelineState: 'QUALIFIED' },
    // Same domain rediscovered today: still one unique lead.
    { id: 'l2', companyName: 'Acme Inc', website: 'acme.com', city: 'Houston', source: 'osm', discoveredAt: d('2026-12-05T15:00:00Z'), createdAt: d('2026-12-05T15:00:00Z'), qualifiedAt: null, pipelineState: 'DISCOVERED' },
    { id: 'l3', companyName: 'Beta', website: null, city: 'Houston', source: 'osm', discoveredAt: d('2026-12-05T14:30:00Z'), createdAt: d('2026-12-05T14:30:00Z'), qualifiedAt: null, pipelineState: 'DISCOVERED' },
    // Found last week, rediscovered today: counts in the earliest window only.
    { id: 'l4', companyName: 'Gamma', website: 'gamma.example', city: 'Dallas', source: 'web', discoveredAt: d('2026-11-20T14:00:00Z'), createdAt: d('2026-11-20T14:00:00Z'), qualifiedAt: null, pipelineState: 'DISCOVERED' },
    { id: 'l5', companyName: 'Gamma', website: 'https://gamma.example', city: 'Dallas', source: 'web', discoveredAt: d('2026-12-05T14:00:00Z'), createdAt: d('2026-12-05T14:00:00Z'), qualifiedAt: null, pipelineState: 'DISCOVERED' },
  ],
  emails: [
    { id: 'e1', subject: 'Hi', status: 'delivered', createdAt: d('2026-12-04T15:00:00Z'), deliveredAt: d('2026-12-05T15:00:00Z') },
    { id: 'e2', subject: 'Queued', status: 'queued', createdAt: d('2026-12-05T15:00:00Z'), deliveredAt: null },
    { id: 'e3', subject: 'Sent', status: 'sent', createdAt: d('2026-12-05T16:00:00Z'), deliveredAt: null },
  ],
  deals: [
    { id: 'deal1', name: 'Won deal', status: 'won', closedAt: d('2026-12-02T15:00:00Z'), source: 'outbound' },
    { id: 'deal2', name: 'Open deal', status: 'open', closedAt: null, source: null },
  ],
};

assert.equal(leadDedupeKey(facts.leads![0]), 'domain:acme.com');

const briefing = buildBriefing(facts, 'today', today, TZ, now);
assert.equal(briefing.status, 'ok');
assert.deepEqual(briefing.counters, {
  callsAttempted: 3, // call-1, call-2, call-3 (failed_to_dial excluded, dup deduped)
  callsAnswered: 2, // appointment + voicemail; no_answer is not answered
  contactsAdded: 2, // archived excluded
  uniqueLeadsFound: 2, // Acme (deduped) + Beta; Gamma's earliest is last week
});
assert.ok(briefing.counters.callsAttempted! >= briefing.counters.callsAnswered!);

// Reconciliation: every counter/headline equals its drill record count.
const counterKinds = {
  callsAttempted: 'calls_attempted', callsAnswered: 'calls_answered',
  contactsAdded: 'contacts_added', uniqueLeadsFound: 'leads_found',
} as const;
for (const [key, kind] of Object.entries(counterKinds)) {
  assert.equal(
    selectBriefingRecords(facts, today, { kind: kind as never })?.length,
    briefing.counters[key as keyof typeof briefing.counters],
    `${key} reconciles to records`,
  );
}
for (const headline of briefing.headlines) {
  assert.equal(
    selectBriefingRecords(facts, today, headline.drill)?.length,
    headline.count,
    `headline "${headline.text}" reconciles`,
  );
}
const houston = briefing.headlines.find((h) => h.area === 'Houston');
assert.equal(houston?.text, '2 new leads found in Houston via osm');
// Found vs verified and requested vs delivered stay separate.
assert.equal(selectBriefingRecords(facts, today, { kind: 'leads_verified' })?.length, 1);
assert.equal(selectBriefingRecords(facts, today, { kind: 'emails_delivered' })?.length, 1);
assert.equal(selectBriefingRecords(facts, today, { kind: 'emails_requested' })?.length, 2);
assert.ok(briefing.headlines.some((h) => h.text === '1 call reached voicemail'));

// Week: outcomes ranked ahead of volume, at most 3, totals underneath.
const weekBriefing = buildBriefing(facts, 'week', week, TZ, now);
assert.deepEqual(
  weekBriefing.outcomes.map((o) => o.id),
  ['deals-won', 'appointments-booked', 'leads-qualified'],
);
assert.equal(weekBriefing.counters.callsAttempted, 4); // + yesterday's callback
for (const outcome of weekBriefing.outcomes) {
  assert.equal(selectBriefingRecords(facts, week, outcome.drill)?.length, outcome.count);
}
// No padding: a week with only volume gets no outcomes.
const volumeOnly = buildBriefing(
  { ...facts, deals: [], calls: facts.calls!.filter((c) => c.disposition !== 'appointment_booked'),
    leads: facts.leads!.map((l) => ({ ...l, qualifiedAt: null })) },
  'week', week, TZ, now,
);
assert.equal(volumeOnly.outcomes.length, 0);

// Empty vs unavailable: true zero is no_activity; a failed source is null.
const empty = buildBriefing(
  { calls: [], contacts: [], leads: [], emails: [], deals: [] }, 'today', today, TZ, now,
);
assert.equal(empty.status, 'no_activity');
assert.deepEqual(empty.counters, {
  callsAttempted: 0, callsAnswered: 0, contactsAdded: 0, uniqueLeadsFound: 0,
});
const partial = buildBriefing({ ...facts, calls: null }, 'today', today, TZ, now);
assert.equal(partial.counters.callsAttempted, null);
assert.equal(partial.counters.callsAnswered, null);
assert.equal(partial.counters.contactsAdded, 2); // other sections intact
assert.equal(selectBriefingRecords({ ...facts, calls: null }, today, { kind: 'calls_attempted' }), null);
const allDown = buildBriefing(
  { calls: null, contacts: null, leads: null, emails: null, deals: null }, 'today', today, TZ, now,
);
assert.equal(allDown.status, 'unavailable');

// Timezone boundary: 05:59:59Z is 23:59:59 CST yesterday; 06:00:00Z is today.
const boundary: BriefingFacts = {
  ...facts,
  contacts: [
    { id: 'b1', label: 'Before', source: null, city: null, status: 'active', createdAt: d('2026-12-05T05:59:59Z') },
    { id: 'b2', label: 'At', source: null, city: null, status: 'active', createdAt: d('2026-12-05T06:00:00Z') },
  ],
};
assert.deepEqual(
  selectBriefingRecords(boundary, today, { kind: 'contacts_added' })?.map((r) => r.id),
  ['b2'],
);

// Wiring source checks.
assert.match(read('packages/api-server/src/index.ts'), /app\.use\('\/api\/briefing', createBriefingRouter\(\)\)/);
assert.match(read('packages/core/src/crm/index.ts'), /export \* from '\.\/briefing\.js'/);
assert.match(read('packages/dashboard/src/App.tsx'), /<BriefingStrip \/>/);
assert.match(read('packages/dashboard/src/lib/api.ts'), /briefing: \{/);
const strip = read('packages/dashboard/src/components/BriefingStrip.tsx');
assert.match(strip, /prefers-reduced-motion/);
assert.doesNotMatch(strip, /<marquee/i);

console.log('verify-briefing: ok');
