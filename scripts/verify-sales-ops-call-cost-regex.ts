/**
 * Guard: the /api/sales-ops/overview call-cost extraction can never 500 the
 * whole endpoint, and a failure that does slip through is diagnosable.
 *
 * Root cause (reproduced against a real Postgres 16 + pgbouncer in
 * transaction-pooling mode, matching production's exact client config —
 * prepare:false, see lib/db/src/client.ts): CALL_COST_PATTERN used to be
 * 'Cost: \\$([0-9.]+)'. That pattern is unanchored, and vapi.ts appends the
 * LLM-generated call summary to the SAME log line right after the cost. If
 * the summary ever contained its own "Cost: $<digits/dots>"-shaped text (a
 * price or version number the model mentioned), the old capture group would
 * swallow a second '.' — e.g. "4.12.34" — and Postgres rejected that with
 * `invalid input syntax for type double precision` on the ::float8 cast.
 * Postgres has no per-row fallback for a failed cast, so that one row 500'd
 * every metric on the page (leads/emails/campaigns/autonomy), not just the
 * cost figure, because they all ride in the same Promise.all.
 *
 * Separately, the error that reached the operator was Drizzle's generic
 * "Failed query: <sql>\nparams: <params>" wrapper, not the actual Postgres
 * message — the real cause lives on `.cause` and nothing surfaced it. Fixed
 * alongside the regex so the next unexpected failure is diagnosable from the
 * API response instead of requiring a live reproduction to even see what
 * broke.
 *
 * Source-structural for the route wiring (no live Postgres in CI) plus
 * direct execution of the pure errorMessage() export. (CALL_COST_PATTERN was
 * removed when call metrics moved to call_outcomes; see the structural checks.)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.GITHUB_WORKSPACE ?? path.resolve(here, '..');

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    console.log(`  ✅ ${label}`);
    return;
  }
  failures += 1;
  console.error(`  ❌ ${label}`);
  if (detail !== undefined) console.error(`     ${JSON.stringify(detail)}`);
}

function read(relative: string): string {
  return fs.readFileSync(path.join(root, relative), 'utf8');
}

async function main(): Promise<void> {
  console.log('Verifying the sales-ops call-cost regex and error surfacing...\n');

  const route = read('packages/api-server/src/routes/sales-ops.ts');

  // ── Source-structural: the fragile shape must be gone ────────────────────
  // Since the Dec 22, 2026 Contabo reconcile (#451), call metrics no longer
  // regex free-text log lines at all: they aggregate call_outcomes, the
  // canonical one-row-per-call record (cost_usd is a numeric column). That
  // removes the "Cost: $0.12.34" ::float8 failure at its root, so the guard
  // now asserts the regex path cannot come back and the structured path stays.
  check(
    'no cost value is extracted from free-text log lines with substring()/regex',
    !/substring\(\$\{logs\.message\}/.test(route) && !/CALL_COST_PATTERN/.test(route),
  );
  check(
    'call spend is summed from the structured call_outcomes.cost_usd column',
    /sum\(\$\{callOutcomes\.costUsd\}\)/.test(route),
  );
  check(
    'every catch block in this file uses errorMessage(), not a bare err.message (at least the original /overview, /call, /automate)',
    !/res\.status\(500\)\.json\(\{ error: err instanceof Error/.test(route) &&
      (route.match(/error: errorMessage\(err\)/g) ?? []).length >= 3,
  );

  check(
    'raw SQL FILTERs never interpolate a Date object directly',
    !/\$\{logs\.timestamp\}\s*>=\s*\$\{dayStart\}/.test(route) &&
      !/\$\{callOutcomes\.createdAt\}\s*>=\s*\$\{dayStart\}/.test(route),
  );
  check(
    'the shared day boundary is encoded once as ISO text and cast explicitly to timestamptz',
    /const dayStartIso = dayStart\.toISOString\(\)/.test(route) &&
      /const dayEndIso = dayEnd\.toISOString\(\)/.test(route) &&
      /CAST\(\$\{dayStartIso\} AS timestamptz\)/.test(route) &&
      /CAST\(\$\{dayEndIso\} AS timestamptz\)/.test(route),
  );

  check(
    'call metrics are isolated so one aggregate failure cannot blank the entire Sales Ops overview',
    /const callMetricsPromise = \(async \(\) => \{/.test(route) &&
      /console\.error\('\[sales-ops\] call metrics unavailable:'/.test(route) &&
      /return \[emptyCallMetrics\];/.test(route) &&
      /callMetricsPromise,/.test(route),
  );

  // ── Pure exports: run them, don't just read them ──────────────────────────
  const mod = (await import(
    path.join(root, 'packages/api-server/src/routes/sales-ops.ts')
  )) as typeof import('../packages/api-server/src/routes/sales-ops.js');
  const { errorMessage } = mod;

  // ── errorMessage: prefers the wrapped driver error's real message ────────
  const wrapped = new Error("Failed query: select ... params: apex-sales-001");
  (wrapped as { cause?: unknown }).cause = new Error(
    'invalid input syntax for type double precision: "0.12.34"',
  );
  check(
    'errorMessage() surfaces the real cause instead of the generic query-dump wrapper',
    errorMessage(wrapped) === 'invalid input syntax for type double precision: "0.12.34"',
    { got: errorMessage(wrapped) },
  );
  const plain = new Error('some other failure');
  check(
    'errorMessage() falls back to err.message when there is no cause',
    errorMessage(plain) === 'some other failure',
  );
  check(
    'errorMessage() falls back to String(err) for a non-Error throw',
    errorMessage('boom') === 'boom',
  );

  if (failures > 0) {
    console.error(`\n${failures} sales-ops-call-cost-regex check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll sales-ops-call-cost-regex checks passed.');
}

main();
