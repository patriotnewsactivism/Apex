import { describe, expect, it } from 'vitest';
import {
  applySyntheticProviderEvent,
  buildPracticePitchPlan,
  buildRunOutputRow,
  createHarnessWriteBack,
  createInMemoryRunOutputWriter,
  createInMemoryWebhookStore,
  drainOutboundWebhooks,
  enqueueOutboundWebhook,
  finishedRunInputForTask,
  outboundWebhookConfig,
  recordFinishedRunOutput,
  runKeyFor,
  runProviderWebhookHarness,
  signWebhookPayload,
  syntheticEngagementEvents,
  validatePracticePitchReadiness,
  validatePracticePitchScores,
  verifyWebhookSignature,
  type OutboundWebhookConfig,
} from '@workspace/core';

// Phase 5/6 gap closure proofs. No real sends, calls, or providers:
// fetch is injected, stores are in-memory with the same uniqueness
// contracts as the DB indexes.

describe('(a) per-run output ledger auto-write', () => {
  it('finished run with artifacts records an artifact row', async () => {
    const { writer, rows } = createInMemoryRunOutputWriter();
    const result = await recordFinishedRunOutput(
      {
        taskId: 't1', agentId: 'lead-dev', attempt: 0, outcome: 'done',
        objective: 'Ship fix', resultArtifacts: ['https://example.invalid/pr/1'],
      },
      writer,
    );
    expect(result.inserted).toBe(true);
    expect(result.zeroOutput).toBe(false);
    expect(rows).toHaveLength(1);
    expect(rows[0].artifactRef).toBe('https://example.invalid/pr/1');
    expect(rows[0].runKey).toBe('task:t1:attempt:0');
    expect(rows[0].detail.auto).toBe(true);
  });

  it('finished run with no output records explicit zero-output, not silence', async () => {
    const { writer, rows } = createInMemoryRunOutputWriter();
    const done = await recordFinishedRunOutput(
      { taskId: 't2', agentId: 'research', outcome: 'done', objective: 'Look around' },
      writer,
    );
    expect(done.zeroOutput).toBe(true);
    expect(rows[0].metricName).toBe('output_count');
    expect(rows[0].metricValue).toBe(0);
    expect(rows[0].detail.zeroOutput).toBe(true);
    expect(String(rows[0].detail.zeroOutputReason)).toContain('no artifact');

    const failed = await recordFinishedRunOutput(
      { taskId: 't3', agentId: 'research', outcome: 'failed', error: 'boom' },
      writer,
    );
    expect(failed.zeroOutput).toBe(true);
    expect(rows[1].detail.error).toBe('boom');
  });

  it('retry of the same finished run never double-writes; new attempt does', async () => {
    const { writer, rows } = createInMemoryRunOutputWriter();
    const input = {
      taskId: 't4', agentId: 'qa', attempt: 1, outcome: 'failed_retry_scheduled' as const,
      error: 'transient',
    };
    const first = await recordFinishedRunOutput(input, writer);
    const replay = await recordFinishedRunOutput(input, writer);
    expect(first.inserted).toBe(true);
    expect(replay.deduped).toBe(true);
    expect(rows).toHaveLength(1);

    const nextAttempt = await recordFinishedRunOutput(
      { ...input, attempt: 2, outcome: 'done', resultArtifacts: ['artifact://x'] },
      writer,
    );
    expect(nextAttempt.inserted).toBe(true);
    expect(rows).toHaveLength(2);
    expect(runKeyFor('t4', 2)).toBe('task:t4:attempt:2');
  });

  it('task mapping carries agent, attempt, objective, artifacts', () => {
    const row = buildRunOutputRow(
      finishedRunInputForTask(
        {
          id: 't5', title: 'Qualify leads', assignedAgentId: 'sales',
          retryCount: 2, resultArtifacts: ['lead-9'],
          context: { module: 'lead-gen' },
        },
        'done',
      ),
    );
    expect(row.agentId).toBe('sales');
    expect(row.module).toBe('lead-gen');
    expect(row.runKey).toBe('task:t5:attempt:2');
    expect(row.artifactRef).toBe('lead-9');
  });

  it('a finished run with a written answer is an output, a brush-off is not', () => {
    const map = (result: string | null, outcome: 'done' | 'failed' = 'done') =>
      buildRunOutputRow(finishedRunInputForTask({ id: 't6', assignedAgentId: 'research', result }, outcome));
    const report = 'Dallas has 41 independent HVAC firms with more than ten trucks. '.repeat(12);

    const written = map(report);
    expect(written.artifactType).toBe('written_result');
    expect(written.artifactRef).toBe('task:t6#result');
    expect(written.detail.zeroOutput).toBe(false);

    expect(map('Done.').detail.zeroOutput).toBe(true);
    expect(map(null).detail.zeroOutput).toBe(true);
    expect(map(`I am unable to access the code for the frontend. ${'Please advise. '.repeat(30)}`).detail.zeroOutput).toBe(true);
    expect(map(report, 'failed').detail.zeroOutput).toBe(true);
  });
});

