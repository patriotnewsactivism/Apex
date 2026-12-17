# APEX Production Operations Runbook

This runbook governs ordinary APEX production releases, verification, rollback, and first-response incident handling.

APEX production runs in Docker Compose on **Contabo**, behind `https://apex.donmatthews.live`. Railway, Google Cloud Run, and AWS Lightsail/CodeBuild are historical only. The Vercel check covers a dashboard build, not the production backend.

## Operating principles

1. Confirm the existing Contabo Compose target, reviewed SHA, and database target from current approved operator records. Do not guess or substitute another host.
2. Require explicit deployment/rollback approval and green CI for the exact reviewed commit. A GitHub merge alone does not prove a rollout.
3. Verify the running image, public `/health.build.sha`, authenticated queue health, and the changed behavior before reporting success.
4. Never print secrets or restart the stack merely to diagnose a read-only issue.

## Autonomous tool and capacity recovery

For `Runtime provenance gate blocked`, inspect the exact rejection reasons
before changing configuration. Health and the gate resolve a known
`APEX_BUILD_SHA`; the older Railway commit fallback is legacy compatibility only.
Never fabricate a SHA to clear the check. The image pins the canonical and agent workspace roots to `/app`;
source edits belong in `packages/*/src` or `lib/db/src`, not `node_modules`.

The gate also requires `DATABASE_URL`, a durable artifact destination (`APEX_ARTIFACT_DIR` on a mounted path or `APEX_ARTIFACT_BUCKET`), and a durable audit write. Verify those on the existing Contabo service. See [deploy provenance](deploy-provenance.md).

`health_check` and the API health monitor label key presence as `configured`.
They report degraded when the local routing capacity check finds no usable
route, or when no capacity source is available. This check includes budget,
pacing and reliability cooldowns, including cooldowns after empty completions;
it does not send an inference request. Use authenticated `/api/health/detail`
to inspect capacity and provider state. A configured key does not prove a
provider has remaining quota.

## Required release configuration

Confirm the approved Contabo host and existing Compose project and service, container/image identity, durable mounts and rollback image. Keep proxy, secrets, database, and environment settings unchanged unless separately approved. Pass the reviewed commit as `APEX_BUILD_SHA` at image build time.

The [Contabo search rollout runbook](../deploy/contabo/searxng/RUNBOOK.md) records the Compose conventions for that feature. Its search-specific steps are not a generic release script.
## Preflight

Before a production release:

```bash
git fetch origin
git status --short
git rev-parse HEAD
pnpm install --frozen-lockfile
pnpm run typecheck:production
pnpm run build
```

Confirm:

- working tree is clean;
- `HEAD` is the intended reviewed release SHA;
- CI for the release state is green;
- no unresolved high-severity production issue makes rollout unsafe;
- the authorized operator can identify the existing Contabo Compose service, its running image and last known-good image;
- required deployment environment variables are present by name;
- any required new runtime secret has already been configured through the approved secret-management path.

Do not dump environment variables or secret values to prove configuration.

## Production deploy

After approval, use the existing Contabo Compose deployment process and build the repository `Dockerfile` from the exact reviewed commit. Record the previous image as a rollback target before replacing it. Change only the intended APEX service. Do not run historical Railway or Cloud Run deploy commands as a fallback.

Check Compose service state and targeted startup logs, then perform the verification below. If the target or rollback image is uncertain, stop rather than substituting a host or restarting unrelated services.

## Production verification

Inspect the public health endpoint, then the authenticated operational snapshot:

```bash
curl -fsS https://apex.donmatthews.live/health
curl -fsS -H "Authorization: Bearer $APEX_ADMIN_TOKEN" \
  https://apex.donmatthews.live/api/health/detail
```

Public `GET /health` returns only `status` and `build` (sha/version, start, uptime)
and HTTP 503 when the task queue is provably broken. Account IDs, environment names,
balances, spend, caps, and worker IDs are only
on `GET /api/health/detail`.

Required release evidence includes:

