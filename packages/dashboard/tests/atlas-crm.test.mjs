import test from 'node:test';
import assert from 'node:assert/strict';
import { atlasAttentionDeals, atlasPipelineRows } from '../src/components/atlas-crm-model.ts';

const deal = (id, nextStep, expectedCloseAt, amountUsd = 0) => ({ id, nextStep, expectedCloseAt, amountUsd });
const data = {
  stages: [
    { id: 'late', name: 'Negotiation', position: 2, deals: [deal('ready', 'Send revised quote', null)], totalUsd: 70 },
    { id: 'first', name: 'Qualified', position: 1, deals: [deal('l', '  ', '2026-12-20'), deal('e', null, '2026-12-10')], totalUsd: 30 },
  ],
  unassigned: { deals: [deal('u1', null, 'invalid'), deal('u2', null, null, 50)], totalUsd: 50 },
};

test('stage rollups retain real counts, sort stages, and expose unassigned deals', () => {
  assert.deepEqual(atlasPipelineRows(data), [
    { id: 'first', name: 'Qualified', dealCount: 2, totalUsd: 30 },
    { id: 'late', name: 'Negotiation', dealCount: 1, totalUsd: 70 },
    { id: 'unassigned', name: 'Unassigned', dealCount: 2, totalUsd: 50 },
  ]);
  assert.equal(data.stages[0].id, 'late', 'must not mutate the query cache');
  assert.equal(atlasPipelineRows({ stages: [], unassigned: { deals: [], totalUsd: 0 } }).length, 0);
});

test('review queue includes only unset next steps, ranks dates and then value', () => {
  assert.deepEqual(atlasAttentionDeals(data).map((entry) => entry.id), ['e', 'l', 'u2', 'u1']);
  assert.equal(atlasAttentionDeals({
    stages: [], unassigned: { deals: Array.from({ length: 10 }, (_, i) => deal(String(i), null, null)), totalUsd: 0 },
  }).length, 5);
});
