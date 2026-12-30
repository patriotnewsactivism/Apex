import './instrument.js';
import { isClientRoutePath } from './client-routes.js';
import * as Sentry from '@sentry/node';
import { getTurnEconomySnapshot } from '@workspace/core';
// APEX API Server — force rebuild 2026-07-30 to clear stale Docker cache
import { config } from 'dotenv';
import { resolve, join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';

config({ path: resolve(process.cwd(), '.env') });

import { getProviderCapacityReport } from '@workspace/core';
import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { db, componentHealth, healthMetrics, migrate } from '@workspace/db';
import { ApexCEO } from '@workspace/agents';
import { setOperatorCeo } from './apex-operator-registry.js';
import { createSettingsRouter } from './routes/settings.js';
import { HealthMonitor } from '@workspace/health-monitor';
import { capacityPauseRemainingMs, configureHealthMonitorRuntimeDeps, getConfiguredProviders, getDegradedToolCallingReport, getToolRegistry, getSharedAlertManager, emitApexEvent, getTokenLedgerSnapshot, getRequestLedgerSnapshot, getSpendLedgerSnapshot, getEmbeddingPipelineState, getProviderCreditSnapshot, getOpenRouterBalanceMonitorStatus, getDequeueHealth, isTaskQueueBroken, getBuildInfo, getProviderRoster, getProviderBackpressureSnapshot, resetTokenLedger, getWorkforceLiveness, getWorkerHeartbeatSummary, getAutonomyCounters, llmCapacityAvailableNow, getLastCapacityDiagnostics, paidLLMFallbackEnabled, paidSpendCapacityWindow, PAID_FALLBACK_MODEL, PAID_FALLBACK_PROVIDER_NAMES, aiApprovalMode, sweepPendingApprovalsWithAiGates } from '@workspace/core';
import { bootstrapApexRuntime } from './runtime-bootstrap.js';
import { setupWebSocket, getConnectedClientCount } from './websocket.js';
import { consumeWebSocketTicket, getWebSocketTicketStats } from './websocket-auth.js';
import { directoryUsageBytes } from './tmp-usage.js';
import { setupLiveVoice } from './live-voice.js';
import { createGoalsRouter } from './routes/goals.js';
import { createMissionsRouter } from './routes/missions.js';
import { createRevenueOpsWebhookRouter } from './routes/revenue-ops-webhooks.js';
import { createApexStreamIngestRouter, lastStreamEventAt } from './routes/apex-stream-ingest.js';
import { createChatRouter } from './routes/chat.js';
import { createTranscribeRouter } from './routes/transcribe.js';
import { createProjectsRouter } from './routes/projects.js';
import { createTasksRouter } from './routes/tasks.js';
import { createAgentsRouter } from './routes/agents.js';
import { createLogsRouter } from './routes/logs.js';
import { createApprovalsRouter, sweepStaleEscalations } from './routes/approvals.js';
import { createMemoryRouter } from './routes/memory.js';
import { createToolsRouter } from './routes/tools.js';
import { resolveTrustProxyHops } from './login-guard.js';
import { createAuthRouter } from './routes/auth.js';
import { createSendSafeguardRouter } from './routes/send-safeguard.js';
import { createHealthRouter } from './routes/health.js';
import { sendPublicHealth } from './public-health.js';
import { createDiagnosticsRouter } from './routes/diagnostics.js';
import { createJobsRouter } from './routes/jobs.js';
import { createLearningRouter } from './routes/learning.js';
import { createSuggestionsRouter } from './routes/suggestions.js';
import { createGitHubSuggestionsRouter } from './routes/github-suggestions.js';
import { createVapiWebhookRouter } from './routes/vapi.js';
import { createTelnyxWebhookRouter } from './routes/telnyx-webhook.js';
import { createTelnyxAssistantRouter } from './routes/telnyx-assistant.js';
import { createCartesiaSalesRouter } from './routes/cartesia-sales.js';
import { createCalendarPublicRouter, createCalendarRouter, handleGoogleCalendarOauthCallback } from './routes/calendar.js';
import { createCallBridgeRouter, createCallBridgeWebhookRouter } from './routes/call-bridge.js';
import { createHankLiveRouter } from './routes/hank-live.js';
import { createResendWebhookRouter } from './routes/resend-webhook.js';
import { mountEmailAuditAdmin, mountEmailAuditPublic } from './email-audit/mount.js';
import { createCicdRouter } from './routes/cicd.js';
import { createMultiappRouter } from './routes/multiapp.js';
import { createPredictiveRouter } from './routes/predictive.js';
import { createLeadsRouter } from './routes/leads.js';
import { createCrmRouter } from './routes/crm.js';
import { createBriefingRouter } from './routes/briefing.js';
import { createCampaignsRouter } from './routes/campaigns.js';
import { createOutboundCampaignPublicRouter, createOutboundCampaignRouter } from './routes/outbound-call-campaigns.js';
import { startOutboundCampaignRunner, fanoutMedia, addListenClient, attachCampaignMedia, detachCampaignMedia } from './outbound-call-campaign-dialer.js';
import { createTerritoriesRouter } from './routes/territories.js';
import { createEmailCampaignsRouter } from './routes/email-campaigns.js';
import { createNewsroomRouter } from './routes/newsroom.js';
import { createNewsroomCallsRouter, createNewsroomCallsWebhookRouter } from './routes/newsroom-calls.js';
import { startNewsroomCallRunner } from './newsroom-caller.js';
import { createArtifactsRouter } from './routes/artifacts.js';
import { createAutonomyRouter } from './routes/autonomy.js';
import { createGovernanceRouter } from './routes/governance.js';
import { createSalesOpsRouter } from './routes/sales-ops.js';
import { createPhoneLinesRouter } from './routes/phone-lines.js';
import { createSalesFloorRouter } from './routes/sales-floor.js';
import { createPublicWebinarRouter, createWebinarAdminRouter } from './routes/webinars.js';
import { createWorkforceRouter } from './routes/workforce.js';
import { createPilotIntakeAdminRouter, createPilotIntakePublicRouter } from './routes/pilot-intake.js';
import { createAiCallConsentAdminRouter, createAiCallConsentPublicRouter } from './routes/ai-call-consent.js';
import { createReportingIntegrationsRouter } from './routes/reporting-integrations.js';
import { createQwenVideoRouter } from './routes/qwen-video.js';
import { requireAdminAuth, requireOwnerPrivate } from './middleware/auth.js';
import { DeepgramVoiceSession } from './telnyx-deepgram-agent.js';
import { WebSocketServer } from 'ws';
import { reconcileVapiInboundLatency } from './vapi-inbound-latency.js';
import { diagnoseCartesiaRuntime } from './cartesia-runtime-diagnostic.js';
import { reconcileCartesiaSalesAgent } from './cartesia-sales-reconciler.js';

const PORT = parseInt(process.env.PORT ?? '5000', 10);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

process.on('uncaughtException', (err) => {
  console.warn('⚠️  Uncaught exception caught (server protected):', err instanceof Error ? err.message : String(err));
});
process.on('unhandledRejection', (reason) => {
  console.warn('⚠️  Unhandled rejection caught (server protected):', reason instanceof Error ? reason.message : String(reason));
});

import { seedDefaultJobs, recoverStaleLeasedTasks } from './bootstrap-jobs.js';
import { withStepTimeout } from './startup-step.js';
// How long to wait for the shared runtime bootstrap before declaring startup
// degraded in the logs. The bootstrap itself keeps running in the background;
// this only bounds how long we say nothing. Per-step timeouts inside
// bootstrapApexRuntime() are what actually bound each individual call.
const BOOTSTRAP_WATCHDOG_MS = 120_000;

async function main() {
  console.log('🚀 APEX starting up...');

  let mode = process.env.APEX_APPROVAL_MODE ?? 'normal';
  if (mode === 'off') {
    console.warn('⚠️  APEX_APPROVAL_MODE=off is not allowed; reverting to normal (per-role default gating).');
    mode = 'normal';
  }
  const approvalRequired = mode === 'strict' ? true : undefined;

  // ── Phase 1: HTTP listener ────────────────────────────────────────────────
  // The listener comes up FIRST. Railway only needs the port bound and /health
  // answering to route traffic; gating it behind migrate()/provider hydration
  // let one hung call take the whole site offline with 502s and no error.
  // Until `runtimeReady` flips, everything except /health answers 503
  // {status:'starting'} (or 'degraded' if bootstrap failed).
  console.log('[startup] phase http-listener: start');
  let runtimeReady = false;
  let runtimeState: 'starting' | 'degraded' = 'starting';

  const app = express();
  // Railway's edge is one trusted hop. A caller-supplied X-Forwarded-For
  // prefix must not become the login rate-limit key. Override only when a
  // real extra proxy is inserted in front (APEX_TRUST_PROXY_HOPS).
  app.set('trust proxy', resolveTrustProxyHops());
  const server = createServer(app);

  // The agent-facing health_check tool lives in @workspace/core and cannot
  // import api-server without creating a dependency cycle. Inject the real
  // WebSocket liveness source here so CTO/CEO health checks observe the same
  // runtime truth as /api/health instead of permanently reporting
  // "no WebSocket checker injected".
  configureHealthMonitorRuntimeDeps({
    wsChecker: () => ({
      serverRunning: server.listening,
      connectedClients: getConnectedClientCount(),
    }),
  });

  app.use(cors({ origin: '*' }));

  // Public health probe.
  //
  // Railway healthchecks GET /health and only needs HTTP 200 when the process
  // can serve, plus enough body to see which commit is running. On 2026-08-19
  // a flat {status:'ok'} hid a queue that was failing every dequeue, so a
  // provably broken queue still returns HTTP 503 here once the runtime is up.
  // While bootstrap is still running (or has failed) the listener is alive and
  // this answers 200 with status 'starting' / 'degraded' so the platform keeps
  // routing traffic. The operational snapshot (accounts, spend, caps, workers,
  // pause state) lives on authenticated GET /api/health/detail.
  app.get('/health', (_req, res) => {
    sendPublicHealth(res, { broken: isTaskQueueBroken(), build: getBuildInfo() });
  });

  // Everything below depends on ceo/workforce, which do not exist until
  // bootstrap resolves. Routes are mounted after that point; until then every
  // other request gets a 503 instead of reaching a router (or the dashboard
  // fallback) that is not there yet.
  app.use((_req, res, next) => {
    if (runtimeReady) return next();
    res.status(503).json({ status: runtimeState });
  });

  // `verify` stashes the exact request bytes on req.rawBody for every request.
  // Cheap (one Buffer, discarded per-request), and it's the only way the
  // Resend webhook below can verify a Svix HMAC signature — that signature is
  // computed over the exact bytes Resend sent, and re-serializing req.body
  // with JSON.stringify is NOT guaranteed to reproduce them byte-for-byte
  // (key order, whitespace). Every other route ignores req.rawBody entirely.
  app.use(express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  }));

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(PORT, '0.0.0.0', () => {
      server.off('error', rejectListen);
      console.log(`✅ APEX running on http://0.0.0.0:${PORT}`);
      console.log('[startup] phase http-listener: done (listening; /health answers "starting" until runtime is ready)');
      resolveListen();
    });
  });

  // ── Phase 2: database migration ───────────────────────────────────────────
  console.log('[startup] phase migrate: start');
  const migrated = await withStepTimeout('migrate', undefined, async () => {
    await migrate();
    return true;
  });
  if (migrated) {
    console.log('✅ Database initialized');
  } else {
    console.warn('⚠️  Database migration skipped or deferred');
  }
  console.log('[startup] phase migrate: done');

  // ── Phase 3: runtime bootstrap ────────────────────────────────────────────
  // Shared bootstrap (Phase 5): settings/provider-roster/token-ledger init,
  // lease-expiry recovery, campaign-tool registration, workforce creation,
  // default job seeding, the scheduler, campaign runner, executor dispatch
  // loop, durable worker heartbeat, and supervised agent loops — everything
  // the dedicated `start:worker` runtime (ADR-011) also needs and, before
  // this, did not get. See runtime-bootstrap.ts. Each step inside is bounded
  // by its own timeout; the watchdog below only makes a long run visible.
  console.log('[startup] phase bootstrap: start');
  const bootstrapWatchdog = setTimeout(() => {
    console.warn(`⚠️  [startup] phase bootstrap still running after ${BOOTSTRAP_WATCHDOG_MS}ms; HTTP listener is up, API routes return 503 until it completes`);
  }, BOOTSTRAP_WATCHDOG_MS);
  let bootstrap: Awaited<ReturnType<typeof bootstrapApexRuntime>>;
  try {
    bootstrap = await bootstrapApexRuntime({ kind: 'http', approvalRequired });
  } catch (err) {
    runtimeState = 'degraded';
    console.error('❌ [startup] phase bootstrap: FAILED — staying up in degraded mode (/health 200, API routes 503):', err);
    return;
  } finally {
    clearTimeout(bootstrapWatchdog);
  }
  console.log('[startup] phase bootstrap: done');
  const { workforce } = bootstrap;
  console.log(`   Approval mode: ${mode === 'strict' ? 'STRICT (all agents gated)' : 'PER-ROLE DEFAULT (dev/infra gated, business/orchestration autonomous)'}`);

  console.log('[startup] phase routes: start');

  // buildmybot2 as a registered MANAGED project (2026-07-23): idempotent
  // upsert so the registration survives fresh databases instead of relying
  // on someone remembering to call the register_application tool. This is
  // the registry half of the managed-project interface; the adapter half
  // (repo dispatch / deploy hook / health check) lives in
  // @workspace/core/buildmybot-connector.
  await withStepTimeout('buildmybot2-registration', undefined, async () => {
    const { db, projects, applications } = await import('@workspace/db');
    const { eq } = await import('drizzle-orm');
    const now = new Date();
    await db
      .insert(projects)
      .values({
        id: 'buildmybot2',
        name: 'BuildMyBot2',
        repository: 'patriotnewsactivism/buildmybot2',
        purpose:
          'Revenue flagship — AI chatbot SaaS at buildmybot.app. Managed project: COO dispatches engineering via buildmybot_dispatch_engineering; Railway auto-deploys merged main commits and buildmybot_deploy can manually retrigger Railway; health target https://www.buildmybot.app/api/health.',
        priority: 'critical',
        status: 'active',
        autonomyLevel: 'supervisor',
      })
      .onConflictDoUpdate({
        target: projects.id,
        set: { repository: 'patriotnewsactivism/buildmybot2', priority: 'critical', status: 'active' },
      });
    const { DEFAULT_APEX_AUTOAPPROVE_TOOLS } = await import('@workspace/core');
    const [apexProject] = await db.select().from(projects).where(eq(projects.id, 'apex')).limit(1);
    if (!apexProject) {
      await db.insert(projects).values({
        id: 'apex',
        name: 'APEX',
        repository: 'patriotnewsactivism/Apex',
        purpose: 'APEX control plane — autonomous workforce operating system.',
        priority: 'critical',
        status: 'active',
        autonomyLevel: 'full_autonomous',
        autoapproveTools: [...DEFAULT_APEX_AUTOAPPROVE_TOOLS],
      });
    } else if (
      (!apexProject.autoapproveTools || apexProject.autoapproveTools.length === 0)
      && (apexProject.autonomyLevel === 'supervisor' || apexProject.autonomyLevel === 'assisted')
    ) {
      await db.update(projects).set({
        autonomyLevel: 'full_autonomous',
        autoapproveTools: [...DEFAULT_APEX_AUTOAPPROVE_TOOLS],
        updatedAt: now,
      }).where(eq(projects.id, 'apex'));
    }
    await db
      .insert(applications)
      .values({
        id: 'buildmybot2',
        name: 'BuildMyBot2',
        repoUrl: 'https://github.com/patriotnewsactivism/buildmybot2',
        status: 'active',
        healthScore: 1.0,
        lastSyncAt: now,
      })
      .onConflictDoUpdate({
        target: applications.id,
        set: { repoUrl: 'https://github.com/patriotnewsactivism/buildmybot2', lastSyncAt: now },
      });
    console.log('✅ buildmybot2 registered as managed project');
  });

  const ceo = workforce.get('apex-ceo-001') as ApexCEO;
  setOperatorCeo(ceo);

  // Operational snapshot served by authenticated GET /api/health/detail (the
  // public /health body is status + build only; see the probe registered above).
  async function buildRuntimeHealthDetail() {
    const queue = getDequeueHealth();
    const broken = isTaskQueueBroken();
    const agentStatusCounts = [...workforce.values()].reduce<
      Record<string, number>
    >((counts, agent) => {
      const status = agent.getStatus();
      counts[status] = (counts[status] ?? 0) + 1;
      return counts;
    }, {});
    const tokenLedger = getTokenLedgerSnapshot();
    const workforceParkedMs = capacityPauseRemainingMs();
    const providerBackpressure = getProviderBackpressureSnapshot();
    const pausedProviders = [...new Set([
      ...tokenLedger.providers
        .filter((provider) => provider.capReached || !provider.pacing.allowed)
        .map((provider) => provider.provider),
      ...providerBackpressure.pausedProviders,
    ])];
    const requestLedger = getRequestLedgerSnapshot();
    // Operator decision 2026-10-10: the paid route is now hard-capped by
    // APEX_DAILY_SPEND_USD. `available` must reflect the dollar budget, not
    // just a configured credential, or /health claims paid continuity while
    // the spend cap is refusing every paid call.
    const paidSpendWindow = paidSpendCapacityWindow(Date.now(), undefined, 'background');
    const operatorSpendWindow = paidSpendCapacityWindow(Date.now(), false, 'operator');
    const providerCapacity = getProviderCapacityReport();
    const paidContinuityAvailable = providerCapacity.some(
      (provider) => (PAID_FALLBACK_PROVIDER_NAMES as readonly string[]).includes(provider.name) && provider.available,
    );
    // OpenRouter, Groq and Gemini now have independent request pools. The only
    // request-count state that is truly workspace-wide is the emergency
    // all-provider ceiling; an exhausted 2,775 OpenRouter pool is NOT a hard
    // cap while an enabled BYOK pool still has room.
    const emergencyRequestCapReached =
      requestLedger.emergencyCap > 0 &&
      requestLedger.allProviderRequests >= requestLedger.emergencyCap;
    const legacyCapacityGovernorActive =
      tokenLedger.totalCapReached ||
      emergencyRequestCapReached ||
      !tokenLedger.pacing.total.allowed ||
      !requestLedger.pacing.total.allowed;
    const anyLLMCapacityAvailable = llmCapacityAvailableNow();
    // A legacy free/BYOK cap is only a workforce hard-cap when no unrestricted
    // continuity route can actually take work. Otherwise /health must report
    // paid_continuity rather than falsely claiming the workforce is capped.
    const hardCapped =
      (tokenLedger.totalCapReached || emergencyRequestCapReached) &&
      !anyLLMCapacityAvailable;
    const aggregatePaused = !anyLLMCapacityAvailable;
    const paidContinuityActive =
      paidContinuityAvailable &&
      anyLLMCapacityAvailable &&
      legacyCapacityGovernorActive;
    // These two conditions used to collapse into one "paced" string, and that
    // cost a full day of production ambiguity on 2026-09-08: at 15:19 /health
    // read `paced` while claiming ran at ~15 tasks/min (two Nemotron providers
    // resting -- benign), and at 21:46 it read `paced` with tasksClaimed frozen
    // at 2083 for 64 minutes (the workspace allowance exhausted -- total
    // stall). Identical payloads, opposite meanings, and the stall was
    // invisible: status ok, verdict ok, zero failures, poll loop healthy at
    // ~13 polls/min. It self-cleared at the 00:00 UTC reset, when state flipped
    // to `available` and 12 idle agents became 11 thinking within seconds.
    //
    // verify-capacity-latch-release.ts already named this gap in 2026-09-04:
    // "nothing outside the process could tell a parked workforce from an idle
    // one". It fixed the base-agent latch; this fixes the reporting.
    const capacityState = hardCapped
      ? "capped"
      : aggregatePaused
        ? "workforce_paused"
        : paidContinuityActive
          ? "paid_continuity"
        : pausedProviders.length > 0
          ? "paced"
          : "available";
    const resumeCandidates = [
      tokenLedger.pacing.nextResumeAt,
      requestLedger.pacing.nextResumeAt,
      providerBackpressure.nextResumeAt,
      ...providerCapacity.filter((provider) => provider.enabled).map((provider) => provider.resumeAt),
    ].filter((value): value is string => Boolean(value) && Date.parse(value!) > Date.now());
    const nextResumeAt = !anyLLMCapacityAvailable && resumeCandidates.length
      ? resumeCandidates.sort((a, b) => Date.parse(a) - Date.parse(b))[0]
      : null;
    // Durable, cross-process worker health (Phase 5). This process answering
    // HTTP proves nothing about whether a separately deployed `start:worker`
    // process (ADR-011 Path B) is alive — that is exactly the gap this table
    // closes. A broken/absent read degrades this section to 'unknown' rather
    // than failing the whole health check: process.memoryUsage() and the
    // in-process workforce block above remain valid even if Postgres itself
    // is the thing that is down.
    const heartbeats = await getWorkerHeartbeatSummary();
    const noHealthyWorkers = heartbeats.totalWorkerCount > 0 && heartbeats.healthyWorkerCount === 0;
    return {
      status: broken ? 'degraded' : 'ok',
      agents: workforce.size,
      agentStatusCounts,
      build: getBuildInfo(),
      taskQueue: {
        ...queue,
        // Named so the failure mode is unmissable in a log tail or a curl.
        verdict: broken
          ? `BROKEN — ${queue.consecutiveFailures} consecutive dequeue failures: ${queue.lastFailureMessage}`
          : queue.failures > 0
            ? 'recovered — dequeue is succeeding now, but has failed before (see counters)'
            : 'ok',
      },
      // Capacity state for authenticated GET /api/health/detail. A healthy
      // HTTP listener is distinguishable from a workforce parked by quota
      // pacing. Provider roster detail also lives at GET /api/tokens.
      // The exact provider/gate behind the most recent capacity pause, so a
      // "workforce is deferring" report can be answered with evidence.
      capacityDiagnostics: getLastCapacityDiagnostics(),
      llmCapacity: {
        state: capacityState,
        providers: providerCapacity,
        admissionEvidence: 'Local admission only; lastSuccessAt is observed per process. Provider quotas remain authoritative.',
        pacingEnabled: tokenLedger.pacing.enabled,
        pausedProviders,
        nextResumeAt,
        // A parked workforce and an idle one both show 13 idle agents. This
        // reports the base-agent shared latch (capacityPauseRemainingMs) only
        // -- it stays null when the workspace-wide allowance is what stopped
        // the workforce. For that case read `state: workforce_paused` above.
        workforceParkedUntil: workforceParkedMs > 0
          ? new Date(Date.now() + workforceParkedMs).toISOString()
          : null,
        paidFallback: {
          enabled: paidLLMFallbackEnabled(),
          available: paidContinuityAvailable,
          active: paidContinuityActive,
          model: PAID_FALLBACK_MODEL,
          // One model on one provider (OpenRouter); the Nous Portal route was
          // removed 2026-10-09. Lists only routes whose credential is configured.
          routes: getConfiguredProviders()
            .filter(
              (provider) =>
                (PAID_FALLBACK_PROVIDER_NAMES as readonly string[]).includes(provider.name) && provider.configured,
            )
            .map((provider) => provider.name),
          // Hard daily dollar cap on paid continuity (APEX_DAILY_SPEND_USD;
          // 0/unset = fail closed). `spendAvailable` is the gate /health must
          // be read with when `available` is false.
          spendCapUsd: paidSpendWindow.capMicros / 1_000_000,
          spendAvailable: paidSpendWindow.allowed,
          spendReason: paidSpendWindow.reason,
          operatorSpendAvailable: operatorSpendWindow.allowed,
          operatorSpendReason: operatorSpendWindow.reason,
        },
      },
      // Provider account balance. The paid continuity route makes remaining
      // credit operational again, so keep it visible beside the routing state.
      providerCredits: getProviderCreditSnapshot(),
      // Low-balance guard: thresholds, per-account level, paid-pause state,
      // saved key limits (hash suffix only), and recent monitor events.
      openRouterBalanceMonitor: getOpenRouterBalanceMonitorStatus(),
      // Metered spend telemetry. Admission reservations protect the existing
      // daily cap for paid continuity in this single worker process. Qwen's
      // direct-plan route retains its separate quota/activation controls.
      llmSpend: getSpendLedgerSnapshot(),
      // Request burn rate. Visible to authenticated operators at
      // GET /api/health/detail (and /api/spend), not on the public probe.
      //
      // The provider allowance that actually constrains APEX is denominated in
      // REQUESTS (OpenRouter free tier: a fixed number of calls per account per
      // UTC day), but every cap and pause in the process was denominated in
      // tokens, so nothing anywhere reported the number that was running out.
      // That is how ~5,000 requests/day went unnoticed against a 3,000/day
      // ceiling. The figures stay on the admin detail route so an operator
      // curl with APEX_ADMIN_TOKEN still sees them.
      //
      // `projected` is the figure to compare against the provider allowance;
      // it is null for the first 15 minutes of each UTC day, when too little
      // has elapsed for extrapolation to mean anything.
      // Semantic memory quietly degraded to keyword search for three weeks
      // because this only ever appeared in logs. `ready: false` means agents
      // are recalling by keyword; lastError says why.
      embeddings: getEmbeddingPipelineState(),
      llmRequests: {
        day: requestLedger.day,
        used: requestLedger.totalRequests,
        cap: requestLedger.totalCap,
        // The enforced cap is min(configured, observedAccounts x 1,000), so a
        // cap that disagrees with APEX_REQUEST_CAP_TOTAL is the clamp working,
        // not a bug. Both halves are served, or the operator sees a number with
        // no way to tell which it is.
        configuredCap: requestLedger.configuredCap,
        observedAccounts: requestLedger.observedAccounts,
        // Rate, not just total. A day can be well under budget and still be
        // spent, if it is spent in half an hour: 1,388 requests in 26 minutes
        // on 2026-09-12 tripped OpenRouter's per-minute limiter and parked
        // every provider until the UTC reset.
        lastMinute: requestLedger.lastMinute,
        ratePerMinute: requestLedger.ratePerMinute,
        projected: requestLedger.projectedDailyRequests,
        releasedSoFar: requestLedger.pacing.total.pacingAllowance,
        pacingEnabled: requestLedger.pacing.enabled,
        persistence: requestLedger.persistence,
        allProviderUsed: requestLedger.allProviderRequests,
        emergencyCap: requestLedger.emergencyCap,
        directProviders: requestLedger.directProviders,
        accounts: requestLedger.accounts.map((account) => ({
          account: account.account,
          // Env names cannot show that two keys share one OpenRouter user, and
          // that is the number the free tier meters: two rows at 508 are not
          // two healthy accounts, they are one bucket 16 past its 1,000/day
          // limit. Serve the grouping and its combined load, not just the key's.
          openRouterAccount: account.openRouterAccount,
          requests: account.requests,
          accountRequests: account.accountRequests,
          failed: account.failed,
          cap: account.cap,
          percentOfCap: account.percentOfCap,
        })),
      },
      // Cloud Run kills and restarts a container that exceeds its memory
      // limit, which looks identical from outside to a crash: same revision,
      // uptime back to zero, no error anywhere. Reporting the numbers here is
      // what makes the difference visible — RSS that plateaus means the box is
      // simply sized too small, RSS that climbs forever means a leak.
      // Constructed-agent count is not liveness. An agent whose loop died
      // pre-fix stayed in `agents` forever while running nothing. This block
      // reports which loops are actually cycling, how often the supervisor had
      // to restart them, and which ones it gave up on.
      workforce: getWorkforceLiveness(),
      // Cross-process worker health (Phase 5) — deliberately separate from
      // the `workforce` block above, which is only ever THIS process's
      // in-memory view. A web server being healthy must not imply that
      // autonomous workers are healthy: read this before trusting that any
      // background progress is actually happening.
      workerHeartbeats: {
        ...heartbeats,
        status: heartbeats.error
          ? 'unknown'
          : heartbeats.totalWorkerCount === 0
            ? 'no_workers_registered'
            : noHealthyWorkers
              ? 'unhealthy'
              : 'healthy',
      },
      autonomy: getAutonomyCounters(),
      websocketTickets: getWebSocketTicketStats(),
      memory: (() => {
        const usage = process.memoryUsage();
        const mb = (bytes: number) => Math.round((bytes / 1048576) * 10) / 10;
        return {
          rssMb: mb(usage.rss),
          heapUsedMb: mb(usage.heapUsed),
          heapTotalMb: mb(usage.heapTotal),
          externalMb: mb(usage.external),
          wsClients: getConnectedClientCount(),
          // Directory contents of /tmp, not the filesystem that contains it.
          // statfs('/tmp') reported ~900GB on Railway while /tmp held a few MB.
          tmpUsedMb: (() => {
            try {
              return mb(directoryUsageBytes('/tmp').bytes);
            } catch {
              return null;
            }
          })(),
        };
      })(),
      last_stream_event_at: await lastStreamEventAt(),
      timestamp: Date.now(),
    };
  }

  configureHealthMonitorRuntimeDeps({
    runtimeHealthDetail: () => buildRuntimeHealthDetail(),
  });

  // Health Monitor & Alert Manager setup
  const healthMonitor = new HealthMonitor({
    getConfiguredProviders,
    llmCapacityAvailableNow,
    getDegradedToolCalling: () => getDegradedToolCallingReport(),
    getRegisteredToolCount: () => getToolRegistry().getLLMToolSchemas().length,
    wsChecker: () => ({ serverRunning: server.listening, connectedClients: getConnectedClientCount() }),
  });
  const alertManager = getSharedAlertManager();

  // scheduler/campaignRunner/executorDispatch already started by
  // bootstrapApexRuntime() above — destructured from `bootstrap`.

  // Login is the front door — not behind requireAdminAuth.
  app.use('/api/auth', createAuthRouter());

  // Vapi webhook — receives call results from Vapi's server (server-to-server,
  // no Bearer token available). Must be mounted BEFORE requireAdminAuth.
  app.use('/api/vapi', createVapiWebhookRouter());

  // Telnyx webhook — receives inbound call events from Telnyx (server-to-server).
  // Must be mounted BEFORE requireAdminAuth for the same reason as Vapi.
  app.use('/api/telnyx', createTelnyxWebhookRouter());

  // Generic RevenueOps provider webhooks. Signature-verified, fail-closed,
  // mounted before requireAdminAuth because providers cannot carry a Bearer token.
  app.use('/api/revenue-ops', createRevenueOpsWebhookRouter());

  // One-way APEX-Stream ingest. HMAC secret, not the admin token.
  app.use('/api/ingest', createApexStreamIngestRouter());

  // Resend webhook — receives delivery/open/click/bounce/complaint events for
  // outbound sales email (server-to-server, verified via Svix signature
  // instead of a Bearer token). Must be mounted BEFORE requireAdminAuth.
  app.use('/api/resend', createResendWebhookRouter());

  // Email audit gateway webhooks (Resend/Brevo/SES -> email_events). Off unless
  // EMAIL_AUDIT_WEBHOOKS_ENABLED=true; signature-verified; pre-auth like Resend.
  await mountEmailAuditPublic(app);

  // Apex Front Desk — Telnyx AI Assistant tool-calling surface (dynamic
  // variables, take-message, send-confirmation, inbound SMS). Server-to-server
  // from Telnyx, verified by a query-string key instead of a Bearer token.
  // Must be mounted BEFORE requireAdminAuth for the same reason as the above.
  app.use('/api/telnyx-assistant', createTelnyxAssistantRouter(ceo));

  // Cartesia custom sales tools and call events verify independent secrets.
  app.use('/api/cartesia', createCartesiaSalesRouter());

  // Cal.com signed webhooks and the Google OAuth browser redirect. Neither
  // can present the admin bearer token. Operator calendar routes mount after
  // requireAdminAuth on the same prefix.
  app.use('/api/calendar', createCalendarPublicRouter());

  // The Google OAuth browser redirect arrives at whatever redirect URI the
  // Google client is registered with, and Google requires an exact match. This
  // deployment's client registers https://apexwork.org/auth/callback, so the
  // root path serves the same handler as /api/calendar/google/callback. It must
  // be registered BEFORE the dashboard static/SPA fallback below, which would
  // otherwise answer the redirect with index.html and swallow the auth code.
  app.get('/auth/callback', handleGoogleCalendarOauthCallback);

  // Call Bridge webhook — Telnyx Call Control events for operator-bridged
  // calls (dial legs, hangups). Same pre-auth reasoning as the router above;
  // mounted at the same /api/telnyx-assistant prefix (a different router,
  // registered separately for the feature's own file) since it is equally
  // Telnyx-originated. Must be mounted BEFORE requireAdminAuth.
  app.use('/api/telnyx-assistant', createCallBridgeWebhookRouter());

  // Newsroom calls: what Telnyx reports about calls Marcus and Hank place.
  // Checked with the same shared key as the front desk above.
  app.use('/api/newsroom-calls', createNewsroomCallsWebhookRouter());

  // Outbound web-design campaign webhooks and short-lived Cartesia playback files.
  // Telnyx cannot send the admin bearer token.
  app.use('/api/outbound-campaigns', createOutboundCampaignPublicRouter());

  // Hank Live Monitor — silent read-only transcript mirror for Hank Vance calls.
  // Secret-gated (?key=) so it must mount BEFORE requireAdminAuth like webhooks.
  app.use('/api/hank-live', createHankLiveRouter());

  // Public webinar attendee surface. Registration, state polling, Q&A, and
  // engagement are intentionally reachable without the APEX admin bearer token.
  // Operator controls are mounted only after requireAdminAuth below.
  app.use('/api/webinar/public', createPublicWebinarRouter());

  // Public pilot application intake (Manual Phase 1): records the
  // application only — sends no email/invite/outreach. Listing is admin-only.
  app.use('/api/pilot', createPilotIntakePublicRouter());

  // Public form for written agreement to AI calls, plus the stop and
  // unsubscribe pages. Root paths, so they must come before the dashboard
  // fallback below. They place no call and send nothing.
  app.use(createAiCallConsentPublicRouter());

  // Everything else under /api is locked down behind a bearer token.
  app.use('/api', requireAdminAuth);

  // Read-only email audit dashboard API (EMAIL_AUDIT_DASHBOARD_ENABLED, default off).
  await mountEmailAuditAdmin(app);

  // API Routes
  app.use('/api/goals', createGoalsRouter(ceo));
  app.use('/api/missions', createMissionsRouter());
  app.use('/api/chat', createChatRouter(ceo));
  app.use('/api/transcribe', createTranscribeRouter());
  app.use('/api/projects', createProjectsRouter());
  app.use('/api/tasks', createTasksRouter());
  app.use('/api/agents', createAgentsRouter(workforce));
  app.use('/api/logs', createLogsRouter());
  app.use('/api/diagnostics', createDiagnosticsRouter(workforce));
  app.use('/api/approvals', createApprovalsRouter());
  app.use('/api/memory', createMemoryRouter());
  app.use('/api/tools', createToolsRouter());
  app.use('/api/health', createHealthRouter(healthMonitor, alertManager, () => buildRuntimeHealthDetail()));
  app.use('/api/jobs', createJobsRouter());
  app.use('/api/calendar', createCalendarRouter());
  app.use('/api/learning', createLearningRouter(workforce));
  // GitHub Suggestions is owner-private (private repos included): admin
  // credential only, mounted before the general suggestions router.
  app.use('/api/suggestions/github', requireOwnerPrivate, createGitHubSuggestionsRouter());
  app.use('/api/suggestions', createSuggestionsRouter());
  app.use('/api/cicd', createCicdRouter());
  app.use('/api/applications', createMultiappRouter());
  app.use('/api/predictive', createPredictiveRouter());
  app.use('/api/settings', createSettingsRouter());
  app.use('/api/qwen-video', createQwenVideoRouter());
  app.use('/api/leads', createLeadsRouter());
  app.use('/api/crm', createCrmRouter());
  app.use('/api/briefing', createBriefingRouter());
  app.use('/api/campaigns', createCampaignsRouter());
  app.use('/api/outbound-campaigns', createOutboundCampaignRouter());
  app.use('/api/territories', createTerritoriesRouter());
  app.use('/api/email-campaigns', createEmailCampaignsRouter());
  app.use('/api/send-safeguard', createSendSafeguardRouter());
  // Newsroom is owner-private (Manual Phase 0): admin credential only,
  // never a commercial/non-owner workspace. See requireOwnerPrivate.
  app.use('/api/newsroom/calls', requireOwnerPrivate, createNewsroomCallsRouter());
  app.use('/api/newsroom', requireOwnerPrivate, createNewsroomRouter());
  app.use('/api/artifacts', createArtifactsRouter());
  app.use('/api/autonomy', createAutonomyRouter());
  app.use('/api/governance', createGovernanceRouter());
  app.use('/api/sales-ops', createSalesOpsRouter(ceo));
  app.use('/api/sales-ops', createSalesFloorRouter());
  app.use('/api/sales-ops', createPhoneLinesRouter());
  app.use('/api/call-bridge', createCallBridgeRouter());
  app.use('/api/webinar/admin', createWebinarAdminRouter(ceo));
  app.use('/api/workforce', createWorkforceRouter());
  app.use('/api/pilot/admin', createPilotIntakeAdminRouter());
  app.use('/api/ai-call-consents', createAiCallConsentAdminRouter());
  app.use('/api/reporting-integrations', createReportingIntegrationsRouter());

  // Token spend observability (token-ledger.ts). Before this, "are we about to
  // run out of tokens?" could only be answered by reading provider error logs
  // after the fact. Behind requireAdminAuth like every other /api route.
  app.get('/api/tokens', (_req, res) => {
    // Spend alone answers "what did we use?" but not "what COULD we have
    // used?" — the roster is what makes an unfilled free slot visible here
    // rather than only in a failed task's error_message.
    res.json({ ...getTokenLedgerSnapshot(), roster: getProviderRoster() });
  });

  // Live dollar spend / burn-rate observability. The source of truth is the
  // Postgres-backed spend ledger in core, so a dashboard refresh or process
  // restart cannot manufacture a fresh budget.
  app.get('/api/spend', (_req, res) => {
    const snapshot = getSpendLedgerSnapshot();
    const hourlyBurnUsd =
      snapshot.projectedUsd == null
        ? null
        : Math.round((snapshot.projectedUsd / 24) * 10_000) / 10_000;
    const projected30DayUsd =
      snapshot.projectedUsd == null
        ? null
        : Math.round(snapshot.projectedUsd * 30 * 100) / 100;
    const utilizationPct =
      snapshot.capUsd > 0
        ? Math.round((snapshot.spentUsd / snapshot.capUsd) * 10_000) / 100
        : 0;

    const requests = getRequestLedgerSnapshot();
    const remainingRequests =
      requests.totalCap > 0 ? Math.max(0, requests.totalCap - requests.totalRequests) : null;
    const requestUtilizationPct =
      requests.totalCap > 0
        ? Math.round((requests.totalRequests / requests.totalCap) * 10_000) / 100
        : 0;

    // Workforce efficiency: not "how many agents are busy" but "how many
    // assignments finished, and what each finished assignment cost" — the
    // measure that says whether the autonomous workforce is actually
    // productive. Raw request counts are deliberately secondary.
    const turn = getTurnEconomySnapshot();
    const startedMs = Date.parse(turn.since);
    const elapsedHours = Number.isFinite(startedMs)
      ? Math.max((Date.now() - startedMs) / 3_600_000, 1 / 60)
      : null;
    const efficiency = {
      since: turn.since,
      completedTasks: turn.completedTasks,
      deterministicTasks: turn.deterministicTasks,
      requests: turn.requests,
      tasksPerHour: elapsedHours == null ? null : Math.round((turn.completedTasks / elapsedHours) * 100) / 100,
      requestsPerCompletedTask: turn.requestsPerCompletedTask,
      // Cost per FINISHED task. Null when nothing has completed yet — a cost
      // per task with a zero denominator is not zero, it is undefined.
      costPerCompletedTaskUsd:
        turn.completedTasks > 0
          ? Math.round((snapshot.spentUsd / turn.completedTasks) * 100_000) / 100_000
          : null,
      tokensPerCompletedTask: null as number | null,
      restedProviders: getProviderBackpressureSnapshot().pausedProviders,
    };

    const qwenPool = requests.directProviders.find((p) => p.pool === 'qwen');
    const qwenSpentUsd = snapshot.providers.find((p) => p.provider.includes('qwen'))?.spentUsd ?? 0;
    const qwenAlertUsd = Number(process.env.APEX_QWEN_SPEND_ALERT_USD ?? 5);
    // Visibility into the paid fallback the operator authorized: whether Qwen is
    // carrying traffic (i.e. free pools could not serve), how much it has cost
    // today and this hour, and a threshold alert — so an unexpected burn surfaces
    // immediately rather than at the next invoice.
    const qwenFallback = {
      // Two different facts, kept distinct: `usedToday` means Qwen served a
      // request at some point today; `activeNow` means it is carrying traffic
      // in the current minute. "Used today" must not read as "currently on a
      // call" — that was the imprecision worth fixing.
      usedToday: (qwenPool?.requests ?? 0) > 0,
      activeNow: (qwenPool?.lastMinute ?? 0) > 0,
      requestsUsed: qwenPool?.requests ?? 0,
      requestsLastMinute: qwenPool?.lastMinute ?? 0,
      requestCap: qwenPool?.cap ?? 0,
      spentTodayUsd: Math.round(qwenSpentUsd * 1e6) / 1e6,
      alertThresholdUsd: qwenAlertUsd,
      alert: qwenSpentUsd >= qwenAlertUsd,
    };

    res.json({
      ...snapshot,
      turnEconomy: turn,
      efficiency,
      qwenFallback,
      // Why the workforce is (or is not) able to work right now — the exact
      // routes that blocked the last request, instead of an unexplained
      // "exhausted".
      capacityDiagnostics: getLastCapacityDiagnostics(),
      hourlyBurnUsd,
      projected30DayUsd,
      utilizationPct,
      requests: {
        // This is the OpenRouter pool. BYOK pools are intentionally separate
        // so they add capacity rather than consuming the 2,775 allowance.
        used: requests.totalRequests,
        cap: requests.totalCap,
        configuredCap: requests.configuredCap,
        remaining: remainingRequests,
        utilizationPct: requestUtilizationPct,
        projectedDaily: requests.projectedDailyRequests,
        lastMinute: requests.lastMinute,
        ratePerMinute: requests.ratePerMinute,
        pacingEnabled: requests.pacing.enabled,
        releasedSoFar: requests.pacing.total.pacingAllowance,
        persistence: requests.persistence,
        allProviderUsed: requests.allProviderRequests,
        emergencyCap: requests.emergencyCap,
        directProviders: requests.directProviders,
        accounts: requests.accounts,
      },
      updatedAt: new Date().toISOString(),
    });
  });

  /**
   * POST /api/tokens/reset — clear today's spend and start the day over.
   *
   * resetTokenLedger() already existed but was reachable from nowhere, so a day
   * spent against a broken provider could only be written off by waiting for
   * the UTC rollover. Zeroing llm_token_usage_daily by hand does not work: the
   * counters live in this process and are reconciled with GREATEST(), so the
   * running total is simply written back. The reset has to happen in here.
   *
   * Behind requireAdminAuth with every other /api route.
   */
  app.post('/api/tokens/reset', async (_req, res) => {
    const before = getTokenLedgerSnapshot();
    try {
      await resetTokenLedger();
      const after = getTokenLedgerSnapshot();
      console.log(
        `[tokens] Ledger reset by operator — cleared ${before.totalTokens} tokens across ${before.providers.length} provider(s).`,
      );
      res.json({ ok: true, clearedTokens: before.totalTokens, before, after });
    } catch (err) {
      console.error('[tokens] Ledger reset failed:', err);
      res.status(500).json({ error: 'Token ledger reset failed' });
    }
  });

  // Both native RFC 6455 endpoints share one authenticated upgrade router.
  // Registering separate `WebSocketServer({ server, path })` instances installs
  // overlapping upgrade listeners and can corrupt the first frame after a 101.
  setupWebSocket(server);
  setupLiveVoice(server, ceo);

  // Telnyx media-stream WebSocket — unauthenticated upgrade path.
  //
  // Telnyx opens this WebSocket server-to-server immediately after
  // streaming_start; it cannot carry an APEX ticket. Security is provided
  // by the call_control_id query parameter (Telnyx-issued, server-to-server
  // origin) rather than a dashboard ticket.
  //
  // This must be a SEPARATE listener from registerWebSocketRoute because
  // that helper requires a ticket on every upgrade and there is deliberately
  // only one 'upgrade' listener on the HTTP server (added by getRouter).
  // We add a second listener here only for this specific path, after the
  // shared router has already handled the other paths.
  const telnyxVoiceWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    try {
      const host = request.headers.host ?? 'localhost';
      const url = new URL(request.url ?? '/', `http://${host}`);

      if (url.pathname === '/api/outbound-campaigns/media') {
        const key = url.searchParams.get('key');
        const expected = process.env.TELNYX_CALL_BRIDGE_WEBHOOK_SECRET || process.env.OUTBOUND_CAMPAIGN_WEBHOOK_SECRET || process.env.TELNYX_ASSISTANT_WEBHOOK_SECRET;
        const callControlId = url.searchParams.get('call_control_id');
        if (!expected || key !== expected || !callControlId) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          return;
        }
        telnyxVoiceWss.handleUpgrade(request, socket, head, (ws) => {
          attachCampaignMedia(callControlId, ws);
          ws.on('close', () => detachCampaignMedia(callControlId, ws));
          ws.on('message', (data) => {
            fanoutMedia(callControlId, typeof data === 'string' ? data : data.toString());
          });
        });
        return;
      }

      if (url.pathname === '/api/outbound-campaigns/listen') {
        const callId = url.searchParams.get('callId');
        const ticket = url.searchParams.get('ticket');
        if (!callId || !ticket) {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          return;
        }
        void consumeWebSocketTicket(ticket).then((ok) => {
          if (!ok) {
            socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            return;
          }
          telnyxVoiceWss.handleUpgrade(request, socket, head, (ws) => {
            const stop = addListenClient(callId, (data) => {
              if (ws.readyState !== ws.OPEN) return;
              if (typeof data !== 'string' && ws.bufferedAmount > 65536) return;
              ws.send(data);
            });
            ws.on('close', stop);
            ws.on('error', stop);
          });
        }).catch(() => {
          socket.destroy();
        });
        return;
      }

      if (url.pathname !== '/api/voice/telnyx-media') {
        // Not our path — the shared router will handle it (or reject it).
        return;
      }

      const callControlId = url.searchParams.get('call_control_id');
      if (!callControlId) {
        socket.end(
          'HTTP/1.1 400 Bad Request\r\n' +
          'Connection: close\r\n\r\n' +
          'Missing call_control_id',
        );
        return;
      }

      const callerNumber = url.searchParams.get('caller') ?? undefined;

      telnyxVoiceWss.handleUpgrade(request, socket, head, (ws) => {
        const session = new DeepgramVoiceSession(ws, callControlId, callerNumber);
        void session.start();
      });
    } catch (error) {
      console.error('[Telnyx Media WS] Upgrade error:', error);
      socket.destroy();
    }
  });

  // Intentional error for Sentry verification. Always behind admin auth so
  // production never exposes an ungated throw, including when NODE_ENV is unset.
  app.get('/debug-sentry', requireAdminAuth, () => {
    throw new Error('My first Sentry error!');
  });

  // Serve dashboard static files if built
  const primaryDist = resolve(__dirname, '../../dashboard/dist');
  const fallbackDist = resolve(process.cwd(), 'packages/dashboard/dist');
  const dashboardDist = existsSync(primaryDist) ? primaryDist : existsSync(fallbackDist) ? fallbackDist : null;

  if (dashboardDist) {
    app.use(express.static(dashboardDist, {
      setHeaders: (res, path) => {
        if (path.endsWith('.webmanifest')) {
          res.setHeader('Content-Type', 'application/manifest+json');
        }
        if (path.endsWith('sw.js')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }));
    app.use((req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        return next();
      }
      // Real client routes get the app shell. Unknown paths get a dedicated
      // 404 page so /webinar, /booking, and /consent do not render the homepage.
      if (!isClientRoutePath(req.path)) {
        res.status(404);
        const notFound = join(dashboardDist, '404.html');
        if (existsSync(notFound)) {
          res.sendFile(notFound);
          return;
        }
        res.type('html').send('<!doctype html><title>Page not found</title><p>Page not found. <a href="/">Apex home</a></p>');
        return;
      }
      res.sendFile(join(dashboardDist, 'index.html'));
    });
    console.log('✅ Dashboard static files served from:', dashboardDist);
  } else {
    console.log('ℹ️  No dashboard build found — API-only mode');
  }

  // After every route, and before any later error middleware.
  Sentry.setupExpressErrorHandler(app);

  // Every route is mounted; open the gate registered in the listener phase.
  runtimeReady = true;
  console.log('[startup] phase routes: done');
  console.log(`✅ WebSocket ready at ws://0.0.0.0:${PORT}/ws`);
  console.log(`🤖 Approval mode: ${mode === 'strict' ? 'HUMAN APPROVAL REQUIRED (strict)' : mode === 'off' ? 'FULLY AUTONOMOUS' : 'PER-ROLE DEFAULT'}`);
  console.log('✅ [startup] runtime ready');

  // Vapi persists inbound assistant configuration outside this repository.
  // A code deploy alone therefore cannot fix the already-live 832-975-7665
  // assistant. Reconcile it once after startup so the deployed code and the
  // persistent Vapi assistant cannot drift back to the slow legacy stack.
  setTimeout(() => {
    reconcileVapiInboundLatency().catch((err) =>
      console.warn(
        '⚠️  Vapi inbound latency reconciliation failed:',
        err instanceof Error ? err.message : String(err),
      ),
    );
  }, 1_500);

  // Reconcile the ONE canonical outbound sales agent before diagnosing it.
  // This intentionally leaves any other Cartesia agents (including the
  // existing Receptionist/Telnyx agent) untouched. All APEX outbound sales
  // calls resolve this canonical identity by exact name.
  setTimeout(() => {
    void reconcileCartesiaSalesAgent().finally(() => {
      void diagnoseCartesiaRuntime();
    });
  }, 2_500);

  // 60s Background Health Monitoring Loop
  const runHealthPoll = async () => {
    try {
      const report = await healthMonitor.runAll();

      // Emit health update event
      emitApexEvent({
        type: 'health:updated',
        overall: report.overall,
        checks: report.checks,
        timestamp: report.timestamp,
      });

      // Update component_health and health_metrics in DB (safe against offline DB)
      try {
        for (const [compName, check] of Object.entries(report.checks)) {
          await db.insert(componentHealth).values({
            component: compName,
            status: check.status,
            detail: check.detail,
            lastCheckTime: new Date(),
            consecutiveFailures: check.status === 'critical' ? 1 : 0,
          }).onConflictDoUpdate({
            target: componentHealth.component,
            set: {
              status: check.status,
              detail: check.detail,
              lastCheckTime: new Date(),
            },
          });

          await db.insert(healthMetrics).values({
            component: compName,
            status: check.status,
            responseTimeMs: check.ms ?? 0,
            detail: check.detail,
            checkedAt: new Date(),
          });
        }
      } catch (err) {
        // DB offline: ignore time-series write failure
      }
      
      // Evaluate alert rules
      const newAlerts = alertManager.evaluate(report);
      for (const alert of newAlerts) {
        emitApexEvent({
          type: 'health:alert',
          alertId: alert.id,
          severity: alert.severity,
          message: alert.message,
          component: alert.component,
        });
      }
    } catch (err) {
      console.error('[HealthMonitor] Polling cycle failed:', err);
    }
  };

  const healthInterval = setInterval(runHealthPoll, 60_000);
  // Escalations nobody answers are noise, and noise is what made the queue
  // unusable in the first place. Hourly is plenty for a 7-day window; the
  // sweep never touches a gated approval, only escalate_to_human rows.
  // (Lease-expiry recovery and executor dispatch are now recurring inside
  // bootstrapApexRuntime() so the standalone worker runtime gets them too —
  // see runtime-bootstrap.ts.)
  const escalationSweepInterval = setInterval(() => {
    sweepStaleEscalations().catch((err) =>
      console.warn('⚠️  Escalation sweep failed:', err instanceof Error ? err.message : String(err)),
    );
  }, 60 * 60 * 1000);
  setTimeout(() => {
    sweepStaleEscalations().catch(() => {});
  }, 30_000);
  // Two-gate AI approval sweeper (Reviewer -> QA Manager). Off unless
  // APEX_AI_APPROVAL_GATES is 'shadow' or 'on'. Small batch every 30s keeps the
  // queue from ever backing up while bounding LLM spend per tick. Outbound
  // sends and prod deploys are never decided here; they stay with a human.
  const aiApprovalSweepInterval = setInterval(() => {
    if (aiApprovalMode() === 'off') return;
    sweepPendingApprovalsWithAiGates().then((s) => {
      if (s.examined > 0) {
        console.log(`[ai-approval:${s.mode}] examined=${s.examined} approved=${s.approved} rejected=${s.rejected} human=${s.leftForHuman} shadow=${s.shadowRecorded}`);
      }
    }).catch((err) =>
      console.warn('⚠️  AI approval sweep failed:', err instanceof Error ? err.message : String(err)),
    );
  }, 30_000);
  // Newsroom call campaigns the operator started. Idle when there are none.
  const stopNewsroomCalls = startNewsroomCallRunner();
  const stopOutboundCampaigns = startOutboundCampaignRunner();
  // Run an immediate initial health check after 5s
  setTimeout(runHealthPoll, 5_000);

  console.log(`🤖 Autonomous agent loops running (${workforce.size} agents, staggered, supervised)`);

  const shutdown = (signal: string) => {
    console.log(`\n${signal} received. Shutting down APEX...`);
    clearInterval(healthInterval);
    clearInterval(escalationSweepInterval);
    clearInterval(aiApprovalSweepInterval);
    stopNewsroomCalls();
    stopOutboundCampaigns();
    bootstrap.shutdown(signal).finally(() => {
      server.close(() => {
        console.log('✅ APEX shut down gracefully');
        process.exit(0);
      });
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: Error) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
