/**
 * Lead pipeline truth layer (APEX overhaul Phase 1).
 *
 * Three deterministic, zero-token fixes for gaps the operator named:
 *
 *  1. Decision-maker inference: `jane@company.com` almost certainly means
 *     the decision maker is Jane. Leaving that lead "decision maker
 *     pending" wastes a dialable contact. Inference is labeled as
 *     inferred everywhere it lands and never overwrites a verified name.
 *     Generic/role mailboxes (info@, sales@, office@…) infer nobody.
 *
 *  2. Research-status standard: `complete` used to be whatever the
 *     researching agent claimed. Now it is computed: verified decision
 *     maker (name + title or source) + email + phone. An inferred name
 *     alone is `partial`, honestly.
 *
 *  3. Unique outreach angle: a missing or generic angle is replaced
 *     with one built from this business's own facts (company, industry,
 *     city, fit reason), so no two leads share a pitch opener.
 *
 * Plus pipelineState derivation so enrichment results actually advance
 * the lead lifecycle instead of leaving every lead at DISCOVERED.
 *
 * Pure and dependency-free, like decision-maker.ts: unit-testable with
 * no network, database, or LLM, and free to run on every save.
 */

export interface InferredDecisionMaker {
  /** "Jane" or "Jane Doe" — first name, plus surname when the local-part carries it. */
  name: string;
  firstName: string;
  lastName: string | null;
  /** Always true: this name came from the email address, not a source. */
  inferred: true;
  source: 'email-local-part';
}

/** Mailboxes that belong to a function, not a person. */
const GENERIC_LOCAL_PARTS = new Set([
  'info', 'sales', 'contact', 'office', 'admin', 'support', 'hello', 'team',
  'bookings', 'booking', 'appointments', 'scheduling', 'schedule', 'service',
  'services', 'help', 'customerservice', 'customer-service', 'care', 'billing',
  'accounts', 'accounting', 'hr', 'jobs', 'careers', 'marketing', 'media',
  'press', 'news', 'webmaster', 'postmaster', 'noreply', 'no-reply', 'donotreply',
  'orders', 'order', 'quotes', 'quote', 'estimates', 'estimate', 'dispatch',
  'reception', 'frontdesk', 'front-desk', 'main', 'general', 'inquiries',
  'inquiry', 'enquiries', 'mail', 'email', 'owner', 'manager', 'president',
  'ceo', 'founder', 'principal', 'partner', 'director', 'staff', 'crew',
  'shop', 'store', 'clinic', 'dental', 'law', 'legal', 'sales-team',
]);

/** Words that are business nouns, never a first name in a local-part. */
const NON_NAME_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'your', 'our', 'best', 'top', 'pro', 'plus',
  'group', 'company', 'solutions', 'systems', 'services', 'service', 'roofing',
  'plumbing', 'heating', 'cooling', 'electric', 'construction', 'dental',
  'medical', 'legal', 'realty', 'insurance', 'auto', 'home', 'city', 'state',
]);