- public HTTP success;
- public `build.sha` equals the exact release commit;
- authenticated `taskQueue.verdict` is healthy;
- no new repeated queue failures are accumulating;
- LLM capacity state is understood if degraded (see below; read it from
  `/api/health/detail`);
- the changed user/operator path works in a real smoke test.

### Reading `llmCapacity.state`

The four values are not degrees of the same thing. Two of them mean the
workforce has stopped:

| `state` | Meaning | Is work being claimed? |
|---|---|---|
| `available` | No capacity constraint. | Yes |
| `paced` | One or more individual providers are resting or capped. | **Yes** — other providers still serve |
| `workforce_paused` | The workspace-wide daily allowance is exhausted. | **No** — every agent stops |
| `capped` | A hard total or per-provider cap is reached. | **No** |

`workforce_paused` reports the same conditions `llmCapacityAvailableNow()`
gates on, which stop task claiming for every agent in the process. There are
two of them — the token pacing window and the request pacing window — and
either alone parks the workforce. It typically clears at the 00:00 UTC
allowance reset; `nextResumeAt` gives the time.

This distinction is not cosmetic. Before 2026-09-08, `paced` covered both the
benign per-provider case and the total stall, and a 64-minute production
outage was invisible: `status: ok`, `taskQueue.verdict: ok`, zero failures, a
healthy poll loop, and `tasksClaimed` frozen. `workforceParkedUntil` does not
help here — it reports the base-agent shared latch and stays `null` when the
workspace allowance is the cause. `scripts/verify-capacity-observability.ts`
guards the distinction in CI.

**A stalled workforce looks healthy.** When triaging "APEX is doing nothing",
`tasksClaimed` failing to advance over a 2-minute sample is the symptom;
`llmCapacity.state` is the cause. Neither `status` nor `verdict` will tell you.

### Reading `llmRequests` (burn rate)

APEX's provider allowance is rationed per **request**, not per token: the
OpenRouter free tier permits a fixed number of calls per account per UTC day
regardless of their size. Every cap and pause in the process was denominated
in tokens until 2026-09-12, so the number that was actually running out was
counted nowhere. APEX was issuing roughly 5,000 requests/day against a
3,000/day ceiling and nothing reported it.

Authenticated `GET /api/health/detail` carries the figure (also on `GET /api/spend`).
It is not on public `GET /health`. A burn rate nobody with admin auth can see
is how the overrun went unnoticed:

| Field | Meaning |
|---|---|
| `used` | Requests spent today (UTC), **including failed ones** — a 429 or a timeout spent the allowance too |
| `cap` | The cap actually ENFORCED: `min(configuredCap, observedAccounts x 1,000)`. A value below `configuredCap` is the clamp working, not a bug |
| `configuredCap` | `APEX_REQUEST_CAP_TOTAL`, default 2000. What was asked for, before the clamp |
| `observedAccounts` | Distinct OpenRouter accounts the credit probe resolved, or `null` while it has not reported — in which case `cap` equals `configuredCap` |
| `projected` | Requests/day at today's rate. **This is the number to compare against the provider allowance.** `null` before 00:15 UTC, when too little has elapsed to extrapolate honestly |
| `releasedSoFar` | How much of the cap the pacing ramp has released so far today |
| `lastMinute` / `ratePerMinute` | Requests in the last 60s against the short-window limit. **Watch this, not just `used`** — a day fully under budget can still be spent in half an hour |
| `accounts[]` | Per-KEY split. The active OpenRouter roster reads `OPENROUTER_FREE_API_KEY`, `OPENROUTER_API_KEY`, `OPENROUTER_API_KEY_2`, and `OPENROUTER_API_KEY_4`. Env names holding the same key collapse into one row. Two rows can still be one account — read `openRouterAccount` for that |
| `accounts[].requests` | What this KEY served. Not a capacity figure on its own |
| `accounts[].openRouterAccount` | Which OpenRouter user the key belongs to (`oracct_…`, or `null` before the credit probe resolves it). **Rows sharing this value share one 1,000/day bucket** |
| `accounts[].accountRequests` | Requests today across every key on that account — what the free tier actually meters, and the number credentials are sorted on. Compare THIS between distinct `openRouterAccount` values to judge balance |
| `persistence` | `memory-only` means a restart reset today's count; a deploy would then hand the workforce a fresh full allowance |

