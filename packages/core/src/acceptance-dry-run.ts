// APEX acceptance checks, runnable in test / dry-run (round 2 integration).
//
// One deterministic pass over the manual Phase 0-5 + Phase 5/6 acceptance
// surface that can be proven without live systems: guided-track publish
// gate, resume + channel switch, calculator pins, workforce trigger
// dedupe / opt-out / recovery, packaging instrumentation, honest
// attendance, fail-closed outbound webhooks, and pilot intake validation.
// It touches no database, sends nothing, places no call, and invents no
// metric: every check asserts real behavior of the production pure logic
// the routes call. Live proofs (real sends, rehearsals, deploy) remain
// separate and are NOT claimed here.

import { attendanceDisplay } from './webinar-platform.js';
import {
  answerGuidedQuestion,
  buildAttendeeSummary,
  confirmGuidedAssumption,
  followupRequestOnSubmit,
  mergeGuidedProgress,
  newGuidedProgress,
  nextGuidedPrompt,
  normalizeGuidedTrack,
  previewGuidedTrack,
  publishGuidedTrack,
  switchProgressChannel,
  type GuidedTrack,
} from './guided-webinar.js';
import {
  BUYER_TRACK,
  BUYER_WORKED_EXAMPLE,
  calculateBuyerRoi,
  calculatePartnerShare,
  PAID_PARTNER_BUY_IN_USD,
  PARTNER_WORKED_EXAMPLE,
} from './buildmybot-tracks.js';
import {
  decideTrigger,
  normalizeManagedDeployment,
  triggerDecisionConsumesEvent,
  type TriggerEvent,
} from './workforce-operations.js';
import {
  PROPOSED_WEBINAR_PACKAGING,
  summarizePackagingMeasurements,
  validatePackagingMeasurementFact,
} from './packaging-measurement.js';
import { outboundWebhookConfig } from './outbound-webhooks.js';
import { validatePilotApplication } from './pilot-intake.js';

export interface AcceptanceCheck {
  id: string;
  phase: string;
  pass: boolean;
  detail: string;
}

export interface AcceptanceDryRunReport {
  dryRun: true;
  sendsNothing: true;
  passed: number;
  failed: number;
  checks: AcceptanceCheck[];
}

function cleanTrack(): GuidedTrack {
  return normalizeGuidedTrack({
    slug: 'acceptance-track',
    title: 'Acceptance track',
    workspaceId: 'acceptance-workspace',
    visibility: 'commercial',
    assetRefs: [],
    status: 'draft',
    finishAction: { kind: 'application', label: 'Apply', route: '/apply' },
    steps: [
      { id: 'open', kind: 'content', title: 'Open', narration: 'Welcome.' },
      {
        id: 'ask', kind: 'question', title: 'Ask', narration: '',
        question: { id: 'missed', prompt: 'Missed callers?', explanation: 'Monthly unique.', input: 'number', confirmAssumption: true },
      },
      { id: 'summary', kind: 'summary', title: 'Summary', narration: '' },
      { id: 'finish', kind: 'finish', title: 'Finish', narration: '' },
    ],
  });
}

