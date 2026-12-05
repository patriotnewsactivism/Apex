// BuildMyBot guided tracks (Manual Phase 3) — catalog/track data, NOT
// live-published. Buyer, sales-agent, and paid-partner tracks are defined
// as GuidedTrack data (guided-webinar.ts) with status 'draft'; publishing
// stays blocked until finish routes are verified and captures exist.
//
// Capture/rehearsal dependency (documented, never faked): before recording,
// the companion BuildMyBot manual must confirm the signed-in dashboard,
// All Bots list, phone-to-inbox flow, website chat delivery, and correct
// plan terms. Every demo media slot below is a labeled placeholder until
// those captures exist. Voice plan terms and commission terms are flagged
// "verify before public use"; the paid-partner buy-in amount is OPEN and
// deliberately not invented here.

import { normalizeGuidedTrack, type GuidedTrack } from './guided-webinar.js';

// ── Voice plans (reviewed prices; verify launch terms before wiring) ─────────

export interface VoicePlan {
  id: 'lite' | 'pro' | 'max';
  label: string;
  monthlyUsd: number;
  includedMinutes: number;
  overagePerMinuteUsd: number;
  termsVerified: boolean;
}

export const VOICE_PLANS: VoicePlan[] = [
  { id: 'lite', label: 'Lite', monthlyUsd: 79, includedMinutes: 150, overagePerMinuteUsd: 0.5, termsVerified: false },
  { id: 'pro', label: 'Pro', monthlyUsd: 174, includedMinutes: 450, overagePerMinuteUsd: 0.5, termsVerified: false },
  { id: 'max', label: 'Max', monthlyUsd: 279, includedMinutes: 1000, overagePerMinuteUsd: 0.5, termsVerified: false },
];

export const VOICE_PLAN_TERMS_NOTE =
  'Reviewed prices only — verify launch voice plan terms before wiring defaults or publishing.';

// ── Buyer ROI calculator ─────────────────────────────────────────────────────
// expected customers = missed callers × recovery rate × close rate
// net gain = expected customers × gross profit − (plan + overage + other costs)
// half-recovery = same math at half the recovery rate
// break-even = ceil(monthly cost / gross profit); zero gross profit cannot
// break even. All outputs are estimates and labeled as such.

export interface BuyerRoiInput {
  /** Monthly unique missed new-customer callers who were never reached. */
  missedCallers: number;
  /** Share likely to be recovered, 0..1. */
  recoveryRate: number;
  /** Close rate, 0..1. */
  closeRate: number;
  /** Gross profit on a first sale, USD. */
  grossProfitPerCustomerUsd: number;
  /** Total AI call minutes per month. */
  aiCallMinutes: number;
  planId: VoicePlan['id'];
  otherMonthlyCostsUsd?: number;
  /** Editable assumptions override the reviewed plan defaults. */
  planOverride?: Partial<Pick<VoicePlan, 'monthlyUsd' | 'includedMinutes' | 'overagePerMinuteUsd'>>;
}