**Cadence x maxPerRun is the demand knob.** A job's cost is its firings per day
multiplied by how many tasks each firing creates, and the second factor is the
one that hides: `system-delegation-followup` at `*/20` with `maxPerRun: 8` was
576 task-creations/day on its own. When the budget binds and the workforce sits
in `workforce_paused`, cutting `maxPerRun` reduces demand without delaying
anything, whereas stretching cadence alone leaves each firing as expensive as
before. A change to either is inert unless `systemDefinitionVersion` on that job
also goes up — the sync block skips rows whose version has not increased, and a
job with no version at all is never synced.

There are two limits and they protect against different things. The daily cap
bounds the day's total; the short-window limit (`APEX_REQUEST_RATE_PER_MIN`,
default 15) bounds any single minute. On 2026-09-12 only the first existed, and
APEX issued 1,388 requests in 26 minutes — comfortably under the day's budget,
and enough to trip OpenRouter's own per-minute limiter and park every provider
until the UTC reset.

**The cap is clamped to the accounts actually observed.** `llmRequests.cap` is
`min(configuredCap, observedAccounts x 1,000)`; `/health` reports both halves so
a number that disagrees with configuration explains itself. The clamp only ever
lowers the ceiling, and only on real probe data — a probe that has not reported
leaves the configured value alone, so a network hiccup cannot starve the
workforce by pretending there are fewer accounts than there are.

This exists because the request ledger fingerprints KEYS while OpenRouter meters
ACCOUNTS. On 2026-09-14 the credit probe found **3 live keys across 2 accounts**
(`OPENROUTER_FREE_API_KEY` and `OPENROUTER_API_KEY_2` share one), so a cap of
2,800 exceeded the true ceiling of 2,000 and APEX would have spent the
difference collecting 429s while its own budget still showed headroom. Read
`providerCredits.uniqueAccounts` and `sharedQuota` to see the real picture; a
new key raises the ceiling only if it belongs to a NEW account.

**The same mapping is what the load balancer levels.** The credit probe
publishes each key’s account to the ledger, so `accountRequests` — the number
credentials are sorted on — counts the whole bucket rather than the one key.
Without it a user holding two keys is asked for twice the work of a user holding
one, and the extra lands on the more exhausted of the two: measured the same day
at 14:30 UTC, **508 + 508 = 1,016 requests through a 1,000/day account while the
other sat at 737**, 263 short of its own ceiling. On `/health`, two
`accounts[]` rows carrying the same `openRouterAccount` are one bucket, and both
report that bucket’s combined `accountRequests`. A key the probe has not
resolved stays its own account — guessing a grouping would halve the capacity of
a workspace whose keys really are independent.

Per-account daily ceilings are deliberately **not** enforced as a second gate.
The total cap already bounds the day at `observedAccounts x 1,000`, and stacking
a second paced window on top would park accounts that the ramp had simply not
caught up with yet. Even distribution is what keeps each bucket under its own
ceiling; if `accounts[]` shows one `openRouterAccount` far ahead of another,
that is the ordering regressing, not a missing cap.

**Free throughput scales with ACCOUNTS, not models.** OpenRouter's free
allowance is a per-account daily request budget shared across every `:free`
model at once — confirmed live on 2026-09-12 by an HTTP 429 carrying
`free-models-per-day-high-balance`, `X-RateLimit-Limit: 1000` and
`limit_source: openrouter_free_tier_daily`. Adding more free *models* buys
nothing against it (all three rungs went into cooldown together, because they
draw on one bucket); adding a key for another account buys a whole extra
1,000/day. `OPENROUTER_API_KEY_4` is the remaining optional independent-account
slot; `OPENROUTER_API_KEY_3` is deliberately absent because it duplicated the
free-key account. Any new slot has to hold a key from an
account APEX does not already hold: a second key on an existing account raises
neither the ceiling nor the throughput, and `providerCredits.sharedQuota: true`
is how that mistake announces itself.

