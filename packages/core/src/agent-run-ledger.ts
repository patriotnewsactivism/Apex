// Per-run output ledger auto-write (overhaul Phase 5 gap closure).
//
// Phase 5 built the ledger table and the judging logic but left recording
// as an API seam: nothing wrote a row when an agent run actually finished.
// This module is the runtime writer. TaskQueue.complete()/fail() call it
// for every finished run, so a run ends with exactly one of:
//   - an artifact row (first result artifact, all refs in detail), or
//   - a metric row (when the caller supplies a real metric), or
//   - an explicit zero-output row (metric output_count = 0, reason in
//     detail) — flagged, never silently absent and never dressed up.
//
// Idempotency: the row id and run_key are deterministic in
// (taskId, attempt). Re-recording the same finished run — a retried
// complete() call, a replayed failure — hits the unique run_key index
// and writes nothing twice. A genuinely new attempt (retryCount moved)
// is a new run and gets its own row.
//
// The write is best-effort telemetry: it must never convert a finished
// task into a failed one. Callers wrap it; zero-output task detection in
// workforce-accountability remains the backstop if a write is lost.

import crypto from 'node:crypto';
import { agentRunOutputs, db } from '@workspace/db';
import { detectNonCompletion } from './non-completion.js';
import { assessRunOutput, normalizeCostRoute } from './workforce-accountability.js';

export type FinishedRunOutcome = 'done' | 'failed' | 'failed_retry_scheduled';

export interface FinishedRunInput {
  taskId: string;
  agentId: string;
  /** Attempt identity. TaskQueue passes the task retryCount at finish time. */
  attempt?: number;
  /** Explicit idempotency key; defaults to task:<id>:attempt:<n>. */
  runKey?: string;
  objective?: string | null;
  module?: string | null;
  outcome: FinishedRunOutcome;
  resultArtifacts?: string[] | null;
  artifactType?: string | null;
  artifactRef?: string | null;
  metricName?: string | null;
  metricValue?: number | null;
  provider?: string | null;
  model?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  costMicros?: number | null;
  /** Short failure reason for failed runs (truncated, never a stack dump). */
  error?: string | null;
}

export interface RunOutputRow {
  id: string;
  runKey: string;
  taskId: string;
  agentId: string;
  module: string | null;
  objective: string | null;
  artifactType: string | null;
  artifactRef: string | null;
  metricName: string | null;
  metricValue: number | null;
  costRoute: string;
  provider: string | null;
  model: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  costMicros: number;
  outcome: string;
  detail: Record<string, unknown>;
}

export function runKeyFor(taskId: string, attempt = 0): string {
  return `task:${taskId}:attempt:${Math.max(0, Math.floor(attempt))}`;
}

export function runOutputIdFor(runKey: string): string {
  return `aro_${crypto.createHash('sha256').update(runKey).digest('hex').slice(0, 32)}`;
}

/** Build the exact ledger row for a finished run. Pure; no I/O. */
export function buildRunOutputRow(input: FinishedRunInput): RunOutputRow {
  const runKey = input.runKey?.trim() || runKeyFor(input.taskId, input.attempt ?? 0);
  const artifacts = (input.resultArtifacts ?? []).filter(
    (a): a is string => typeof a === 'string' && a.trim().length > 0,
  );
  const artifactRef = input.artifactRef?.trim() || artifacts[0] || null;
  const artifactType = artifactRef ? (input.artifactType?.trim() || 'other') : null;
  const hasMetric =
    Boolean(input.metricName?.trim()) &&
    typeof input.metricValue === 'number' &&
    Number.isFinite(input.metricValue) &&
    input.metricValue !== 0;
  const hasOutput = Boolean(artifactRef) || hasMetric;
  const zeroReason = hasOutput
    ? null
    : input.outcome === 'done'
      ? 'task completed with no artifact or metric recorded'
      : 'task failed with no artifact';
  return {
    id: runOutputIdFor(runKey),
    runKey,
    taskId: input.taskId,
    agentId: input.agentId?.trim() || 'unassigned',
    module: input.module ?? null,
    objective: input.objective ? input.objective.slice(0, 500) : null,
    artifactType,
    artifactRef,
    // Explicit zero-output marker: output_count = 0 assesses as
    // zero-output (metric must be non-zero to count), so the absence is
    // recorded, not hidden.
    metricName: hasMetric ? (input.metricName as string).trim() : artifactRef ? null : 'output_count',
    metricValue: hasMetric ? (input.metricValue as number) : artifactRef ? null : 0,
    costRoute: normalizeCostRoute(null, input.provider, input.model),
    provider: input.provider ?? null,
    model: input.model ?? null,
    tokensIn: input.tokensIn ?? null,
    tokensOut: input.tokensOut ?? null,
    costMicros: Math.max(0, Math.round(input.costMicros ?? 0)),
    outcome: input.outcome,
    detail: {
      auto: true,
      source: 'agent_runtime',
      attempt: Math.max(0, Math.floor(input.attempt ?? 0)),
      zeroOutput: !hasOutput,
      ...(zeroReason ? { zeroOutputReason: zeroReason } : {}),
      ...(artifacts.length > 1 ? { resultArtifacts: artifacts } : {}),
      ...(input.error ? { error: input.error.slice(0, 300) } : {}),
    },
  };
}

