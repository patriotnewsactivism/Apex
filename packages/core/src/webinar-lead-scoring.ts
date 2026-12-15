// Live lead-interest scoring for interactive webinars — deterministic rules.
//
// Scores how engaged an attendee is from the conversation itself, after every
// attendee turn, so the Director/rehearsal view can show a live High / Medium
// / Low badge and the end of the session can produce a lead summary. Rules
// (not an LLM) so the score is explainable, repeatable, and free to compute.
//
// Rubric (points, 0-100 clamp):
//   +6  each presenter question the attendee answered
//   -4  each presenter question the attendee ignored (marked by the caller)
//   +8  each question the attendee asked (cap 3)
//   +8  business details given (type of business, team/trucks/locations)
//   +6  numbers given (calls missed, size, revenue)
//   +6  pain described (missed calls, voicemail, lost jobs)
//   +4  depth: an answer of 12+ words (once per 3 such answers, cap 2)
//   +12 pricing / plan question
//   +15 explicit next-step signal ("how do I start", "sign me up", "which plan")
//   +4  each objection raised (they are engaging), +6 when the attendee keeps
//       going positively after it (treated as resolved)
// Rating: High >= 55, Medium >= 25, else Low.

export type LeadRating = 'high' | 'medium' | 'low';

export interface LeadTurn {
  role: 'presenter' | 'viewer';
  text: string;
  /** Viewer turn that was a non-answer (presenter asked, attendee stayed silent). */
  ignored?: boolean;
}

export interface LeadFacts {
  businessType: string | null;
  teamSize: string | null;
  missedCalls: string | null;
  objections: string[];
  buyingSignals: string[];
  questionsAsked: number;
  questionsAnswered: number;
  questionsIgnored: number;
}

export interface LeadScore {
  score: number;
  rating: LeadRating;
  reason: string;
  facts: LeadFacts;
}

const BUSINESS_TYPES = ['plumber', 'plumbing', 'hvac', 'electrician', 'roofer', 'roofing', 'contractor', 'landscap', 'dentist', 'dental', 'clinic', 'law firm', 'lawyer', 'attorney', 'realtor', 'real estate', 'restaurant', 'salon', 'spa', 'auto shop', 'mechanic', 'dealership', 'agency', 'insurance', 'cleaning', 'pest control', 'gym', 'chiropract'];
const OBJECTIONS: Array<[string, RegExp]> = [
  ['price', /too (expensive|much)|can'?t afford|money'?s tight|budget|cheaper|costs? too/i],
  ['ChatGPT / DIY alternative', /chat ?gpt|just use (an? )?(ai|gpt)|do it myself|already have a (chat)?bot/i],
  ['trust / is it real', /are you (a )?real|real person|are you (an? )?(ai|bot|robot)|is this a bot/i],
  ['timing', /think about it|not right now|maybe later|call me back later|not ready/i],
];

function isQuestion(text: string): boolean {
  return /\?\s*$/.test(text.trim()) || /^(what|how|why|can|could|does|do|is|are|will|would|which|when|where)\b/i.test(text.trim());
}

function presenterAsked(text: string): boolean {
  return /\?/.test(text);
}