const readyConfig: OutboundWebhookConfig = {
  enabled: true,
  targetUrl: 'https://hooks.example.invalid/apex',
  secret: 'test-secret',
  disabledReason: null,
};

describe('(b) generic outbound webhook sender loop', () => {
  it('config fails closed without enabled flag, url, or secret', () => {
    expect(outboundWebhookConfig({}).disabledReason).toContain('fail closed');
    expect(outboundWebhookConfig({ APEX_OUTBOUND_WEBHOOK_ENABLED: 'true' }).disabledReason)
      .toContain('URL');
    expect(outboundWebhookConfig({
      APEX_OUTBOUND_WEBHOOK_ENABLED: 'true',
      APEX_OUTBOUND_WEBHOOK_URL: 'https://hooks.example.invalid/x',
    }).disabledReason).toContain('SECRET');
    expect(outboundWebhookConfig({
      APEX_OUTBOUND_WEBHOOK_ENABLED: 'true',
      APEX_OUTBOUND_WEBHOOK_URL: 'http://hooks.example.invalid/x',
      APEX_OUTBOUND_WEBHOOK_SECRET: 's',
    }).disabledReason).toContain('https');
    expect(outboundWebhookConfig({
      APEX_OUTBOUND_WEBHOOK_ENABLED: 'true',
      APEX_OUTBOUND_WEBHOOK_URL: 'https://hooks.example.invalid/x',
      APEX_OUTBOUND_WEBHOOK_SECRET: 's',
    }).disabledReason).toBeNull();
  });

  it('disabled config drains nothing and never calls fetch', async () => {
    const store = createInMemoryWebhookStore();
    await enqueueOutboundWebhook(
      { eventType: 'deal.won', payload: { id: 1 }, deliveryKey: 'k-disabled' },
      { config: readyConfig, store },
    );
    let calls = 0;
    const result = await drainOutboundWebhooks({
      config: outboundWebhookConfig({}),
      store,
      fetchFn: async () => { calls += 1; return { status: 200 }; },
    });
    expect(calls).toBe(0);
    expect(result.sent).toBe(0);
    expect(result.disabledReason).toContain('fail closed');
    expect(store.rows[0].status).toBe('queued');
  });

  it('delivers signed JSON through injected fetch and audits the outcome', async () => {
    const store = createInMemoryWebhookStore();
    const queued = await enqueueOutboundWebhook(
      { eventType: 'deal.won', payload: { id: 7 }, deliveryKey: 'k-1' },
      { config: readyConfig, store },
    );
    expect(queued.deduped).toBe(false);
    // Same delivery key enqueued again: deduped, one audit row.
    const again = await enqueueOutboundWebhook(
      { eventType: 'deal.won', payload: { id: 7 }, deliveryKey: 'k-1' },
      { config: readyConfig, store },
    );
    expect(again.deduped).toBe(true);
    expect(store.rows).toHaveLength(1);

    const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const result = await drainOutboundWebhooks({
      config: readyConfig,
      store,
      fetchFn: async (url, init) => {
        seen.push({ url, headers: init.headers, body: init.body });
        return { status: 204 };
      },
    });
    expect(result).toMatchObject({ sent: 1, delivered: 1, failed: 0 });
    expect(seen[0].url).toBe('https://hooks.example.invalid/apex');
    expect(verifyWebhookSignature('test-secret', seen[0].body, seen[0].headers['x-apex-signature']))
      .toBe(true);
    expect(store.rows[0].status).toBe('delivered');
    expect(store.rows[0].responseStatus).toBe(204);
    expect(store.rows[0].attempt).toBe(1);

    // Delivered rows are not resent on the next pass.
    const second = await drainOutboundWebhooks({
      config: readyConfig, store,
      fetchFn: async () => { throw new Error('must not be called'); },
    });
    expect(second.sent).toBe(0);
  });

  it('failures schedule capped retries, then fail at the attempt cap', async () => {
    const store = createInMemoryWebhookStore();
    const now = new Date('2026-12-05T12:00:00Z');
    await enqueueOutboundWebhook(
      { eventType: 'story.published', payload: {}, deliveryKey: 'k-retry' },
      { config: readyConfig, store, now },
    );
    const first = await drainOutboundWebhooks({
      config: readyConfig, store, now,
      fetchFn: async () => ({ status: 500 }),
    });
    expect(first.retryScheduled).toBe(1);
    expect(store.rows[0].status).toBe('retry_scheduled');
    expect(store.rows[0].attempt).toBe(1);
    expect(store.rows[0].nextAttemptAt?.toISOString()).toBe('2026-12-05T12:00:30.000Z');
    expect(store.rows[0].lastError).toBe('HTTP 500');

    // Not due yet: a pass before nextAttemptAt sends nothing.
    const early = await drainOutboundWebhooks({
      config: readyConfig, store, now,
      fetchFn: async () => { throw new Error('must not be called'); },
    });
    expect(early.sent).toBe(0);

    // Exhaust attempts: each due pass bumps attempt until the cap fails it.
    let clock = new Date('2026-12-05T13:00:00Z');
    for (let i = 0; i < 6; i += 1) {
      await drainOutboundWebhooks({
        config: readyConfig, store, now: clock,
        fetchFn: async () => { throw new Error('connection refused'); },
      });
      clock = new Date(clock.getTime() + 2 * 3600_000);
      if (store.rows[0].status === 'failed') break;
    }
    expect(store.rows[0].status).toBe('failed');
    expect(store.rows[0].attempt).toBe(5);
    expect(store.rows[0].nextAttemptAt).toBeNull();
  });

  it('dry-run records and previews signed requests, sends nothing', async () => {
    const store = createInMemoryWebhookStore();
    const dry = await enqueueOutboundWebhook(
      { eventType: 'test.ping', payload: { ok: true }, deliveryKey: 'k-dry' },
      { config: readyConfig, store, dryRun: true },
    );
    expect(dry.status).toBe('dry_run');
    await enqueueOutboundWebhook(
      { eventType: 'deal.won', payload: { id: 3 }, deliveryKey: 'k-live' },
      { config: readyConfig, store },
    );
    let calls = 0;
    const result = await drainOutboundWebhooks({
      config: readyConfig, store, dryRun: true,
      fetchFn: async () => { calls += 1; return { status: 200 }; },
    });
    expect(calls).toBe(0);
    expect(result.sent).toBe(0);
    expect(result.previews).toHaveLength(1);
    expect(result.previews[0].deliveryKey).toBe('k-live');
    expect(verifyWebhookSignature('test-secret', result.previews[0].body, result.previews[0].signature))
      .toBe(true);
    // Dry-run audit row and queued row both untouched by the preview pass.
    expect(store.rows.find((r) => r.deliveryKey === 'k-dry')?.status).toBe('dry_run');
    expect(store.rows.find((r) => r.deliveryKey === 'k-live')?.status).toBe('queued');
  });
});

