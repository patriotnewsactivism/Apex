import { describe, expect, it } from 'vitest';
import {
  attendanceDisplay,
  answerGuidedQuestion,
  buildAttendeeSummary,
  BUILD_MY_BOT_CAPTURE_DEPENDENCY,
  BUILD_MY_BOT_TRACKS,
  BUYER_TRACK,
  BUYER_WORKED_EXAMPLE,
  calculateBuyerRoi,
  calculateCommission,
  calculatePartnerShare,
  commissionTierFor,
  completeGuidedProgress,
  confirmGuidedAssumption,
  decideTrigger,
  deploymentActivationBlockers,
  evaluateDeploymentCost,
  followupRequestOnSubmit,
  hostPaceStep,
  newGuidedProgress,
  nextGuidedPrompt,
  normalizeGuidedTrack,
  normalizeManagedDeployment,
  PAID_PARTNER_BUY_IN_USD,
  PAID_PARTNER_TRACK,
  PARTNER_WORKED_EXAMPLE,
  previewGuidedTrack,
  PROPOSED_WEBINAR_PACKAGING,
  publishGuidedTrack,
  SALES_AGENT_TIERS,
  SALES_AGENT_TRACK,
  schedulerSurface,
  stepAccessibility,
  summarizeGuidedMetrics,
  summarizePackagingMeasurements,
  summarizeProgression,
  switchProgressChannel,
  trackAccessibleFromWorkspace,
  VOICE_PLANS,
} from '@workspace/core';

describe('Manual Phase 2: guided track model', () => {
  it('normalizes steps/questions/media/calculations/finish and scopes to a workspace', () => {
    expect(BUYER_TRACK.workspaceId).toBe('buildmybot-commercial');
    expect(BUYER_TRACK.steps.some((s) => s.kind === 'calculation')).toBe(true);
    expect(BUYER_TRACK.finishAction.kind).toBe('setup');
    expect(trackAccessibleFromWorkspace(BUYER_TRACK, 'buildmybot-commercial')).toBe(true);
    expect(trackAccessibleFromWorkspace(BUYER_TRACK, 'someone-else')).toBe(false);
    expect(() => normalizeGuidedTrack({ ...BUYER_TRACK, workspaceId: '' })).toThrow(/workspace/);
  });

  it('commercial tracks must not pull owner-private newsroom assets', () => {
    expect(() => normalizeGuidedTrack({ ...BUYER_TRACK, assetRefs: ['newsroom:story-1'] })).toThrow(/newsroom/);
    const priv = normalizeGuidedTrack({ ...BUYER_TRACK, visibility: 'owner_private', assetRefs: ['newsroom:story-1'] });
    expect(priv.visibility).toBe('owner_private');
  });

  it('preview before publish: draft tracks render preview but stay unpublished', () => {
    for (const track of BUILD_MY_BOT_TRACKS) {
      const preview = previewGuidedTrack(track);
      expect(track.status).toBe('draft');
      expect(preview.stepCount).toBeGreaterThan(0);
      // Finish routes are unverified seams, so publishing is blocked honestly.
      expect(preview.publishable).toBe(false);
      expect(preview.publishBlockers.join(' ')).toMatch(/route is not verified/);
      expect(() => publishGuidedTrack(track)).toThrow(/not publishable/);
    }
  });

  it('publishes only when preview is clean', () => {
    const ready = normalizeGuidedTrack({
      ...BUYER_TRACK,
      finishAction: { kind: 'booking', label: 'Book', route: '/book' },
    });
    expect(previewGuidedTrack(ready).publishable).toBe(true);
    expect(publishGuidedTrack(ready).status).toBe('published');
  });

  it('media placeholders stay labeled with captions state and a text path', () => {
    const demo = BUYER_TRACK.steps.find((s) => s.id === 'receptionist-demo')!;
    const a11y = stepAccessibility(demo);
    expect(demo.media?.placeholder).toBe(true);
    expect(demo.media?.src).toBeNull();
    expect(a11y.mediaLabel).toMatch(/Placeholder/);
    expect(a11y.captionsLabel).toMatch(/Captions not yet available/);
    expect(a11y.textPath).toContain(demo.title);
  });

  it('honest attendance still hides the count below 10', () => {
    expect(attendanceDisplay(3)).toEqual({ label: 'Live now', showCount: false, count: null });
    expect(attendanceDisplay(10).count).toBe(10);
  });
});