export interface BuyerRoiResult {
  estimate: true;
  estimateLabel: string;
  expectedCustomers: number;
  monthlyCostUsd: number;
  overageMinutes: number;
  overageCostUsd: number;
  estimatedNetGainUsd: number;
  halfRecoveryNetGainUsd: number;
  /** Customers needed to break even; null when it cannot break even. */
  breakEvenCustomers: number | null;
  cannotBreakEven: boolean;
  plan: VoicePlan;
  termsNote: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const clampRate = (n: number) => Math.min(1, Math.max(0, Number(n) || 0));
const nonNeg = (n: number) => Math.max(0, Number(n) || 0);

export function calculateBuyerRoi(input: BuyerRoiInput): BuyerRoiResult {
  const base = VOICE_PLANS.find((p) => p.id === input.planId) ?? VOICE_PLANS[0]!;
  const plan: VoicePlan = { ...base, ...(input.planOverride ?? {}) };
  const missed = nonNeg(input.missedCallers);
  const recovery = clampRate(input.recoveryRate);
  const close = clampRate(input.closeRate);
  const grossProfit = nonNeg(input.grossProfitPerCustomerUsd);
  const minutes = nonNeg(input.aiCallMinutes);
  const overageMinutes = Math.max(0, minutes - plan.includedMinutes);
  const overageCostUsd = round2(overageMinutes * plan.overagePerMinuteUsd);
  const monthlyCostUsd = round2(plan.monthlyUsd + overageCostUsd + nonNeg(input.otherMonthlyCostsUsd ?? 0));
  const expectedCustomers = missed * recovery * close;
  const netAt = (rate: number) => round2(missed * rate * close * grossProfit - monthlyCostUsd);
  const cannotBreakEven = grossProfit <= 0;
  return {
    estimate: true,
    estimateLabel: 'Estimate based on your assumptions — actual results will vary.',
    expectedCustomers,
    monthlyCostUsd,
    overageMinutes,
    overageCostUsd,
    estimatedNetGainUsd: netAt(recovery),
    halfRecoveryNetGainUsd: netAt(recovery / 2),
    breakEvenCustomers: cannotBreakEven ? null : Math.ceil(monthlyCostUsd / grossProfit),
    cannotBreakEven,
    plan,
    termsNote: VOICE_PLAN_TERMS_NOTE,
  };
}

/** The manual's worked example, pinned by unit tests. */
export const BUYER_WORKED_EXAMPLE: BuyerRoiInput = {
  missedCallers: 20,
  recoveryRate: 0.5,
  closeRate: 0.25,
  grossProfitPerCustomerUsd: 120,
  aiCallMinutes: 180,
  planId: 'lite',
};

// ── Sales-agent commission tiers ─────────────────────────────────────────────
// Earned tiers by active paying clients; commission applies to collected
// revenue less defined direct costs. Verify final terms before public use.

export interface CommissionTier {
  minClients: number;
  maxClients: number | null;
  rate: number;
}

export const SALES_AGENT_TIERS: CommissionTier[] = [
  { minClients: 0, maxClients: 49, rate: 0.2 },
  { minClients: 50, maxClients: 149, rate: 0.3 },
  { minClients: 150, maxClients: 250, rate: 0.4 },
  { minClients: 251, maxClients: null, rate: 0.5 },
];

export const COMMISSION_TERMS_NOTE = 'Verify final commission terms before public use.';

export function commissionTierFor(activePayingClients: number): CommissionTier {
  const clients = Math.max(0, Math.floor(Number(activePayingClients) || 0));
  return SALES_AGENT_TIERS.find((t) => clients >= t.minClients && (t.maxClients === null || clients <= t.maxClients))
    ?? SALES_AGENT_TIERS[0]!;
}

export type CommissionEvent = 'collected' | 'renewal' | 'cancellation' | 'refund';

export interface CommissionResult {
  tier: CommissionTier;
  /** Collected revenue less defined direct costs (never below the event math). */
  commissionableUsd: number;
  commissionUsd: number;
  note: string;
}

/**
 * Renewal collects again at the agent's current tier; cancellation stops
 * future commission (no clawback of already-collected periods here);
 * a refund reverses commission on the refunded amount.
 */
export function calculateCommission(input: {
  activePayingClients: number;
  collectedRevenueUsd: number;
  directCostsUsd: number;
  event?: CommissionEvent;
}): CommissionResult {
  const tier = commissionTierFor(input.activePayingClients);
  const commissionableUsd = round2(nonNeg(input.collectedRevenueUsd) - nonNeg(input.directCostsUsd));
  const event = input.event ?? 'collected';
  if (event === 'cancellation') {
    return { tier, commissionableUsd, commissionUsd: 0, note: 'Cancelled account: no further commission; prior collected periods are not reversed by cancellation alone.' };
  }
  if (event === 'refund') {
    return { tier, commissionableUsd, commissionUsd: round2(-commissionableUsd * tier.rate), note: 'Refund reverses commission on the refunded collected amount less direct costs.' };
  }
  return {
    tier,
    commissionableUsd,
    commissionUsd: round2(commissionableUsd * tier.rate),
    note: event === 'renewal' ? 'Renewal commission at the current earned tier.' : 'Commission on collected revenue less defined direct costs.',
  };
}

// ── Paid partner ─────────────────────────────────────────────────────────────
// Proposed 50% share from the first active paying client. Buy-in amount is
// OPEN — null here on purpose; do not invent a number.

export const PAID_PARTNER_PROPOSED_SHARE = 0.5;
export const PAID_PARTNER_BUY_IN_USD: number | null = null;
export const PAID_PARTNER_BUY_IN_NOTE = 'Partner buy-in amount is open until decided — do not quote a figure.';

export function calculatePartnerShare(input: {
  collectedUsd: number;
  directCostsUsd: number;
  shareRate?: number;
}): { shareRate: number; commissionableUsd: number; partnerShareUsd: number; buyInUsd: number | null; note: string } {
  const shareRate = clampRate(input.shareRate ?? PAID_PARTNER_PROPOSED_SHARE);
  const commissionableUsd = round2(nonNeg(input.collectedUsd) - nonNeg(input.directCostsUsd));
  return {
    shareRate,
    commissionableUsd,
    partnerShareUsd: round2(commissionableUsd * shareRate),
    buyInUsd: PAID_PARTNER_BUY_IN_USD,
    note: `Proposed share; confirm approved benefits before publishing. ${PAID_PARTNER_BUY_IN_NOTE}`,
  };
}

/** The manual's worked example: $99 collected, $30 direct costs, 50% = $34.50. */
export const PARTNER_WORKED_EXAMPLE = { collectedUsd: 99, directCostsUsd: 30, shareRate: 0.5 };

// ── Capture / rehearsal dependency ───────────────────────────────────────────

export const BUILD_MY_BOT_CAPTURE_DEPENDENCY = {
  owner: 'Companion BuildMyBot manual',
  mustConfirmBeforeRecording: [
    'Signed-in dashboard',
    'All Bots list',
    'Phone-to-inbox flow',
    'Website chat delivery',
    'Correct plan terms',
  ],
  capturesNeeded: [
    'Live receptionist handling a pause and correction',
    'Lead arriving in the owner dashboard',
    'Owner opening the lead',
    'Refined dashboard stills',
    'Clean partner page still',
  ],
  rules: [
    'Use a labeled demo workspace with fictional or anonymized customer details',
    'Keep the ROI control live',
    'Rehearse each track with the intended voice, avatar or chat path, desktop and mobile, plus a fallback if live phone, video, or audio is unavailable',
    'Confirm the closing action and that the intended team receives the request',
    'Do not fake captures: media stays labeled placeholder until source footage is ready',
  ],
} as const;

// ── The three tracks as data (draft, not live-published) ─────────────────────

const WORKSPACE = 'buildmybot-commercial';
const placeholder = (id: string, label: string, altText: string) => ({
  id,
  kind: 'video' as const,
  src: null,
  placeholder: true,
  placeholderLabel: `Placeholder — ${label} not yet captured`,
  captions: null,
  altText,
});

export const BUYER_TRACK: GuidedTrack = normalizeGuidedTrack({
  slug: 'buildmybot-buyer',
  title: 'BuildMyBot for Buyers: Never Miss the Next Customer',
  workspaceId: WORKSPACE,
  visibility: 'commercial',
  assetRefs: ['buildmybot:demo-workspace'],
  status: 'draft',
  finishAction: { kind: 'setup', label: 'Start guided setup or book an appointment', route: null },
  steps: [
    {
      id: 'opener', kind: 'content', title: 'The missed-call question',
      narration: 'When you’re on a job or it’s after hours, what happens when a new customer calls?',
    },
    {
      id: 'receptionist-demo', kind: 'media', title: 'The receptionist, as sold to customers',
      narration: 'Watch the BuildMyBot receptionist take a call. Notice the pause mid-sentence and the corrected detail — it listens, then adjusts.',
      media: placeholder('receptionist-pause-correction', 'live receptionist pause-and-correction clip', 'Demo clip of the BuildMyBot receptionist handling a pause and correction'),
      jumpBackTarget: true,
    },
    {
      id: 'web-chat-lead', kind: 'media', title: 'Web chat to owner dashboard',
      narration: 'The website chatbot answers, qualifies, and the lead lands in the owner dashboard.',
      media: placeholder('web-chat-to-dashboard', 'website chat delivery and lead-arrival clip', 'Demo clip of a web chat lead arriving in the owner dashboard'),
    },
    {
      id: 'q-missed-callers', kind: 'question', title: 'Missed callers',
      narration: 'One question at a time — correct anything that does not fit your business.',
      question: { id: 'missed-callers', prompt: 'In a month, how many unique new-customer callers miss you and are never reached?', explanation: 'Count each person once, only new customers you never got back to.', input: 'number', confirmAssumption: true },
    },
    {
      id: 'q-recovery', kind: 'question', title: 'Recovery share',
      narration: '',
      question: { id: 'recovery-rate', prompt: 'What share of those callers would likely be recovered if someone answered every time?', explanation: 'A percentage estimate; we will also show half of it.', input: 'percent', confirmAssumption: true },
    },
    {
      id: 'q-close', kind: 'question', title: 'Close rate',
      narration: '',
      question: { id: 'close-rate', prompt: 'Of recovered callers, what share become customers?', input: 'percent', confirmAssumption: true },
    },
    {
      id: 'q-gross-profit', kind: 'question', title: 'Gross profit',
      narration: '',
      question: { id: 'gross-profit', prompt: 'What is the gross profit on a first sale?', explanation: 'Revenue minus the direct cost of delivering that first job.', input: 'currency', confirmAssumption: true },
    },
    {
      id: 'q-minutes', kind: 'question', title: 'AI call minutes',
      narration: '',
      question: { id: 'ai-minutes', prompt: 'How many total AI call minutes would you use in a month?', input: 'number', confirmAssumption: true },
    },
    {
      id: 'q-other-costs', kind: 'question', title: 'Other monthly costs',
      narration: '',
      question: { id: 'other-costs', prompt: 'Any other monthly costs we should include?', input: 'currency', required: false },
    },
    {
      id: 'roi', kind: 'calculation', title: 'Your estimate',
      narration: 'Expected customers, estimated net gain, the same math at half the recovery rate, and break-even. Voice plans: Lite $79 for 150 minutes, Pro $174 for 450, Max $279 for 1,000, with $0.50 per minute above included usage. Verify launch terms.',
      calculation: {
        id: 'buyer-roi', calculator: 'buildmybot-buyer-roi',
        inputQuestionIds: ['missed-callers', 'recovery-rate', 'close-rate', 'gross-profit', 'ai-minutes', 'other-costs'],
        estimateLabel: 'Estimate based on your assumptions — actual results will vary.',
      },
      jumpBackTarget: true,
    },
    {
      id: 'summary', kind: 'summary', title: 'Your summary',
      narration: 'Here is what you told us and the estimate it produced. Correct anything before you continue.',
    },
    {
      id: 'finish', kind: 'finish', title: 'Next step',
      narration: 'Start guided setup, or book an appointment to walk through it with a person.',
    },
  ],
});

export const SALES_AGENT_TRACK: GuidedTrack = normalizeGuidedTrack({
  slug: 'buildmybot-sales-agent',
  title: 'BuildMyBot Sales Agent: Present and Onboard',
  workspaceId: WORKSPACE,
  visibility: 'commercial',
  assetRefs: ['buildmybot:demo-workspace'],
  status: 'draft',
  finishAction: { kind: 'onboarding', label: 'Start agent onboarding and the practice demo', route: null },
  steps: [
    {
      id: 'discovery', kind: 'content', title: 'Buyer discovery questions',
      narration: 'Ask what happens when a new customer calls after hours, how many unique missed new-customer callers they never reach each month, what share could be recovered, their close rate, gross profit on a first sale, expected AI call minutes, and other monthly costs. Explain each input in plain language and let the prospect correct it.',
    },
    {
      id: 'demo', kind: 'media', title: 'Product demo',
      narration: 'Run the same receptionist and web-chat demo buyers see, including the pause-and-correction moment.',
      media: placeholder('agent-product-demo', 'sales-agent product demo clip', 'Demo clip used in the sales-agent walkthrough'),
      jumpBackTarget: true,
    },
    {
      id: 'economics', kind: 'calculation', title: 'Run the calculator with their numbers',
      narration: 'Show one case where the economics support a pilot and one where they do not. Use the prospect’s own numbers; label every projection an estimate.',
      calculation: {
        id: 'agent-roi', calculator: 'buildmybot-buyer-roi',
        inputQuestionIds: [],
        estimateLabel: 'Estimate based on the prospect’s assumptions — actual results will vary.',
      },
      jumpBackTarget: true,
    },
    {
      id: 'tiers', kind: 'content', title: 'Earned commission tiers',
      narration: 'Earned tiers: 20% at 0–49 active paying clients, 30% at 50–149, 40% at 150–250, and 50% at 251+. Commission is calculated on collected revenue less defined direct costs. Verify final terms before public use.',
    },
    {
      id: 'lifecycle', kind: 'content', title: 'Renew, cancel, refund',
      narration: 'A renewal collects again and pays commission at your current earned tier. A cancellation stops future commission. A refund reverses commission on the refunded amount less direct costs.',
    },
    {
      id: 'summary', kind: 'summary', title: 'Your summary',
      narration: 'One consistent product story, and one next action for prospects: guided setup or an appointment.',
    },
    {
      id: 'finish', kind: 'finish', title: 'Onboarding',
      narration: 'Finish agent onboarding, open the practice demo, and take the guided first walkthrough.',
    },
  ],
});

export const PAID_PARTNER_TRACK: GuidedTrack = normalizeGuidedTrack({
  slug: 'buildmybot-paid-partner',
  title: 'BuildMyBot Paid Partner: Present the Offer',
  workspaceId: WORKSPACE,
  visibility: 'commercial',
  assetRefs: ['buildmybot:demo-workspace'],
  status: 'draft',
  finishAction: { kind: 'application', label: 'Apply or book an onboarding conversation', route: null },
  steps: [
    {
      id: 'offer', kind: 'content', title: 'The proposed partner path',
      narration: 'The proposed path is a 50% share from your first active paying client, with managed onboarding, a demo environment, a sales kit, and help with your first customer walkthrough. Confirm which benefits are approved before publishing.',
    },
    {
      id: 'demo', kind: 'media', title: 'What you would sell',
      narration: 'The same working BuildMyBot demo buyers see, so you can judge what you would be selling.',
      media: placeholder('partner-demo', 'partner demo clip', 'Demo clip of BuildMyBot shown to prospective partners'),
      jumpBackTarget: true,
    },
    {
      id: 'worked-example', kind: 'calculation', title: 'Worked example',
      narration: 'On $99 collected with $30 in direct costs, a 50% share yields $34.50. Collection, direct costs, refunds, and the final approved terms can change the result.',
      calculation: {
        id: 'partner-share', calculator: 'buildmybot-partner-share',
        inputQuestionIds: [],
        estimateLabel: 'Worked example only — final terms to be confirmed.',
      },
      jumpBackTarget: true,
    },
    {
      id: 'buy-in-open', kind: 'content', title: 'Buy-in',
      narration: 'The partner buy-in amount is still open and will be confirmed before anyone is asked to commit. (The separate affiliate referral path exists for people who only want to refer; this track is the paid-partner path.)',
    },
    {
      id: 'summary', kind: 'summary', title: 'Your summary',
      narration: 'Proposed 50% share from the first active paying client, managed onboarding and sales kit, buy-in amount still to be decided.',
    },
    {
      id: 'finish', kind: 'finish', title: 'Next step',
      narration: 'Submit an application or book an onboarding conversation.',
    },
  ],
});

export const BUILD_MY_BOT_TRACKS: GuidedTrack[] = [BUYER_TRACK, SALES_AGENT_TRACK, PAID_PARTNER_TRACK];