describe('(c) provider webhook test harness', () => {
  it('synthetic signed email/SMS/call events write back timeline, drip, suppression, attribution', () => {
    const { store, firstPass, countsAfterFirst } = runProviderWebhookHarness('harness-secret');
    expect(firstPass.every((r) => r.accepted && !r.deduped)).toBe(true);
    expect(countsAfterFirst).toEqual({
      timeline: 6, dripStops: 2, suppressions: 2, attributions: 4,
    });
    expect(store.timeline.map((t) => t.kind)).toContain('call_booked');
    expect(store.dripStops.map((d) => d.status).sort())
      .toEqual(['stopped_opt_out', 'stopped_reply']);
    expect(store.suppressions.map((s) => s.reason).sort())
      .toEqual(['email_bounced', 'sms_opt_out']);
  });

  it('replay of identical signed events is deduped: nothing written twice', () => {
    const { replayPass, countsAfterFirst, countsAfterReplay } =
      runProviderWebhookHarness('harness-secret');
    expect(replayPass.every((r) => r.accepted && r.deduped)).toBe(true);
    expect(countsAfterReplay).toEqual(countsAfterFirst);
  });

  it('bad signature, wrong secret, and unknown shape write nothing', () => {
    const store = createHarnessWriteBack();
    const [event] = syntheticEngagementEvents('right-secret');
    const tampered = applySyntheticProviderEvent(store, 'right-secret', {
      provider: event.provider,
      rawBody: event.rawBody.replace('email.opened', 'email.clicked'),
      signature: event.signature,
    });
    expect(tampered.accepted).toBe(false);
    const wrongSecret = applySyntheticProviderEvent(store, 'wrong-secret', {
      provider: event.provider, rawBody: event.rawBody, signature: event.signature,
    });
    expect(wrongSecret.accepted).toBe(false);
    const noSecret = applySyntheticProviderEvent(store, '', {
      provider: event.provider, rawBody: event.rawBody, signature: event.signature,
    });
    expect(noSecret.accepted).toBe(false);
    expect(noSecret.reason).toContain('fail closed');

    const unknownBody = JSON.stringify({ type: 'email.opened' });
    const unknown = applySyntheticProviderEvent(store, 'right-secret', {
      provider: 'resend',
      rawBody: unknownBody,
      signature: signWebhookPayload('right-secret', unknownBody),
    });
    expect(unknown.accepted).toBe(false);
    expect(store.timeline).toHaveLength(0);
    expect(store.appliedEventKeys.size).toBe(0);
  });
});