describe('Manual Phase 2: progress, channels, host pace, summary, seam', () => {
  it('one progress record resumes across channel switch without re-asking', () => {
    let progress = newGuidedProgress({ sessionId: 's1', attendeeId: 'a1', trackSlug: BUYER_TRACK.slug, channel: 'avatar' });
    const first = nextGuidedPrompt(BUYER_TRACK, progress);
    expect(first?.question.id).toBe('missed-callers');
    progress = answerGuidedQuestion(BUYER_TRACK, progress, 'missed-callers', '20');
    // Assumption must be confirmed before moving on.
    expect(nextGuidedPrompt(BUYER_TRACK, progress)).toMatchObject({ needsConfirmation: true });
    progress = confirmGuidedAssumption(progress, 'missed-callers');
    progress = switchProgressChannel(progress, 'text');
    expect(progress.channel).toBe('text');
    expect(progress.answers['missed-callers']).toBe('20');
    expect(nextGuidedPrompt(BUYER_TRACK, progress)?.question.id).toBe('recovery-rate');
    // Correcting an answer invalidates its confirmation.
    progress = answerGuidedQuestion(BUYER_TRACK, progress, 'missed-callers', '25');
    expect(progress.confirmedAssumptions).not.toContain('missed-callers');
  });

  it('host controls pace and jumps back to explanation targets', () => {
    const roiIndex = BUYER_TRACK.steps.findIndex((s) => s.id === 'roi');
    expect(hostPaceStep(BUYER_TRACK, roiIndex, 'advance')).toBe(roiIndex + 1);
    expect(hostPaceStep(BUYER_TRACK, roiIndex, 'hold')).toBe(roiIndex);
    const summaryIndex = BUYER_TRACK.steps.findIndex((s) => s.id === 'summary');
    expect(BUYER_TRACK.steps[hostPaceStep(BUYER_TRACK, summaryIndex, 'jump_back')]!.id).toBe('roi');
    expect(hostPaceStep(BUYER_TRACK, summaryIndex, 'jump_to', 'opener')).toBe(0);
    expect(() => hostPaceStep(BUYER_TRACK, 0, 'jump_to', 'nope')).toThrow();
  });

  it('attendee summary carries answers, confirmation, CTA, and text fallback', () => {
    let progress = newGuidedProgress({ sessionId: 's1', attendeeId: 'a1', trackSlug: BUYER_TRACK.slug });
    progress = confirmGuidedAssumption(answerGuidedQuestion(BUYER_TRACK, progress, 'missed-callers', '20'), 'missed-callers');
    progress = completeGuidedProgress(progress);
    const summary = buildAttendeeSummary(BUYER_TRACK, progress);
    expect(summary.completed).toBe(true);
    expect(summary.answers[0]).toMatchObject({ answer: '20', confirmed: true });
    expect(summary.cta.label).toMatch(/guided setup or book/);
    expect(summary.textFallback).toContain('Next step:');
  });

  it('follow-up persists only on submit, never on view', () => {
    const progress = newGuidedProgress({ sessionId: 's1', attendeeId: 'a1', trackSlug: BUYER_TRACK.slug });
    expect(followupRequestOnSubmit({ track: BUYER_TRACK, progress, submitted: false })).toBeNull();
    const submitted = followupRequestOnSubmit({ track: BUYER_TRACK, progress, submitted: true });
    expect(submitted?.kind).toBe('setup');
  });

  it('metrics: completed, qualified bookings, abandonment, cost, support — honest nulls', () => {
    const [m] = summarizeGuidedMetrics([
      { trackSlug: 't', status: 'completed', qualifiedBooking: true, deliveryCostMicros: 1000, supportMinutes: 5 },
      { trackSlug: 't', status: 'abandoned', qualifiedBooking: false, deliveryCostMicros: 500, supportMinutes: 0 },
    ]);
    expect(m).toMatchObject({ started: 2, completed: 1, abandoned: 1, qualifiedBookings: 1, completionRate: 0.5, abandonmentRate: 0.5, deliveryCostMicros: 1500, supportMinutes: 5, costPerQualifiedBookingMicros: 1500 });
    expect(summarizeGuidedMetrics([])).toEqual([]);
  });
});