export function scoreLeadInterest(turns: LeadTurn[]): LeadScore {
  let score = 0;
  const reasons: Array<[number, string]> = [];
  const add = (pts: number, why: string) => { score += pts; reasons.push([pts, why]); };
  const facts: LeadFacts = {
    businessType: null, teamSize: null, missedCalls: null, objections: [], buyingSignals: [],
    questionsAsked: 0, questionsAnswered: 0, questionsIgnored: 0,
  };
  let gaveBusiness = false, gaveNumbers = false, gavePain = false, priceQ = false, nextStep = false;
  let deepAnswers = 0, deepAwards = 0;
  const openObjections: string[] = [];

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (turn.role !== 'viewer') continue;
    const prev = turns.slice(0, i).reverse().find((t) => t.role === 'presenter');
    const askedBefore = prev ? presenterAsked(prev.text) : false;
    if (turn.ignored || !turn.text.trim()) {
      if (askedBefore) { facts.questionsIgnored += 1; add(-4, 'ignored a question'); }
      continue;
    }
    const text = turn.text.trim();
    const lower = text.toLowerCase();
    if (askedBefore) { facts.questionsAnswered += 1; add(6, 'answered questions'); }
    if (isQuestion(text) && facts.questionsAsked < 3) { facts.questionsAsked += 1; add(8, 'asked questions'); }

    const biz = BUSINESS_TYPES.find((b) => lower.includes(b));
    if (biz && !facts.businessType) facts.businessType = biz.replace(/ing$/, 'ing');
    const size = text.match(/\b((?:one|two|three|four|five|six|seven|eight|nine|ten|\d+)[- ]?(?:man|person|people|trucks?|vans?|techs?|employees?|locations?|staff|crew))\b/i);
    if (size && !facts.teamSize) facts.teamSize = size[1]!;
    if (!gaveBusiness && (biz || size)) { gaveBusiness = true; add(8, 'gave business details'); }
    const missed = text.match(/\b(?:miss(?:ing)?|lose|lost)\D{0,20}?(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a dozen)\s*(?:calls?|leads?|jobs?)?(?:\s*(?:a|per)\s*(?:day|week|month))?/i)
      ?? text.match(/\b(\d+|ten|a dozen)\s+(?:calls?|leads?)\s+(?:a|per)\s+(?:day|week|month)/i);
    if (missed && !facts.missedCalls) facts.missedCalls = missed[0]!.trim();
    if (!gaveNumbers && /\b\d+\b|\b(two|three|four|five|six|seven|eight|nine|ten|dozen)\b/i.test(text)) { gaveNumbers = true; add(6, 'shared numbers'); }
    if (!gavePain && /miss|voicemail|lost|losing|can'?t (answer|pick up)|under a sink|on a job/i.test(text)) { gavePain = true; add(6, 'described the pain'); }
    if (text.split(/\s+/).length >= 12) {
      deepAnswers += 1;
      if (deepAnswers % 3 === 1 && deepAwards < 2) { deepAwards += 1; add(4, 'gave detailed answers'); }
    }

    let objectedNow = false;
    for (const [name, re] of OBJECTIONS) {
      if (re.test(text)) {
        objectedNow = true;
        if (!facts.objections.includes(name)) { facts.objections.push(name); add(4, 'raised ' + name + ' objection'); }
        openObjections.push(name);
      }
    }
    if (!objectedNow && openObjections.length > 0) {
      add(6, 'stayed engaged after objections');
      openObjections.length = 0;
    }

    if (!priceQ && /price|pricing|cost|how much|\$\d|plan|annual|per month|a month/i.test(text) && (isQuestion(text) || /what plan|which plan/i.test(text))) {
      priceQ = true; facts.buyingSignals.push('asked about pricing/plans'); add(12, 'asked about pricing/plans');
    }
    if (!nextStep && /how do i (start|sign up|get started)|sign me up|let'?s do it|get started|start (today|now)|which plan|what plan would you|put me on/i.test(text)) {
      nextStep = true; facts.buyingSignals.push('asked how to start'); add(15, 'asked how to start');
    }
  }

  score = Math.max(0, Math.min(100, score));
  const rating: LeadRating = score >= 55 ? 'high' : score >= 25 ? 'medium' : 'low';
  // Reason: the most valuable positive factors, deduped, most recent wins ties.
  const seen = new Set<string>();
  const top = reasons.filter(([p]) => p > 0).sort((a, b) => b[0] - a[0])
    .filter(([, w]) => (seen.has(w) ? false : (seen.add(w), true))).slice(0, 3).map(([, w]) => w);
  const neg = facts.questionsIgnored > 0 ? ['ignored ' + facts.questionsIgnored + ' question' + (facts.questionsIgnored > 1 ? 's' : '')] : [];
  const label = rating[0]!.toUpperCase() + rating.slice(1);
  const why = [...top, ...neg];
  return { score, rating, reason: label + ': ' + (why.length ? why.join(', ') : 'no engagement yet'), facts };
}

export interface LeadScorePoint { turn: number; score: number; rating: LeadRating; reason: string }

export interface LeadSummary {
  rating: LeadRating;
  score: number;
  reason: string;
  history: LeadScorePoint[];
  facts: LeadFacts;
  recommendedPlan: string;
  nextStep: string;
  generatedAt: string;
}

/** Plan recommendation from captured facts (BuildMyBot plans; phone = Executive+). */
export function recommendPlan(facts: LeadFacts, turns: LeadTurn[]): string {
  const all = turns.filter((t) => t.role === 'viewer').map((t) => t.text.toLowerCase()).join(' ');
  const phonePain = /call|phone|voicemail|ring/.test(all);
  const multiBrand = /brands|locations|websites|several sites/.test(all);
  if (phonePain) {
    return facts.objections.includes('price')
      ? 'Free plan today ($0, no card, website chat); add to the voice agent list for Executive ($199/mo, 250 phone minutes) when voice goes on sale'
      : 'Professional ($99/mo) for website chat now; add to the voice agent list for Executive ($199/mo, 250 phone minutes) when voice goes on sale';
  }
  if (multiBrand) return 'Professional ($99/mo): 5 bots, 5,000 conversations';
  return facts.objections.includes('price') ? 'Free plan ($0, no card) to start, then Starter ($29/mo)' : 'Starter ($29/mo): website chat with lead alerts';
}

export function buildLeadSummary(turns: LeadTurn[], history: LeadScorePoint[] = [], now = new Date()): LeadSummary {
  const final = scoreLeadInterest(turns);
  const plan = recommendPlan(final.facts, turns);
  const nextStep = final.rating === 'high'
    ? 'Hot lead: call or text today with the recommended plan and a signup link (buildmybot.app); offer a 10-minute setup walkthrough.'
    : final.rating === 'medium'
      ? 'Warm lead: send the replay and pricing within 24 hours, then follow up in 2-3 days on their open objection.'
      : 'Cold lead: add to the nurture sequence; no direct outreach yet.';
  return {
    rating: final.rating,
    score: final.score,
    reason: final.reason,
    history,
    facts: final.facts,
    recommendedPlan: plan,
    nextStep,
    generatedAt: now.toISOString(),
  };
}