The ordinary OpenRouter roster is free-only; `OPENROUTER_API_KEY_4` is also the
single explicit FlashX paid-continuity credential. The $10 historical deposit
on other qualifying accounts exists only to lift their `:free` tier from
~200/day to 1,000/day. Spending those balances on paid tokens is how the retired
chain reached HTTP 402 on 2026-09-12 while three accounts' free allowance sat
unused. A 402 now excludes the resolved account — every sibling key and route —
for six hours (or longer `Retry-After`) and rotates. Daily free-quota responses
exclude it until UTC midnight. These exclusions persist in `component_health`
across restarts and are reported by authenticated
`GET /api/health/providers`.

Note also that some free models are gated: `thinkingmachines/inkling:free` and
`inkling-small:free` return `403 — only available on agentic harnesses` for
direct API use, and need the app registered at openrouter.ai/apps.

Credentials are tried **least-loaded first**, so several accounts share a quota
instead of the first one absorbing everything. Before that change one key took
1,299 of 1,388 requests (94%) and was driven past its daily limit while the
other two sat on 15 and 52 — three accounts delivering barely one account's
worth. "Least-loaded" is measured per ACCOUNT (see the clamp section above), so
compare `accounts[].accountRequests` between distinct `openRouterAccount`
values; comparing `requests` between rows that share one account will always
look lopsided and mean nothing.

Exceeding the cap shows as `llmCapacity.state: capped`; running ahead of the
pacing ramp shows as `workforce_paused`. Neither is an outage — the ramp
releases more allowance continuously, so a paced workforce resumes on its own.

To raise or remove the budget, set `APEX_REQUEST_CAP_TOTAL` (`0` disables it).

Per-account caps (`APEX_REQUEST_CAPS`) are written against env var **names**,
since that is what an operator can see, but they resolve to the account that
key belongs to. When several names hold one key the strictest cap among them
applies to the account as a whole — summing them would authorize more than the
account actually allows, which is the failure the key-based grouping exists to
prevent. Read the `accounts[]` labels on authenticated `GET /api/health/detail` to see which names APEX has
resolved to the same account before setting them.

`scripts/verify-request-budget.ts` guards the accounting in CI.

### Reading `llmSpend` (paid telemetry)

`llmSpend` is now **observability, not an APEX routing gate** for the reviewed
`z-ai/glm-5.3-flashx` continuity route.

FlashX is eligible whenever `OPENROUTER_API_KEY` is configured. APEX does not
apply its legacy paid activation flag, daily spend ceiling, spend pacing, free
request caps, workspace token cap, provider token cap, or the 4,500-attempt
free/BYOK emergency ceiling to FlashX. OpenRouter/Z.ai account balance,
provider-side rate limits, request failures, and reliability cooldowns remain
authoritative. FlashX receives the full normal conversation history instead of
the smaller free/BYOK history trim; provider-side context limits remain the hard
boundary.

The spend ledger still records settled provider cost and exposes burn-rate data
through authenticated `GET /api/health/detail`, `/api/spend`, and Revenue Operations. Its snapshot includes
`enforced: false` so operators and UIs can distinguish telemetry targets from
routing controls. Historical `capUsd`, `releasedUsd`, `state`, and
`resumeAt` fields are retained for compatibility; they must not be interpreted
as reasons FlashX was removed from routing.

Current OpenRouter list-price fallback in code for FlashX is $0.37/M input and
$1.25/M output tokens. OpenRouter's settled response cost is used when present.

### Reading `providerCredits`

`providerCredits` reports the upstream OpenRouter account balance used by the
paid FlashX continuity route. A positive APEX health state does not guarantee
provider credit; HTTP 402 from OpenRouter is still authoritative.

Current runtime routing order:

