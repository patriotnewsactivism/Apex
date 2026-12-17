# APEX Current Checklist

_Last reset to current source/operations: 2026-09-18._

Canonical production facts:

- [x] APEX production runs in Docker Compose on **Contabo** behind `https://apex.donmatthews.live`. Railway is historical.
- [x] Google Cloud Run is retired (billing off on `apex-503709`) and kept only as a gated rollback path.
- [x] AWS Lightsail/CodeBuild is retired.
- [x] OpenRouter is the production LLM gateway.
- [x] Admin auth has no hardcoded password/token fallback.
- [x] Hard-gated tools cannot be auto-approved (`scripts/verify-approval-policy.ts`).
- [x] WebSocket application heartbeats support LIVE chat behind the reverse proxy.
- [x] Settings can edit per-project `autonomyLevel` + `autoapproveTools`.
- [x] Approvals show a decision packet; similar non-hard-gated rows can batch.
- [x] Control-plane project `apex` is seeded `full_autonomous` with the default engineering allowlist.

## Still operator / host configuration

- [x] Historical: Railway’s CI trigger was used during the earlier cutover, not for current deployments.
- [x] Vercel GitHub status builds only `@workspace/dashboard`; it is not the production control-plane deployment gate.
- [x] Artifact volume `apex-artifacts` mounted at `/data/artifacts`; `APEX_ARTIFACT_DIR=/data/artifacts`.
- [ ] Verify lead-research key presence on Contabo by name only; historical Railway settings do not establish current state.
- [ ] `GOOGLE_PLACES_API_KEY` and `YELP_API_KEY` are still absent (not in local env either — cannot invent values).
- [x] Public `/health` is status and build only. Account, spend, and worker detail are authenticated at `/api/health/detail`.
- [x] `APEX_EXECUTOR_MODE=inprocess`.
- [ ] Verify `/health.build.sha` after every `main` push. Wait-for-CI will skip red commits.

## Reliability

- [x] Scheduled delegation deduplicates.
- [x] Provider-capacity pauses are separated from ordinary task failure.
- [ ] Live-verify checkpoint/resume (`checkpointsCreated` still 0 as of 2026-09-18).
- [x] Postgres websocket tickets proven live (`GET /api/diagnostics` → `websocket_tickets_replica_safe`).
- [ ] Review current Contabo capacity before any separately approved scaling change.
- [x] `/health.tmpUsedMb` is `/tmp` contents (live ~6 MB, not a filesystem `statfs` false terabyte).
- [x] Stale `worker_heartbeats` prune after 5 minutes (live 1 healthy / 1 total).
- [ ] Exercise Cloud Run rollback path only if billing is restored.

## Business / portfolio

- [ ] Re-verify BuildMyBot live pricing/features/payment state before customer-facing use.
- [ ] Measure contact, qualification, conversion, follow-up — not generated-lead counts alone.
- [x] Sales pipeline table is `sales_opportunities` (does not collide with APEX ideas `opportunities`).

## Experimental Convex path

- [x] Convex is experimental, not production authority.
- [ ] Do not enable `APEX_CONVEX_AUTONOMY_ENABLED` without a new architecture decision.

## Rule for checking boxes

Only check an item when the relevant evidence exists. If the item affects production, repository code or CI alone is insufficient; verify the live system.
