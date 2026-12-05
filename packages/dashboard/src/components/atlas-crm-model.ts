import type { CrmDeal, CrmPipelineBoard } from '../lib/api.js';

export function atlasPipelineRows(board: CrmPipelineBoard) {
  const rows = [...board.stages]
    .sort((left, right) => left.position - right.position)
    .map((stage) => ({ id: stage.id, name: stage.name, dealCount: stage.deals.length, totalUsd: stage.totalUsd }));
  if (board.unassigned.deals.length) rows.push({
    id: 'unassigned',
    name: 'Unassigned',
    dealCount: board.unassigned.deals.length,
    totalUsd: board.unassigned.totalUsd,
  });
  return rows;
}

function dateKey(value: string | null): number {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
}

export function atlasAttentionDeals(board: CrmPipelineBoard): CrmDeal[] {
  return [...board.stages.flatMap((stage) => stage.deals), ...board.unassigned.deals]
    .filter((deal) => !deal.nextStep?.trim())
    .sort((left, right) =>
      (dateKey(left.expectedCloseAt) - dateKey(right.expectedCloseAt)) ||
      (right.amountUsd - left.amountUsd) ||
      left.id.localeCompare(right.id))
    .slice(0, 5);
}
