// ─── Shared runtime-critical bootstrap (Phase 5 of the autonomous-OS upgrade) ─
//
// Before this, the HTTP control plane (index.ts) and the dedicated
// `start:worker` runtime (worker.ts, ADR-011) independently assembled the
// "same" governed workforce. In practice they diverged: worker.ts built the
// workforce and scheduler directly and skipped everything index.ts did
// around them — loadSettingsIntoEnv (so a key saved through the dashboard's
// Settings panel was invisible to a standalone worker), the daily token
// ledger's durable hydration, lease-expiry crash recovery, seeding the
// default recurring jobs, CampaignRunner, and the sandbox-executor dispatch
// loop. A standalone worker process was therefore never actually equivalent
// to the control plane for autonomous execution — it was a strictly smaller
// runtime wearing the same name.
//
// This module is that shared routine. Both entrypoints call it for every
// piece of initialization that autonomous execution itself depends on;
// index.ts layers HTTP-only concerns (Express app, routes, the browser
// health-poll loop, WebSocket, dashboard static serving) on top afterward.

import {
  getToolRegistry,
  superviseAgentLoop,
  initializeTokenLedgerPersistence,
  initializeRequestLedgerPersistence,
  initializeProviderCooldowns,
  initializeSpendLedgerPersistence,
  initializeProviderCredits,
  initializeProviderAccountExclusions,
  initializeOpenRouterBalanceMonitor,
  startOpenRouterBalanceMonitor,
  refreshProviderCredits,
  paidLLMFallbackEnabled,
  logProviderRoster,
  startWorkerHeartbeat,
  startOutboundWebhookLoop,
  type AgentSupervisorHandle,
  type BaseAgent,
  type WorkerHeartbeatHandle,
} from '@workspace/core';
import { createWorkforce, initializeWorkforce } from '@workspace/agents';
import { JobScheduler, CampaignRunner, RevenueWorkforceRunner, createCampaignTools } from '@workspace/background-jobs';
import { startExecutorDispatchLoop, executorDispatchConfig } from '@workspace/executor';
import { loadSettingsIntoEnv } from './settingsLoader.js';
import { seedDefaultJobs, recoverStaleLeasedTasks } from './bootstrap-jobs.js';
import { runStepWithTimeout, stepTimeoutMs } from './startup-step.js';

/**
 * Runs one bootstrap step with entry/exit logging and a bounded wait. A hung
 * step logs a timeout warning and resolves undefined so bootstrap continues;
 * a throwing step is treated the same way (and logged) rather than aborting.
 * Callers must treat an undefined result as "step did not complete".
 */
async function bootStep<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const startedAt = Date.now();
  console.log(`[boot] step ${name} start`);
  const outcome = await runStepWithTimeout(name, stepTimeoutMs(), fn);
  if (outcome.status === 'ok') {
    console.log(`[boot] step ${name} done in ${Date.now() - startedAt}ms`);
    return outcome.value;
  }
  console.warn(`[boot] step ${name} ${outcome.status === 'timeout' ? 'timed out' : 'failed'} after ${Date.now() - startedAt}ms`);
  return undefined;
}

export interface RuntimeBootstrapOptions {
  /** 'http' — the control-plane process (may also run agent loops).
   *  'worker' — the dedicated start:worker runtime (ADR-011 Path B). Only
   *  used to label this process's row in worker_heartbeats; the actual
   *  initialization is identical either way, which is the whole point. */
  kind: 'http' | 'worker';
  /** Skip seeding the default recurring jobs. Exists for tests only — every
   *  real runtime should seed them. */
  skipJobSeeding?: boolean;
  logPrefix?: string;
  /** Forwarded to createWorkforce({ approvalRequired }) — APEX_APPROVAL_MODE
   *  is resolved by the caller since only the HTTP entrypoint currently
   *  exposes it as an operator-facing setting; the worker runtime inherits
   *  whatever the caller passes (default: per-role gating, same as before). */
  approvalRequired?: boolean;
}

export interface RuntimeBootstrapResult {
  workforce: Map<string, BaseAgent>;
  scheduler: JobScheduler;
  campaignRunner: CampaignRunner;
  revenueWorkforceRunner: RevenueWorkforceRunner;
  supervisors: AgentSupervisorHandle[];
  executorDispatch: { stop(): void };
  heartbeat: WorkerHeartbeatHandle;
  /** Stops every background loop this runtime started and waits for
   *  supervised agent loops to settle. Does not touch an HTTP listener —
   *  callers that own one close it themselves after calling this. */
  shutdown(signal: string): Promise<void>;
}