1. `nvidia/nemotron-3-super-120b-a12b:free`
2. `nvidia/nemotron-3.5-lightning:free`
3. `openrouter/free`
4. `nvidia/nemotron-3-ultra-550b-a55b:free`
5. direct Groq GPT-OSS 120B BYOK when enabled
6. direct Gemini 3.8 Flash BYOK when enabled
7. `deepseek/deepseek-v4-flash-0731` paid continuity when `APEX_PAID_FALLBACK_ENABLED=true`, on OpenRouter (`OPENROUTER_API_KEY_4`) (ADR-020). Apex no longer calls the Nous Portal provider — that access is cut off.

Qwen (QwenCloud, metered) is the LAST automatic route (operator decision 2026-10-10): the daily-allowance free chain runs first and Qwen is used only once every free pool is spent. Authenticated
`GET /api/health/detail` → `llmCapacity.paidFallback.routes` lists which paid
providers have a configured key; one entry means that provider carries all
paid traffic.

On 2026-09-12 the account held $20 of credits against $24.28 of usage. The
routing chain was paid-only, there was no free rung to fall through to, and
**every LLM request returned HTTP 402** while `/health` reported `status: ok`,
`taskQueue.verdict: ok`, 13 live agents and a healthy poll loop. Tasks were
being claimed and every one of them failed. That paid-only architecture is
retired. A 402 is now treated as an upstream capacity/billing failure; APEX can
continue through any other usable free/BYOK route, while FlashX remains the
final paid continuity route whenever its funded OpenRouter credential has
available provider-side credit.

The credits probe now asks **every live unique key**, not the first one it finds.
`loadedKeys` is how many distinct key strings are bound. `uniqueAccounts` is how
many distinct OpenRouter **users** those keys belong to (`oracct_<8 hex>` of
`creator_user_id`; never the raw user id). `sharedQuota: true` means two env
names are the same OpenRouter account and therefore share one 1,000/day `:free`
bucket — extra keys are not extra capacity.

At boot and on the cached ten-minute refresh, management-key balances are
matched to their inference accounts. A nonpositive balance excludes that
account from paid routing until a later positive probe; it does not by itself
remove the account's separately metered free allowance. An actual 402 remains
authoritative and creates the six-hour account-wide exclusion described above.

| Field | Meaning |
|---|---|
| `loadedKeys` | Distinct inference keys currently bound |
| `uniqueAccounts` | Distinct OpenRouter users those keys belong to |
| `sharedQuota` | `true` when `loadedKeys > uniqueAccounts` |
| `accounts[].env` | Env name(s) holding that key |
| `accounts[].account` | Public account identity (`oracct_…` or `keyfp_…` if OpenRouter omitted the user id) |
| `accounts[].dailyLimit` | OpenRouter-reported rate-limit `requests` for that key, when present |
| `management[]` | Optional management-key inventory. `liveInferenceKeyMatched` is whether this OpenRouter account listed a key APEX is actually using |

Optional management keys (`OPENROUTER_MGMT_KEY`, `_2`, `_3`, `_4`) are created at
https://openrouter.ai/settings/management-keys — one per independent OpenRouter
account. They cannot run completions. APEX uses them only to list that account's
inference keys. They never auto-create, disable, or rotate a production key.
Configure them through the approved runtime secret-management path. Do not paste management keys into chat.

| `status` | Meaning |
|---|---|
| `ok` | The most-alarming probed account is above $2. Informational only — production inference does not spend it. |
| `low` | Under $2. Informational only. Free `:free` routing is unaffected. |
| `exhausted` | At or below zero on at least one account. Free routing is unaffected. Paid models cannot be selected; APEX capacity-pauses if free capacity is also gone. |
| `unknown` | No key configured, or the lookup failed. `detail` says which |

The balance is cached for 10 minutes and fetched in the background: authenticated `GET /api/health/detail`
never awaits it, because a health endpoint that hangs on a third party is a
worse outage than the one it reports. The credits and key-identity endpoints
are account lookups, not generations, so they consume none of the daily request
allowance and are deliberately not counted in `llmRequests`.