describe('Manual Phase 3: buyer calculator', () => {
  it('pins the worked example: 20 / 50% / 25% / $120 / 180min Lite = $94 cost, $206 net, $56 half, break-even 1', () => {
    const r = calculateBuyerRoi(BUYER_WORKED_EXAMPLE);
    expect(r.expectedCustomers).toBe(2.5);
    expect(r.overageMinutes).toBe(30);
    expect(r.overageCostUsd).toBe(15); // 30 min × $0.50
    expect(r.monthlyCostUsd).toBe(94); // $79 + $15
    expect(r.estimatedNetGainUsd).toBe(206);
    expect(r.halfRecoveryNetGainUsd).toBe(56);
    expect(r.breakEvenCustomers).toBe(1);
    expect(r.estimate).toBe(true);
    expect(r.estimateLabel).toMatch(/Estimate/);
  });

  it('voice plans are Lite $79/150, Pro $174/450, Max $279/1000, $0.50 overage, terms unverified', () => {
    expect(VOICE_PLANS.map((p) => [p.id, p.monthlyUsd, p.includedMinutes, p.overagePerMinuteUsd, p.termsVerified])).toEqual([
      ['lite', 79, 150, 0.5, false],
      ['pro', 174, 450, 0.5, false],
      ['max', 279, 1000, 0.5, false],
    ]);
  });

  it('zero gross profit cannot break even; break-even rounds up', () => {
    const zero = calculateBuyerRoi({ ...BUYER_WORKED_EXAMPLE, grossProfitPerCustomerUsd: 0 });
    expect(zero.cannotBreakEven).toBe(true);
    expect(zero.breakEvenCustomers).toBeNull();
    const ceil = calculateBuyerRoi({ ...BUYER_WORKED_EXAMPLE, grossProfitPerCustomerUsd: 50 });
    expect(ceil.breakEvenCustomers).toBe(2); // ceil(94/50)
  });

  it('buyer track opens with the missed-call question and keeps SMS marketing out', () => {
    expect(BUYER_TRACK.steps[0]!.narration).toContain('what happens when a new customer calls?');
    const text = JSON.stringify(BUYER_TRACK).toLowerCase();
    expect(text).not.toContain('sms');
    expect(BUYER_TRACK.steps.filter((s) => s.question).map((s) => s.question!.id)).toEqual([
      'missed-callers', 'recovery-rate', 'close-rate', 'gross-profit', 'ai-minutes', 'other-costs',
    ]);
  });
});

describe('Manual Phase 3: sales-agent and paid-partner tracks', () => {
  it('tiers are 20/30/40/50 at 0-49 / 50-149 / 150-250 / 251+', () => {
    expect(SALES_AGENT_TIERS.map((t) => t.rate)).toEqual([0.2, 0.3, 0.4, 0.5]);
    expect(commissionTierFor(49).rate).toBe(0.2);
    expect(commissionTierFor(50).rate).toBe(0.3);
    expect(commissionTierFor(150).rate).toBe(0.4);
    expect(commissionTierFor(250).rate).toBe(0.4);
    expect(commissionTierFor(251).rate).toBe(0.5);
  });

  it('commission on collected less direct costs; renew/cancel/refund behavior', () => {
    const base = { activePayingClients: 60, collectedRevenueUsd: 99, directCostsUsd: 30 };
    expect(calculateCommission(base)).toMatchObject({ commissionableUsd: 69, commissionUsd: 20.7 });
    expect(calculateCommission({ ...base, event: 'renewal' }).commissionUsd).toBe(20.7);
    expect(calculateCommission({ ...base, event: 'cancellation' }).commissionUsd).toBe(0);
    expect(calculateCommission({ ...base, event: 'refund' }).commissionUsd).toBe(-20.7);
    expect(SALES_AGENT_TRACK.finishAction.kind).toBe('onboarding');
  });

  it('partner worked example: $99 − $30 at 50% = $34.50; buy-in stays open', () => {
    const r = calculatePartnerShare(PARTNER_WORKED_EXAMPLE);
    expect(r.partnerShareUsd).toBe(34.5);
    expect(r.buyInUsd).toBeNull();
    expect(PAID_PARTNER_BUY_IN_USD).toBeNull();
    expect(PAID_PARTNER_TRACK.finishAction.kind).toBe('application');
    expect(JSON.stringify(PAID_PARTNER_TRACK)).toContain('buy-in amount is still open');
  });

  it('capture dependency is documented, captures are placeholders, nothing faked', () => {
    expect(BUILD_MY_BOT_CAPTURE_DEPENDENCY.mustConfirmBeforeRecording).toContain('Phone-to-inbox flow');
    for (const track of BUILD_MY_BOT_TRACKS) {
      for (const step of track.steps) {
        if (step.media) {
          expect(step.media.placeholder).toBe(true);
          expect(step.media.src).toBeNull();
        }
      }
    }
  });
});