export async function bootstrapApexRuntime(options: RuntimeBootstrapOptions): Promise<RuntimeBootstrapResult> {
  const log = (msg: string) => console.log(`${options.logPrefix ?? `[${options.kind}]`} ${msg}`);
  const warn = (msg: string) => console.warn(`${options.logPrefix ?? `[${options.kind}]`} ${msg}`);

  // Apply DB-persisted integration API keys into process.env BEFORE the
  // workforce (and its LLM clients) are created, so a key saved via the
  // dashboard's Settings panel is live from the very first LLM call — in
  // EVERY runtime, not only the one that happens to serve the dashboard.
  await bootStep('loadSettingsIntoEnv', () => loadSettingsIntoEnv());
  logProviderRoster();

  const durableTokenLedger = await bootStep('initializeTokenLedgerPersistence', () => initializeTokenLedgerPersistence());
  log(
    durableTokenLedger
      ? '✅ Daily token ledger hydrated from Postgres'
      : '⚠️  Daily token ledger is memory-only; restart-safe budget accounting unavailable',
  );

  // The request ledger must hydrate for the same reason the token one does,
  // and more urgently: Cloud Run replaces the container on every deploy, so a
  // memory-only request budget would hand the workforce a fresh full allowance
  // after each one. On a day with three deploys that is three days of spend
  // authorized against a one-day provider quota.
  // Hydrate exclusions before probing balances. A fresh positive management
  // balance must be able to clear a persisted paid-only exclusion from the
  // previous process; loading that stale row after the probe would reapply it.
  const durableProviderExclusions = await bootStep('initializeProviderAccountExclusions', () => initializeProviderAccountExclusions());
  log(
    durableProviderExclusions
      ? '✅ OpenRouter account exclusions hydrated from Postgres'
      : '⚠️  OpenRouter account exclusions are memory-only; restarts may readmit exhausted accounts',
  );

  // Low-balance pauses survive restarts: re-apply them before the first probe
  // so a container replacement cannot readmit paid routing on a drained account.
  const balanceMonitorHydrated = await bootStep('initializeOpenRouterBalanceMonitor', () => initializeOpenRouterBalanceMonitor());
  if (!balanceMonitorHydrated) {
    warn('⚠️  OpenRouter balance monitor state is memory-only; a restart forgets low-balance pauses until the next probe');
  }

  const credits = await bootStep('initializeProviderCredits', () => initializeProviderCredits());
  // Recurring balance check: 60 s while paid routing is enabled, 5 min
  // otherwise. Each round re-probes balances and runs the monitor.
  startOpenRouterBalanceMonitor({
    paidRoutingEnabled: paidLLMFallbackEnabled,
    refresh: async () => {
      await refreshProviderCredits();
    },
  });
  if (credits && credits.status !== 'ok') {
    warn(`⚠️  OpenRouter credits: ${credits.status} ($${credits.remaining} left) — ${credits.detail ?? ''}`);
  } else if (credits) {
    log(`✅ OpenRouter credits: $${credits.remaining} remaining`);
  }

  // Money, and therefore the budget that most needs to survive a restart:
  // Cloud Run replaces the container on every deploy, so a memory-only spend
  // ledger would authorize a fresh full daily budget after each one.
  const durableSpendLedger = await bootStep('initializeSpendLedgerPersistence', () => initializeSpendLedgerPersistence());
  log(
    durableSpendLedger
      ? '✅ Daily spend ledger hydrated from Postgres'
      : "⚠️  Daily spend ledger is memory-only; a restart will reset today's paid spend",
  );

  const durableRequestLedger = await bootStep('initializeRequestLedgerPersistence', () => initializeRequestLedgerPersistence());
  log(
    durableRequestLedger
      ? '✅ Daily request ledger hydrated from Postgres'
      : '⚠️  Daily request ledger is memory-only; a restart will reset today\'s request budget',
  );

  // Provider/credential cooldowns must survive a container replacement too, or
  // a deploy hands the workforce straight back to providers that are still
  // resting — the agents then re-discover the outage by failing (deferral
  // storm, 2026-10-10: three deploys, zero completions).
  const durableCooldowns = await bootStep('initializeProviderCooldowns', () => initializeProviderCooldowns());
  log(
    durableCooldowns
      ? '✅ Provider/credential cooldowns hydrated from Postgres'
      : '⚠️  Provider cooldowns are memory-only; a restart will re-admit resting providers',
  );

  // Lease-expiry crash recovery must run here, not only behind the HTTP
  // process: a standalone worker is exactly the runtime most likely to be
  // replaced/restarted by the platform, so it above all must reclaim tasks a
  // prior instance of itself abandoned. Recurring, not just at boot — a task
  // wedged mid-run has no path back to 'pending' otherwise short of a full
  // process restart of THIS runtime specifically.
  await bootStep('recoverStaleLeasedTasks', () => recoverStaleLeasedTasks());
  const leaseRecoveryInterval = setInterval(() => {
    recoverStaleLeasedTasks().catch((err) => warn(`⚠️  Periodic lease recovery failed: ${err instanceof Error ? err.message : String(err)}`));
  }, 5 * 60 * 1000);
  leaseRecoveryInterval.unref?.();

  // Campaign tools live in background-jobs (they need the runner's
  // createCampaign), so they are registered here rather than inside
  // getToolRegistry(). Registered BEFORE the workforce is built so every
  // agent sees them on its first turn, in every runtime.
  for (const tool of createCampaignTools()) {
    getToolRegistry().register(tool);
  }

  const workforce = createWorkforce({ approvalRequired: options.approvalRequired });
  // bootStep already logs failures/timeouts; the workforce object itself exists
  // regardless, only its DB state sync is skipped.
  const workforceSynced = await bootStep('initializeWorkforce', async () => {
    await initializeWorkforce(workforce);
    return true;
  });
  if (workforceSynced) {
    log(`✅ Workforce initialized (${workforce.size} agents)`);
  } else {
    warn('⚠️  Workforce DB state sync skipped');
  }

  if (!options.skipJobSeeding) {
    await bootStep('seedDefaultJobs', () => seedDefaultJobs());
  }

  const scheduler = new JobScheduler();
  scheduler.start();

  // Lead campaign runner. Separate from JobScheduler on purpose: this is a
  // tight territory-working loop with its own lease semantics, not a cron
  // job. Previously started only by the HTTP process — a standalone worker
  // never advanced an in-flight lead campaign at all.
  const campaignRunner = new CampaignRunner();
  campaignRunner.start();

  // Revenue workforce coordinator. It prepares one durable, auditable
  // prospect step at a time and leaves external sends behind their existing
  // approval gates.
  const revenueWorkforceRunner = new RevenueWorkforceRunner();
  revenueWorkforceRunner.start();

  // Sandbox-executor dispatch loop (Phase 4 of the durable-artifact/executor
  // work, ADR-013). No-op cycle when APEX_EXECUTOR_JOB is unset. Previously
  // started only by the HTTP process — a standalone worker could claim
  // ordinary tasks but never actually dispatch a runtime='job' task to the
  // Cloud Run Jobs sandbox.
  const executorDispatch = startExecutorDispatchLoop({ intervalMs: 30_000 });
  const executorConfig = executorDispatchConfig();
  log(
    executorConfig.configured
      ? `✅ Executor dispatch loop started (job '${process.env.APEX_EXECUTOR_JOB}')`
      : `ℹ️  Executor dispatch disabled: ${executorConfig.reason}`,
  );

  // Durable cross-process heartbeat (Phase 5): the only way /health can tell
  // "a web server answered" apart from "an autonomous worker is actually
  // alive" is a row this specific process keeps writing.
  const heartbeat = startWorkerHeartbeat(options.kind);

  // Generic outbound webhook sender (Phase 6 gap closure). Fail-closed:
  // without APEX_OUTBOUND_WEBHOOK_ENABLED=true + URL + secret this is a
  // disabled handle, no interval and no sends. Signed deliveries with
  // capped retries land in the webhook_deliveries audit ledger.
  const outboundWebhooks = startOutboundWebhookLoop({ log });

  // Supervised, not fire-and-forget: see agent-supervisor.ts for the full
  // rationale. Staggered so agents do not all hit the first LLM provider in
  // the same event-loop tick.
  const supervisors: AgentSupervisorHandle[] = [];
  let agentIdx = 0;
  for (const agent of workforce.values()) {
    supervisors.push(
      superviseAgentLoop(agent, {
        startDelayMs: 500 + agentIdx * 300 + Math.floor(Math.random() * 500),
      }),
    );
    agentIdx++;
  }

  async function shutdown(signal: string): Promise<void> {
    log(`${signal} received; stopping scheduler, campaign runners, executor dispatch, heartbeat, and agent claim loops`);
    clearInterval(leaseRecoveryInterval);
    outboundWebhooks.stop();
    for (const supervisor of supervisors) supervisor.stop();
    executorDispatch.stop();
    campaignRunner.stop();
    revenueWorkforceRunner.stop();
    scheduler.stop();
    heartbeat.stop();
    // Allow already-started work and database/provider I/O to settle
    // naturally within the platform's termination grace period rather than
    // calling process.exit() here. Durable task/job claims remain
    // recoverable if the platform later terminates the process before a
    // cooperative operation settles.
    await Promise.allSettled(supervisors.map((supervisor) => supervisor.settled()));
  }

  return { workforce, scheduler, campaignRunner, revenueWorkforceRunner, supervisors, executorDispatch, heartbeat, shutdown };
}