### Reading `agentStatusCounts`

`error` in `agentStatusCounts` means **an agent's last task failed**. It does
not mean the agent is out of service, and it never did: the task queue does
not filter agents by status, so an agent showing `error` dequeues and executes
exactly like an idle one. The only other readers are a reporting count in
`tool-registry.ts` and the manual `POST /recover-workforce` reset.

Before 2026-09-12 that status was also sticky — `executeTask()` set it on
failure and only the *next* task's `setStatus('thinking')` cleared it, so on a
quiet queue an agent advertised `error` for hours after recovering. Three of
thirteen agents sat that way on build `3793abc` while `tasksClaimed` kept
climbing, which reads as a collapsing workforce and was not one. The polling
loop now clears a stale `error` in its idle branch, so it self-heals within
one poll cycle. `scripts/verify-agent-status-recovery.ts` guards this in CI.

**Do not diagnose a workforce outage from `agentStatusCounts` alone.** Whether
work is flowing is `taskQueue.tasksClaimed` advancing over a 2-minute sample —
claims are bursty and a shorter window reads as frozen.

When the change affects authentication, dashboard behavior, agent execution, provider routing, deployment, scheduler behavior, or a connector, smoke-test that specific path rather than relying only on `/health`.

Record any part that could not be verified.

## Rollback

With operator approval, restore the previous known-good image on the same Contabo Compose service, keeping the existing settings and mounts, then verify the public endpoint.

Do not rebuild an old mutable `latest` tag as a substitute for revision rollback.

A rollback is successful only when:

- the existing service is serving the intended prior image;
- `/health` returns successfully;
- the live `build.sha` is understood;
- the incident symptom is rechecked.

If rollback fails, preserve evidence and escalate rather than repeatedly changing infrastructure.

## Failed rollout response

If a new revision does not become healthy:

1. stop additional feature work;
2. record the intended SHA, live SHA, running image and Compose service state;
3. inspect startup/runtime logs without printing secrets;
4. determine whether failure is image/runtime, configuration, database, provider capacity, or external dependency related;
5. prefer rollback when the previous revision is known-good and the new release is causing production impact;
6. make one evidence-backed fix at a time;
7. rerun CI/build/provenance checks before redeploying.

Do not declare the issue fixed until production traffic verifies the correction.

## Incident first response

For a production incident, establish these facts first:

```text
Current public /health status
Current live build.sha
Expected/last known-good SHA
Task queue verdict and repeated failure count
LLM capacity state
Most recent release/change window
Database reachability
Relevant external-provider status/error class
Available rollback image
```

Avoid speculative broad rewrites while these facts are unknown.

Provider capacity errors should not automatically be treated as application crashes. APEX distinguishes provider/capacity pauses from ordinary task failures; preserve that distinction during triage.

## Secrets and configuration changes

Image-only releases should preserve the existing Compose service configuration.

If the release intentionally changes environment variables, Secret Manager references, runtime service account, scaling, ingress, resources, domain mapping, or other service settings, treat that as a separate reviewed infrastructure change. Capture the previous state before modifying it and define the rollback path.

Never expose secret values in command output, commits, issues, PRs, screenshots, or agent reports.

## Historical Cloud Run recovery

The old missing-revision example described Google Cloud Run, not Contabo. Do not use it to recover the current service. See [hosting history](HOSTING_MIGRATION.md).

## Database changes

Do not couple an image release with an unreviewed production schema or Supabase-management change.

Before a production migration or management-plane operation:

- verify the exact target project/database;
- verify the credential is intended for that target and operation;
- obtain explicit authorization;
- use a reviewable migration or command;
- understand backward compatibility with the currently live revision;
- prepare rollback/recovery;
- verify the migration independently from the application rollout.

Runtime DB connectivity is not management authorization.

## Durable artifact store, sandbox executor, and cron governance (2026-09-06)

The autonomous-execution scheduler adds three operator-configured GCP-scoped resources. Real values are configuration, never guessed (ADR-010):