describe('Manual Phase 4: workforce day-to-day', () => {
  const deployment = normalizeManagedDeployment({
    id: 'dep-1', name: 'BuildMyBot pilot', objective: 'Qualified meetings', owner: 'Matthew',
    target: 'Home-service owners', approvedChannels: ['email', 'webinar'],
    handoffCriteria: 'Qualified conversation booked', dailyCostLimitMicros: 1_000_000,
    monthlyCostLimitMicros: 10_000_000, status: 'active',
  });

  it('deployment surface requires objective/owner/target/channels/handoff/cost limits', () => {
    expect(deploymentActivationBlockers(deployment)).toEqual([]);
    expect(deploymentActivationBlockers(normalizeManagedDeployment({ name: 'Empty one' })).length).toBe(6);
  });

  it('cost limits fail closed', () => {
    expect(evaluateDeploymentCost({ deployment, spentTodayMicros: 999_999, spentThisMonthMicros: 0, nextActionCostMicros: 2 }).allowed).toBe(false);
    expect(evaluateDeploymentCost({ deployment, spentTodayMicros: 0, spentThisMonthMicros: 0, nextActionCostMicros: 2 }).allowed).toBe(true);
  });

  it('trigger decisions: duplicate replay, opt-out stop, unapproved channel, recovery defer', () => {
    const event = { eventId: 'e1', deploymentId: 'dep-1', channel: 'email' as const, kind: 'reply', contactId: 'c1', occurredAt: new Date().toISOString() };
    const base = { deployment, event, alreadyProcessedEventIds: new Set<string>(), optedOutContactChannels: new Set<string>() };
    expect(decideTrigger(base).action).toBe('process');
    expect(decideTrigger({ ...base, alreadyProcessedEventIds: new Set(['e1']) }).action).toBe('skip_duplicate');
    expect(decideTrigger({ ...base, optedOutContactChannels: new Set(['c1:email']) }).action).toBe('stop_opt_out');
    expect(decideTrigger({ ...base, event: { ...event, channel: 'sms' as const } }).action).toBe('skip_unapproved_channel');
    expect(decideTrigger({ ...base, systemRecovering: true }).action).toBe('defer_recovery');
  });

  it('scheduler surface shows last success, next due, and overdue', () => {
    const [job] = schedulerSurface([{
      id: 'j1', name: 'Research batch', kind: 'research_batch',
      lastSuccessfulRunAt: '2026-12-05T00:00:00Z', lastRunOutcome: 'ok',
      nextDueAt: '2026-12-05T01:00:00Z', status: 'active',
    }], new Date('2026-12-05T02:00:00Z'));
    expect(job!.overdue).toBe(true);
    expect(job!.lastSuccessfulRunAt).toBeTruthy();
  });

  it('progression keeps projected vs verified distinct with source + drill-down', () => {
    const stages = summarizeProgression([
      { accountId: 'a1', stage: 'researched', source: 'lead research', drillDownRef: 'lead:a1', verified: true },
      { accountId: 'a2', stage: 'revenue', source: 'stripe', drillDownRef: 'deal:a2', verified: true, revenueUsd: 500 },
      { accountId: 'a3', stage: 'revenue', source: 'forecast', drillDownRef: 'deal:a3', verified: false, revenueUsd: 900 },
    ]);
    expect(stages.map((s) => s.stage)).toEqual(['researched', 'qualified', 'meeting', 'opportunity', 'revenue']);
    const revenue = stages.at(-1)!;
    expect(revenue).toMatchObject({ verifiedCount: 1, projectedCount: 1, verifiedRevenueUsd: 500, projectedRevenueUsd: 900 });
    expect(revenue.sources).toEqual(['stripe', 'forecast']);
    expect(revenue.drillDownRefs).toContain('deal:a2');
  });
});

describe('Manual Phase 5: packaging measurement instrumentation only', () => {
  it('summarizes completion, qualified bookings, avatar/model cost, setup, support per track', () => {
    const [s] = summarizePackagingMeasurements([{
      trackSlug: 'buildmybot-buyer', deploymentId: 'dep-1', sessionsStarted: 10, sessionsCompleted: 8,
      qualifiedBookings: 2, avatarCostMicros: 4000, modelCostMicros: 1000, setupMinutes: 60, supportMinutes: 16,
    }]);
    expect(s).toMatchObject({
      completionRate: 0.8, qualifiedBookings: 2, deliveryCostMicros: 5000,
      costPerCompletedMicros: 625, costPerQualifiedBookingMicros: 2500, supportMinutesPerCompleted: 2,
    });
  });

  it('groups by deployment and nulls rates on zero denominators', () => {
    const [s] = summarizePackagingMeasurements([{
      trackSlug: 't', deploymentId: 'dep-9', sessionsStarted: 0, sessionsCompleted: 0,
      qualifiedBookings: 0, avatarCostMicros: 0, modelCostMicros: 0, setupMinutes: 0, supportMinutes: 0,
    }], 'deployment');
    expect(s!.key).toBe('dep-9');
    expect(s!.completionRate).toBeNull();
    expect(s!.costPerQualifiedBookingMicros).toBeNull();
  });

  it('proposed packaging stays unpublished and Matthew-owned', () => {
    expect(PROPOSED_WEBINAR_PACKAGING.status).toBe('proposed_unpublished');
    expect(PROPOSED_WEBINAR_PACKAGING.decisionOwner).toBe('Matthew');
    expect(PROPOSED_WEBINAR_PACKAGING.staysPrivate).toContain('Apex owner newsroom');
  });
});
