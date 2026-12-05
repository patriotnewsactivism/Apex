import { describe, expect, it } from 'vitest';
import {
  decideTrigger,
  mergeGuidedProgress,
  newGuidedProgress,
  normalizeManagedDeployment,
  pilotIntakeRateLimit,
  runApexAcceptanceDryRun,
  triggerDecisionConsumesEvent,
  validatePackagingMeasurementFact,
  validatePilotApplication,
} from '@workspace/core';

// Round 2 integration acceptance: the dry-run harness plus the fail-closed
// fixes it exposed. No DB, no sends, no calls.

describe('round2 acceptance dry-run harness', () => {
  it('passes every check and sends nothing', () => {
    const report = runApexAcceptanceDryRun();
    expect(report.dryRun).toBe(true);
    expect(report.sendsNothing).toBe(true);
    expect(report.failed).toBe(0);
    expect(report.passed).toBe(report.checks.length);
    expect(report.checks.map((c) => c.id)).toEqual(expect.arrayContaining([
      'guided.publish-gate-blocks-draft',
      'guided.resume-channel-switch',
      'workforce.trigger-recovery-then-dedupe',
      'workforce.trigger-optout-and-inactive',
      'packaging.instrumentation',
      'tracks.buyer-calculator',
      'tracks.partner-share-buyin-open',
      'webinar.honest-attendance',
      'integrations.webhook-fail-closed',
      'pilot.intake-validation',
    ]));
  });
});

describe('round2 trigger fail-closed fixes', () => {
  const deployment = normalizeManagedDeployment({
    id: 'dep-1', name: 'Pilot deployment', objective: 'Meetings', owner: 'Matthew',
    target: 'Owners', approvedChannels: ['email'], handoffCriteria: 'Booked',
    dailyCostLimitMicros: 1000, monthlyCostLimitMicros: 10000, status: 'active',
  });
  const event = {
    eventId: 'e1', deploymentId: 'dep-1', channel: 'email' as const, kind: 'reply',
    contactId: 'c1', occurredAt: new Date().toISOString(),
  };
  const base = {
    deployment, event, alreadyProcessedEventIds: new Set<string>(),
    optedOutContactChannels: new Set<string>(),
  };

  it('opt-out :all stops every channel and outranks unapproved channel', () => {
    expect(decideTrigger({ ...base, optedOutContactChannels: new Set(['c1:all']) }).action)
      .toBe('stop_opt_out');
    expect(decideTrigger({
      ...base,
      event: { ...event, channel: 'sms' as const },
      optedOutContactChannels: new Set(['c1:all']),
    }).action).toBe('stop_opt_out');
  });

  it('inactive deployments process nothing; invalid status normalizes to draft', () => {
    expect(decideTrigger({ ...base, deployment: { ...deployment, status: 'paused' } }).action)
      .toBe('skip_inactive_deployment');
    expect(normalizeManagedDeployment({ name: 'Xyz', status: 'bogus' as never }).status).toBe('draft');
  });

  it('defer_recovery does not consume the dedupe key', () => {
    expect(triggerDecisionConsumesEvent(decideTrigger({ ...base, systemRecovering: true }))).toBe(false);
    expect(triggerDecisionConsumesEvent(decideTrigger(base))).toBe(true);
  });
});

describe('round2 progress merge + packaging validation + pilot intake', () => {
  it('stale resume patch cannot regress step, wipe confirmations, or un-complete', () => {
    const done = {
      ...newGuidedProgress({ sessionId: 's', attendeeId: 'a', trackSlug: 't' }),
      currentStepIndex: 3, answers: { missed: '20' }, confirmedAssumptions: ['missed'],
      status: 'completed' as const, completedAt: '2026-12-05T00:00:00Z',
    };
    const merged = mergeGuidedProgress(done, {
      channel: 'text', currentStepIndex: 0, answers: {}, confirmedAssumptions: [], status: 'in_progress',
    });
    expect(merged).toMatchObject({
      channel: 'text', currentStepIndex: 3, status: 'completed',
      answers: { missed: '20' }, confirmedAssumptions: ['missed'],
    });
    const corrected = mergeGuidedProgress(done, { answers: { missed: '30' } });
    expect(corrected.confirmedAssumptions).toEqual([]);
  });

  it('packaging facts that would manufacture >100% rates are rejected', () => {
    expect(() => validatePackagingMeasurementFact({
      trackSlug: 't', sessionsStarted: 5, sessionsCompleted: 6,
    })).toThrow(/cannot exceed/);
    expect(() => validatePackagingMeasurementFact({
      trackSlug: 't', sessionsStarted: 5, sessionsCompleted: 5, qualifiedBookings: 6,
    })).toThrow(/cannot exceed/);
    expect(() => validatePackagingMeasurementFact({ trackSlug: 't', sessionsStarted: -1 })).toThrow();
  });

  it('pilot intake: honeypot, dedupe key stability, rate limit', () => {
    const input = { sell: 'Roofing', reach: 'Property managers', qualified: 'Budget owner', email: 'A@B.com' };
    const first = validatePilotApplication(input);
    const second = validatePilotApplication(input);
    expect(first.ok && second.ok && first.application.dedupeKey === second.application.dedupeKey).toBe(true);
    expect(validatePilotApplication({ ...input, companyWebsite: 'http://spam' }))
      .toMatchObject({ ok: false, spam: true });
    const attempts = new Map<string, number[]>();
    for (let i = 0; i < 5; i += 1) expect(pilotIntakeRateLimit(attempts, '1.2.3.4', 1000)).toBe(true);
    expect(pilotIntakeRateLimit(attempts, '1.2.3.4', 1000)).toBe(false);
    expect(pilotIntakeRateLimit(attempts, '1.2.3.4', 1000 + 61 * 60_000)).toBe(true);
  });
});