export function runApexAcceptanceDryRun(now = new Date('2026-12-05T18:00:00Z')): AcceptanceDryRunReport {
  const checks: AcceptanceCheck[] = [];
  const check = (id: string, phase: string, pass: boolean, detail: string) =>
    checks.push({ id, phase, pass: Boolean(pass), detail });

  // Phase 2: publish gate.
  const buyerPreview = previewGuidedTrack(BUYER_TRACK);
  check('guided.publish-gate-blocks-draft', 'manual-2',
    !buyerPreview.publishable && buyerPreview.publishBlockers.length > 0,
    `BuildMyBot buyer draft stays unpublished: ${buyerPreview.publishBlockers.join('; ')}`);
  const published = publishGuidedTrack(cleanTrack());
  check('guided.publish-clean-track', 'manual-2', published.status === 'published',
    'Clean track (summary + finish + verified internal route) publishes');
  let archivedBlocked = false;
  try { publishGuidedTrack({ ...cleanTrack(), status: 'archived' }); } catch { archivedBlocked = true; }
  check('guided.archived-cannot-publish', 'manual-2', archivedBlocked, 'Archived track publish is refused');
  let newsroomRejected = false;
  try {
    normalizeGuidedTrack({ ...cleanTrack(), assetRefs: ['newsroom:private-brief'] });
  } catch { newsroomRejected = true; }
  check('guided.commercial-newsroom-asset-rejected', 'manual-0/2', newsroomRejected,
    'Commercial track referencing owner-private newsroom asset is rejected');

  // Phase 2: resume + channel switch without re-asking or regressing.
  const track = cleanTrack();
  let progress = newGuidedProgress({ sessionId: 's1', attendeeId: 'a1', trackSlug: track.slug, channel: 'avatar', now });
  progress = answerGuidedQuestion(track, progress, 'missed', '20', now);
  progress = confirmGuidedAssumption(progress, 'missed', now);
  progress = switchProgressChannel(progress, 'text', now);
  const stalePatch = mergeGuidedProgress(progress,
    { channel: 'voice', currentStepIndex: 0, answers: {}, confirmedAssumptions: [], status: 'in_progress' }, track, now);
  check('guided.resume-channel-switch', 'manual-2',
    stalePatch.channel === 'voice' && stalePatch.answers.missed === '20' &&
      stalePatch.confirmedAssumptions.includes('missed') && stalePatch.currentStepIndex >= 1 &&
      nextGuidedPrompt(track, stalePatch) === null,
    'Avatar -> text -> voice keeps step, answer, and confirmation; nothing re-asked');
  const summary = buildAttendeeSummary(track, stalePatch);
  check('guided.summary-text-fallback', 'manual-2',
    summary.textFallback.includes('20') && summary.cta.label === 'Apply',
    'Attendee summary renders as plain text for the fallback path');
  check('guided.followup-submit-only', 'manual-2',
    followupRequestOnSubmit({ track, progress: stalePatch, submitted: false }) === null &&
      followupRequestOnSubmit({ track, progress: stalePatch, submitted: true }) !== null,
    'Viewing the CTA persists nothing; submitting creates the follow-up request');

  // Phase 2: honest attendance.
  check('webinar.honest-attendance', 'manual-2',
    attendanceDisplay(9).count === null && attendanceDisplay(10).count === 10,
    'Numeric attendance hidden below 10, shown at 10, never inflated');

  // Phase 3: calculator pins + open buy-in.
  const roi = calculateBuyerRoi(BUYER_WORKED_EXAMPLE);
  check('tracks.buyer-calculator', 'manual-3',
    roi.monthlyCostUsd === 94 && roi.estimatedNetGainUsd === 206 &&
      roi.halfRecoveryNetGainUsd === 56 && roi.breakEvenCustomers === 1,
    `Worked example: $94 cost, $206 net, $56 half-recovery, break-even 1 (got $${roi.monthlyCostUsd}/$${roi.estimatedNetGainUsd}/$${roi.halfRecoveryNetGainUsd}/${roi.breakEvenCustomers})`);
  const partner = calculatePartnerShare(PARTNER_WORKED_EXAMPLE);
  check('tracks.partner-share-buyin-open', 'manual-3',
    partner.partnerShareUsd === 34.5 && partner.buyInUsd === null && PAID_PARTNER_BUY_IN_USD === null,
    'Partner example $34.50; buy-in stays null/open, not quoted');

  // Phase 4: trigger dedupe / opt-out / inactive / recovery replay.
  const deployment = normalizeManagedDeployment({
    id: 'dep-acceptance', name: 'Acceptance deployment', objective: 'Qualified meetings',
    owner: 'Matthew', target: 'Home-service owners', approvedChannels: ['email', 'webinar'],
    handoffCriteria: 'Qualified conversation booked', dailyCostLimitMicros: 1_000_000,
    monthlyCostLimitMicros: 10_000_000, status: 'active',
  });
  const event: TriggerEvent = {
    eventId: 'evt-1', deploymentId: deployment.id, channel: 'email', kind: 'reply',
    contactId: 'contact-1', occurredAt: now.toISOString(),
  };
  const ledger = new Set<string>();
  const decide = (over: Partial<Parameters<typeof decideTrigger>[0]> = {}) => {
    const decision = decideTrigger({
      deployment, event, alreadyProcessedEventIds: ledger,
      optedOutContactChannels: new Set<string>(), now, ...over,
    });
    if (triggerDecisionConsumesEvent(decision)) ledger.add(event.eventId);
    return decision;
  };
  const deferred = decide({ systemRecovering: true });
  const afterRecovery = decide();
  const replay = decide();
  check('workforce.trigger-recovery-then-dedupe', 'manual-4',
    deferred.action === 'defer_recovery' && afterRecovery.action === 'process' &&
      replay.action === 'skip_duplicate',
    'Recovery defer does not consume the dedupe key; replay after processing is a duplicate');
  const optOut = decideTrigger({
    deployment, event: { ...event, eventId: 'evt-2' }, alreadyProcessedEventIds: new Set(),
    optedOutContactChannels: new Set(['contact-1:all']), now,
  });
  const inactive = decideTrigger({
    deployment: { ...deployment, status: 'paused' }, event: { ...event, eventId: 'evt-3' },
    alreadyProcessedEventIds: new Set(), optedOutContactChannels: new Set(), now,
  });
  check('workforce.trigger-optout-and-inactive', 'manual-4',
    optOut.action === 'stop_opt_out' && inactive.action === 'skip_inactive_deployment',
    'All-channel opt-out stops the trigger; paused deployment processes nothing');

  // Phase 5: packaging instrumentation only.
  const [packaging] = summarizePackagingMeasurements([validatePackagingMeasurementFact({
    trackSlug: 'buildmybot-buyer', deploymentId: 'dep-acceptance', sessionsStarted: 10,
    sessionsCompleted: 8, qualifiedBookings: 2, avatarCostMicros: 4000, modelCostMicros: 1000,
    setupMinutes: 60, supportMinutes: 16,
  })]);
  let inconsistentRejected = false;
  try {
    validatePackagingMeasurementFact({ trackSlug: 'x', sessionsStarted: 1, sessionsCompleted: 2 });
  } catch { inconsistentRejected = true; }
  check('packaging.instrumentation', 'manual-5',
    packaging?.completionRate === 0.8 && packaging.costPerQualifiedBookingMicros === 2500 &&
      inconsistentRejected && PROPOSED_WEBINAR_PACKAGING.status === 'proposed_unpublished',
    'Completion/cost-per-booking measured; inconsistent facts rejected; packaging stays proposed_unpublished');

  // Phase 5/6: outbound webhooks fail closed without full config.
  const webhook = outboundWebhookConfig({});
  check('integrations.webhook-fail-closed', 'overhaul-5/6',
    webhook.enabled === false,
    'Outbound webhook sender disabled without enable flag + https URL + secret');

  // Phase 1: pilot intake validation (records only; sends nothing).
  const intake = validatePilotApplication({
    sell: 'HVAC service', reach: 'Homeowners in Houston',
    qualified: 'Booked estimate with decision maker', email: 'Owner@Example.com',
  });
  const badIntake = validatePilotApplication({ sell: '', reach: '', qualified: '', email: 'nope' });
  check('pilot.intake-validation', 'manual-1',
    intake.ok && intake.application.email === 'owner@example.com' && !badIntake.ok,
    'Pilot application validates and normalizes; incomplete application rejected with field errors');

  return {
    dryRun: true,
    sendsNothing: true,
    passed: checks.filter((c) => c.pass).length,
    failed: checks.filter((c) => !c.pass).length,
    checks,
  };
}