function titleCase(token: string): string {
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/** Two-consonant onsets real first names start with (Blake, Craig, Steve…). */
const NAME_ONSETS = new Set([
  'bl', 'br', 'ch', 'cl', 'cr', 'dr', 'fl', 'fr', 'gl', 'gr', 'kl', 'kr',
  'ph', 'pl', 'pr', 'sc', 'sh', 'sm', 'sn', 'sp', 'st', 'sw', 'th', 'tr',
  'tw', 'wh',
]);

function isNameToken(token: string): boolean {
  if (!/^[a-z][a-z'’-]{1,19}$/.test(token)) return false;
  if (GENERIC_LOCAL_PARTS.has(token) || NON_NAME_TOKENS.has(token)) return false;
  // No vowel = initials/abbreviation (js, mgr), not a name we can say.
  if (!/[aeiouy]/.test(token)) return false;
  // Initial+surname (jdoe, bsmith) starts with a consonant pair no first
  // name starts with. Guessing the first name from an initial is exactly
  // the wrong-name-out-loud failure this module must not create.
  if (!/[aeiouy]/.test(token[1]) && !NAME_ONSETS.has(token.slice(0, 2))) return false;
  return true;
}

/**
 * Infer a decision-maker name from a personal email local-part.
 *
 * Accepts:  jane@…, jane.doe@…, jane_doe@…, jane-doe@…
 * Rejects:  info@…, sales@…, jdoe@… (initial+surname is a guess at the
 *           first name), jane123@… handled by stripping trailing digits,
 *           anything with a generic/role/business token.
 *
 * The result is a lead to verify, labeled inferred — never presented as
 * a sourced fact.
 */
export function inferDecisionMakerFromEmail(
  email: string | null | undefined,
): InferredDecisionMaker | null {
  if (!email) return null;
  const match = email.trim().toLowerCase().match(/^([^@\s]+)@([^@\s]+\.[^@\s]+)$/);
  if (!match) return null;
  const local = match[1].replace(/\+.*$/, '').replace(/\d+$/, '');
  if (GENERIC_LOCAL_PARTS.has(local)) return null;

  const parts = local.split(/[._-]+/).filter(Boolean);
  if (parts.length === 1) {
    const [first] = parts;
    if (!isNameToken(first) || first.length < 3) return null;
    return {
      name: titleCase(first),
      firstName: titleCase(first),
      lastName: null,
      inferred: true,
      source: 'email-local-part',
    };
  }
  if (parts.length === 2) {
    const [first, last] = parts;
    // j.doe / jane.d: an initial is not a name we can greet someone with.
    if (first.length < 3 || last.length < 2) return null;
    if (!isNameToken(first) || !isNameToken(last)) return null;
    return {
      name: `${titleCase(first)} ${titleCase(last)}`,
      firstName: titleCase(first),
      lastName: titleCase(last),
      inferred: true,
      source: 'email-local-part',
    };
  }
  return null;
}

export type LeadResearchStatus = 'pending' | 'partial' | 'complete' | 'unavailable';

export interface LeadResearchInput {
  decisionMakerName?: string | null;
  /** True when decisionMakerName came from email inference, not a source. */
  decisionMakerInferred?: boolean;
  decisionMakerTitle?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  contactSourceUrl?: string | null;
}

export interface LeadResearchAssessment {
  status: LeadResearchStatus;
  /** What is still missing for `complete`, in plain words. */
  missing: string[];
  /** Named decision maker + a number to reach them on. */
  callReady: boolean;
}

/**
 * The fully-researched standard, computed instead of claimed.
 *
 * complete = verified decision maker (name, not inferred, with a title
 * or a source URL) + email + phone. Anything reachable but short of
 * that is partial. Nothing reachable is pending (unavailable is an
 * operator/agent verdict after a genuine search, never computed here).
 */
export function assessLeadResearch(lead: LeadResearchInput): LeadResearchAssessment {
  const name = lead.decisionMakerName?.trim() || null;
  const email = lead.contactEmail?.trim() || null;
  const phone = lead.contactPhone?.trim() || null;
  const verifiedName = Boolean(
    name && !lead.decisionMakerInferred && (lead.decisionMakerTitle?.trim() || lead.contactSourceUrl?.trim()),
  );

  const missing: string[] = [];
  if (!name) missing.push('decision maker name');
  else if (lead.decisionMakerInferred) missing.push('verified decision maker (name is inferred from email)');
  else if (!verifiedName) missing.push('decision maker title or source');
  if (!email) missing.push('email');
  if (!phone) missing.push('phone');

  const status: LeadResearchStatus =
    missing.length === 0 ? 'complete' : name || email || phone ? 'partial' : 'pending';
  return { status, missing, callReady: Boolean(name && phone) };
}

export interface OutreachAngleInput {
  companyName: string;
  industry?: string | null;
  city?: string | null;
  fitReason?: string | null;
  decisionMakerName?: string | null;
  outreachAngle?: string | null;
}

const GENERIC_ANGLES = new Set([
  'answering-service fit', 'answering service fit', 'ai receptionist',
  'missed calls', 'follow-up', 'follow up', 'general outreach', 'cold outreach',
  'buildmybot fit', 'good fit', 'n/a', 'none', 'tbd',
]);

export function isGenericOutreachAngle(angle: string | null | undefined): boolean {
  if (!angle?.trim()) return true;
  const normalized = angle.trim().toLowerCase();
  if (GENERIC_ANGLES.has(normalized)) return true;
  // Too short to say anything unique about this business.
  return normalized.split(/\s+/).length < 5;
}

/**
 * Build an outreach angle unique to this business from its own facts.
 * Deterministic template, zero tokens. A real, specific angle supplied
 * by research is kept untouched.
 */
export function buildOutreachAngle(lead: OutreachAngleInput): string {
  if (!isGenericOutreachAngle(lead.outreachAngle)) return lead.outreachAngle!.trim();
  const company = lead.companyName.trim();
  const industry = lead.industry?.trim();
  const city = lead.city?.trim();
  const fit = lead.fitReason?.trim().replace(/\.$/, '');
  const who = lead.decisionMakerName?.trim().split(/\s+/)[0];
  const place = city ? ` in ${city}` : '';
  const trade = industry ? `${industry} work` : 'the work';
  const opener = who ? `Ask for ${who} at ${company}` : `Open with ${company}`;
  const pain = fit
    ? `lead with what research found: ${fit.charAt(0).toLowerCase()}${fit.slice(1)}`
    : `lead with missed-call and slow-follow-up losses on ${trade}${place}`;
  return `${opener}${place} — ${pain}; tie it to ${company}'s own ${trade} before any product pitch.`;
}

export type LeadPipelineState =
  | 'DISCOVERED' | 'BASIC_ENRICHMENT' | 'CONTACT_FOUND'
  | 'QUALIFIED' | 'DEEP_RESEARCH' | 'CAMPAIGN_READY';

const PIPELINE_ORDER: LeadPipelineState[] = [
  'DISCOVERED', 'BASIC_ENRICHMENT', 'CONTACT_FOUND',
  'QUALIFIED', 'DEEP_RESEARCH', 'CAMPAIGN_READY',
];

/**
 * Derive the furthest pipeline state the lead's own data justifies.
 * Never moves a lead backwards: pass the current state and the result
 * is max(current, derived).
 */
export function deriveLeadPipelineState(
  lead: LeadResearchInput & { website?: string | null; outreachAngle?: string | null },
  current?: string | null,
): LeadPipelineState {
  const assessment = assessLeadResearch(lead);
  let derived: LeadPipelineState = 'DISCOVERED';
  if (lead.website?.trim()) derived = 'BASIC_ENRICHMENT';
  if (lead.contactEmail?.trim() || lead.contactPhone?.trim()) derived = 'CONTACT_FOUND';
  if (assessment.callReady) derived = 'QUALIFIED';
  if (assessment.status === 'complete') derived = 'DEEP_RESEARCH';
  if (assessment.status === 'complete' && !isGenericOutreachAngle(lead.outreachAngle)) {
    derived = 'CAMPAIGN_READY';
  }
  const currentIndex = PIPELINE_ORDER.indexOf((current ?? '') as LeadPipelineState);
  const derivedIndex = PIPELINE_ORDER.indexOf(derived);
  return PIPELINE_ORDER[Math.max(currentIndex, derivedIndex)];
}

export interface EnrichedLeadFields {
  decisionMakerName: string | null;
  decisionMakerInferred: boolean;
  contactResearchStatus: LeadResearchStatus;
  outreachAngle: string;
  pipelineState: LeadPipelineState;
  missing: string[];
  callReady: boolean;
}

/**
 * Apply the whole Phase 1 standard to a lead about to be saved or
 * updated: infer the decision maker if unnamed, compute the research
 * status, guarantee a unique angle, derive the pipeline state.
 * A verified name is never overwritten by inference.
 */
export function enrichLeadFields(
  lead: OutreachAngleInput & LeadResearchInput & { website?: string | null },
  currentPipelineState?: string | null,
): EnrichedLeadFields {
  let decisionMakerName = lead.decisionMakerName?.trim() || null;
  let decisionMakerInferred = Boolean(lead.decisionMakerInferred && decisionMakerName);
  if (!decisionMakerName) {
    const inferred = inferDecisionMakerFromEmail(lead.contactEmail);
    if (inferred) {
      decisionMakerName = inferred.name;
      decisionMakerInferred = true;
    }
  }
  const merged = { ...lead, decisionMakerName, decisionMakerInferred };
  const assessment = assessLeadResearch(merged);
  const outreachAngle = buildOutreachAngle(merged);
  return {
    decisionMakerName,
    decisionMakerInferred,
    contactResearchStatus: assessment.status,
    outreachAngle,
    pipelineState: deriveLeadPipelineState({ ...merged, outreachAngle }, currentPipelineState),
    missing: assessment.missing,
    callReady: assessment.callReady,
  };
}