/** Writer seam: returns 'inserted' or 'duplicate'. Tests inject memory. */
export type RunOutputWriter = (row: RunOutputRow) => Promise<'inserted' | 'duplicate'>;

export const dbRunOutputWriter: RunOutputWriter = async (row) => {
  const inserted = await db
    .insert(agentRunOutputs)
    .values(row)
    .onConflictDoNothing()
    .returning({ id: agentRunOutputs.id });
  return inserted.length > 0 ? 'inserted' : 'duplicate';
};

/** In-memory writer with the same uniqueness contract, for tests/harness. */
export function createInMemoryRunOutputWriter(): {
  writer: RunOutputWriter;
  rows: RunOutputRow[];
} {
  const rows: RunOutputRow[] = [];
  const seen = new Set<string>();
  return {
    rows,
    writer: async (row) => {
      if (seen.has(row.runKey) || seen.has(row.id)) return 'duplicate';
      seen.add(row.runKey);
      seen.add(row.id);
      rows.push(row);
      return 'inserted';
    },
  };
}

export interface RecordRunResult {
  id: string;
  runKey: string;
  inserted: boolean;
  deduped: boolean;
  zeroOutput: boolean;
  reason: string | null;
}

/**
 * Record one finished run exactly once. A replay of the same run returns
 * deduped: true and writes nothing. Throws only if the writer throws;
 * runtime callers treat that as best-effort telemetry failure.
 */
export async function recordFinishedRunOutput(
  input: FinishedRunInput,
  writer: RunOutputWriter = dbRunOutputWriter,
): Promise<RecordRunResult> {
  const row = buildRunOutputRow(input);
  const assessment = assessRunOutput(row);
  const outcome = await writer(row);
  return {
    id: row.id,
    runKey: row.runKey,
    inserted: outcome === 'inserted',
    deduped: outcome === 'duplicate',
    zeroOutput: assessment.zeroOutput,
    reason: assessment.reason,
  };
}

/** Shortest answer that counts as a written result. Below this a "done" run is
 * a status line, not a deliverable. */
export const WRITTEN_RESULT_MIN_CHARS = 400;

/** The written answer of a finished run, when it is one. Research, plans and
 * drafts are delivered as text on the task row, so without this every one of
 * them was flagged as having produced nothing. An answer that only says the
 * work could not be done stays flagged. */
export function writtenResultRef(taskId: string, result: string | null | undefined): string | null {
  const text = result?.trim() ?? '';
  if (text.length < WRITTEN_RESULT_MIN_CHARS) return null;
  if (detectNonCompletion(text)) return null;
  return `task:${taskId}#result`;
}

/** Map a task row (as TaskQueue sees it) to a finished-run record. */
export function finishedRunInputForTask(
  task: {
    id: string;
    title?: string | null;
    assignedAgentId?: string | null;
    createdByAgentId?: string | null;
    retryCount?: number | null;
    resultArtifacts?: string[] | null;
    result?: string | null;
    context?: Record<string, unknown> | null;
  },
  outcome: FinishedRunOutcome,
  extra: Partial<FinishedRunInput> = {},
): FinishedRunInput {
  const module =
    typeof task.context?.module === 'string' ? (task.context.module as string) : null;
  const written =
    outcome === 'done' && !task.resultArtifacts?.some((a) => a.trim())
      ? writtenResultRef(task.id, task.result)
      : null;
  return {
    taskId: task.id,
    agentId: task.assignedAgentId ?? task.createdByAgentId ?? 'unassigned',
    attempt: task.retryCount ?? 0,
    objective: task.title ?? null,
    module,
    outcome,
    resultArtifacts: task.resultArtifacts ?? null,
    ...(written ? { artifactType: 'written_result', artifactRef: written } : {}),
    ...extra,
  };
}
