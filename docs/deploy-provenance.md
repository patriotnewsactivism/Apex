# Knowing what is actually running

APEX production runs in Docker Compose on **Contabo** at `https://apex.donmatthews.live`. Railway and Google Cloud Run are former hosts. Vercel status covers only the dashboard and is not proof of a backend deployment.

## Current Contabo provenance chain

1. Identify the exact reviewed commit and confirm green CI.
2. With explicit approval, build the repository Dockerfile from that commit, passing its SHA as `APEX_BUILD_SHA`.
3. Use the existing Contabo Compose service and record the previous and new image identities.
4. Verify the approved Contabo rollout serves the reviewed commit at `https://apex.donmatthews.live/health`; check authenticated `/api/health/detail` and smoke-test the changed path.

The runtime and autonomous mutation gate share the same resolver. A known `APEX_BUILD_SHA` takes precedence. `RAILWAY_GIT_COMMIT_SHA` is a legacy source-code fallback, not a Contabo configuration instruction. An empty, whitespace-only, or `unknown` value does not prove a deployed build.

The runtime image sets `WORKSPACE_ROOT=/app` and
`APEX_CANONICAL_REPO_ROOT=/app`. `pnpm --filter` starts the server inside its
package directory; that directory is not the canonical repository root.
Without an explicit canonical root, the gate discovers the containing pnpm
workspace. Explicit operator roots remain authoritative.

## Diagnosing blocked autonomous tools

Read the exact `Runtime provenance gate blocked` reasons. A production write
requires a known deployed commit, `DATABASE_URL`, a durable artifact root
(`APEX_ARTIFACT_DIR` on a mounted volume or `APEX_ARTIFACT_BUCKET`), and a
successful durable audit write. Repair those preconditions in the existing
Contabo service; do not fabricate a build SHA or disable the gate. Writes to
`node_modules`, outside the canonical tree, or into shadow workspaces remain
blocked. Edit `packages/<package>/src` or `lib/db/src` in the canonical tree.

## What `/health` proves

Public `GET /health` is the unauthenticated release probe. It returns HTTP 200
when healthy, and HTTP 503 when
that queue is provably broken. The body is only:

- `status` — `ok` or `degraded` (matches the HTTP status);
- `build.sha` / `build.version` — the source commit reported by the running
  service; a known SHA is supplied as `APEX_BUILD_SHA` on Contabo;
- `build.startedAt` / `build.uptimeSeconds` — evidence that a running instance
  actually started.

`taskQueue.verdict`, `llmCapacity.state`, account identity, spend, request
caps, and worker ids are on authenticated `GET /api/health/detail`.

A health response is runtime evidence, not a substitute for CI, the running image record, or the smoke test. A running container with the wrong SHA is not a verified rollout.

## Current release verification

```bash
curl -s https://apex.donmatthews.live/health | jq
curl -s -H "Authorization: Bearer $APEX_ADMIN_TOKEN" \
  https://apex.donmatthews.live/api/health/detail | jq
```

Record the reviewed SHA, CI result, Contabo service and image identity, live health SHA, authenticated task-queue verdict, and smoke test. Never invent a missing service, image, secret, or result.

## Retired Cloud Run migration-back path

`cloudbuild.apex.yaml` and
`packages/cicd-automation/src/cloud-run-deployer.ts` remain in the repository as
an emergency migration-back implementation. The former GitHub Cloud Run deploy
workflow has been removed. This path is not the current production release
mechanism and must not be enabled while its documented prerequisites, including
GCP billing, are absent.

If an operator explicitly decides to migrate back to Cloud Run, the retained
deployer is fail-closed: it requires explicit existing project/region/service
configuration and `APEX_DEPLOY_ENABLED`, builds an immutable commit-tagged image,
updates only the configured existing service, waits for readiness, and verifies
health. It must never create a substitute service because the intended target
cannot be accessed.

The required GCP configuration names for that retired path are:

```text
APEX_DEPLOY_ENABLED
APEX_GCP_PROJECT_ID
APEX_CLOUD_RUN_REGION
APEX_CLOUD_RUN_SERVICE
APEX_CLOUD_BUILD_REGION        # optional
APEX_DEPLOY_HEALTH_URL         # optional
APEX_DEPLOY_SOURCE_DIR         # optional
```

Do not put service-account JSON keys in the repository. Any future reactivation
requires an explicit operator decision, a reviewed security/deployment plan,
and live verification after cutover.

## Preserving deployed webinar assets

The Contabo build of `c392d915` included six production videos outside Git. Stage them in `packages/dashboard/public` from the existing production asset source before building a replacement image. From that directory run `sha256sum -c ../../../docs/contabo-webinar-media.sha256`. Verify the same hashes under `/app/packages/dashboard/dist` in the candidate image. Keep the Compose environment free of build metadata overrides so image-pinned provenance reaches the health endpoint.