describe('(d) practice-pitch simulation readiness (no call placed)', () => {
  const lead = {
    id: 'lead-1',
    companyName: 'Acme Plumbing',
    decisionMakerName: 'Jane',
    industry: 'plumbing',
    city: 'Houston',
    outreachAngle: 'answer every after-hours call',
    contactPhone: '+17135550199',
  };

  it('ready only with operator phone, operator-only destination, explicit click, no auto-dial', () => {
    const { plan } = buildPracticePitchPlan(lead, true);
    const readiness = validatePracticePitchReadiness({
      lead, operatorPhone: '+18325550100', plan,
    });
    expect(readiness.ready).toBe(true);
    expect(readiness.checks.every((c) => c.passed)).toBe(true);
    expect(JSON.stringify(plan)).not.toContain('7135550199');
  });

  it('not ready without operator phone or with a tampered plan', () => {
    const { plan } = buildPracticePitchPlan(lead, true);
    expect(validatePracticePitchReadiness({ lead, operatorPhone: null, plan }).ready)
      .toBe(false);
    const tampered = plan
      ? { ...plan, autoDial: true as unknown as false }
      : null;
    const check = validatePracticePitchReadiness({
      lead, operatorPhone: '+18325550100', plan: tampered,
    });
    expect(check.ready).toBe(false);
    expect(check.checks.find((c) => c.key === 'no_auto_dial')?.passed).toBe(false);
    expect(validatePracticePitchReadiness({
      lead, operatorPhone: '+18325550100', plan: null,
    }).ready).toBe(false);
  });

  it('scorecard validation rejects missing, out-of-range, and unknown keys', () => {
    expect(validatePracticePitchScores({
      opening: 2, angle: 2, qualifying: 1, objections: 1, close: 2,
    }).ok).toBe(true);
    expect(validatePracticePitchScores({ opening: 2 }).ok).toBe(false);
    expect(validatePracticePitchScores({
      opening: 5, angle: 2, qualifying: 1, objections: 1, close: 2,
    }).errors.join(' ')).toContain('out of range');
    expect(validatePracticePitchScores({
      opening: 2, angle: 2, qualifying: 1, objections: 1, close: 2, bonus: 2,
    }).errors.join(' ')).toContain('unknown');
    expect(validatePracticePitchScores(null).ok).toBe(false);
  });
});