- `APEX_ARTIFACT_BUCKET` — GCS bucket in the existing project/region, created once:
  `gcloud storage buckets create gs://<name> --location=<region>`.
  Artifact/workspace tools fail closed when unset. Give the runtime service account `roles/storage.objectUser` on the bucket (Workload Identity on Cloud Run authenticates the control plane; the executor job uses the same image and can use its own job service account with the same role).
- `APEX_EXECUTOR_JOB` is an optional legacy Cloud Run Jobs resource. Use the existing executor configuration; enabling the external executor requires separate approval and does not change the control-plane host.
- `GITHUB_TOKEN_4` (existing) needs `repo` create scope for `create_github_repo`; `APEX_GITHUB_ORG` defaults to `patriotnewsactivism`.

### Filesystem durability (separate operator action)

Work on the container filesystem may not survive replacement. Use the existing durable mount configured by `APEX_ARTIFACT_DIR` or the configured `APEX_ARTIFACT_BUCKET` for deliverables. Do not create, attach, resize, or remount volumes, or change their runtime variables, without separate operator approval.

Autonomy mode: a project (`projects`) with `autonomyLevel` in the autonomy modes and a non-empty `autoapproveTools` list may auto-approve only the bounded eligible set (push/PR, `create_github_repo`, `deploy_via_hook`, `create_workstream`, `run_executor_job`, `publish_artifact`). Hard-gated tools are never auto-approvable regardless of the list.

### Incidents

- **Bucket auth broken**: `store_artifact`/`sync_workspace` throw with an actionable error and the task records the failure; nothing is silently dropped (the tool result carries the error). Check the runtime service account's storage roles and Workload Identity binding; `ArtifactStore.ping()` in /api diagnostics or a `store_artifact` call reports the state.
- **Executor job queue backlog**: tasks with `context.runtime='job'` sit `pending` with no `dispatchedAt`. Check `APEX_EXECUTOR_JOB` is set, `gcloud run jobs execute` works from the control-plane identity (`gcloud run jobs list`), and the dispatch loop log line `[executor-dispatch]`. Dispatch failures retry with durable backoff; claimed-but-crashed jobs recover via the task lease semantics (executor tasks are exempt from the in-process 10-min sweep — their wall clock lives in the job).
- **Cron explosion**: the governor pauses offending jobs (frequency floor 15 min, ceiling `APEX_MAX_DYNAMIC_JOBS` default 25, per-workstream 3) and writes `cron-governor:health` memory; `GET /api/jobs` shows `error` text on paused rows.

## Post-release record

For material production releases, retain a concise record containing:

```text
Release SHA:
CI production-checks result:
Contabo Compose service and image:
Live /health SHA:
Task queue verdict:
Smoke test performed:
Previous known-good image / rollback result:
Known follow-ups / unverified items:
```

Do not include secret values.

## Source of truth

Current operations: [Contabo search rollout runbook](../deploy/contabo/searxng/RUNBOOK.md) for its feature-specific example. The Cloud Run scripts are historical migration artifacts, not the current release procedure.

Policy and provenance:

- `AGENTS.md`
- `SECURITY.md`
- `docs/ARCHITECTURE_DECISIONS.md`
- `docs/deploy-provenance.md`

When this runbook conflicts with current source or direct production evidence, stop, identify the conflict, and update the documentation after establishing the truth. Do not silently follow stale instructions.

### Turn Economy rollout

The foundation in `docs/TURN_ECONOMY.md` is staged and has not been verified in
production. `APEX_WORK_BUNDLES_ENABLED` defaults false. Collect the explicitly
process-scoped spend-panel baseline before enabling a compatible producer's
`context.bundleKey`. Opt-in means one shared task/result/approval/cancellation
unit; independent-result producers must remain unbundled. Existing account cap
configuration now applies across confirmed sibling credentials; account RPM is
separate from workspace RPM. No new database migration or provider credential
is required. Disabling bundling stops new aggregation; existing bundles drain.
