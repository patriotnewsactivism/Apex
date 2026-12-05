// Pilot application intake (Manual Phase 1) — pure validation logic.
//
// The redesign's pilot form collects what the customer sells, whom they
// want to reach, what makes a meeting qualified, and a work email. This
// module validates that payload server-side so the handoff to guided
// onboarding / the sales team is a recorded application, not only a
// mailto draft. It sends nothing: no email, no invite, no outreach.
// Pilot terms ($1,750 credited line) stay CONFIRM-TERMS gated in the UI;
// nothing here quotes or finalizes them.

export interface PilotApplicationInput {
  sell?: unknown;
  reach?: unknown;
  qualified?: unknown;
  email?: unknown;
  /** Honeypot: real applicants never fill this; bots do. */
  companyWebsite?: unknown;
}

export interface PilotApplication {
  sell: string;
  reach: string;
  qualified: string;
  email: string;
  status: 'new';
  /** Stable dedupe key: same email + same answers within the window. */
  dedupeKey: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function field(value: unknown, max: number): string {
  return String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
}

/** FNV-1a hash — deterministic dedupe key, not a security primitive. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export type PilotIntakeResult =
  | { ok: true; application: PilotApplication }
  | { ok: false; errors: Record<string, string>; spam?: boolean };

export function validatePilotApplication(input: PilotApplicationInput): PilotIntakeResult {
  // Honeypot tripped: accept-shaped rejection so bots learn nothing.
  if (field(input.companyWebsite, 200)) {
    return { ok: false, errors: {}, spam: true };
  }
  const sell = field(input.sell, 500);
  const reach = field(input.reach, 500);
  const qualified = field(input.qualified, 500);
  const email = field(input.email, 254).toLowerCase();
  const errors: Record<string, string> = {};
  if (sell.length < 3) errors.sell = 'Tell us what you sell.';
  if (reach.length < 3) errors.reach = 'Tell us whom you want to reach.';
  if (qualified.length < 3) errors.qualified = 'Tell us what makes a meeting qualified for your team.';
  if (!EMAIL_RE.test(email)) errors.email = 'Enter a work email so we can reply.';
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    application: {
      sell,
      reach,
      qualified,
      email,
      status: 'new',
      dedupeKey: `pilot:${fnv1a(`${email}|${sell}|${reach}|${qualified}`)}`,
    },
  };
}

/**
 * In-memory per-key rate limit for the public intake route (per process,
 * like the login guard). Returns true when the attempt is allowed.
 */
export function pilotIntakeRateLimit(
  attempts: Map<string, number[]>,
  key: string,
  now = Date.now(),
  limit = 5,
  windowMs = 60 * 60_000,
): boolean {
  const recent = (attempts.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= limit) {
    attempts.set(key, recent);
    return false;
  }
  recent.push(now);
  attempts.set(key, recent);
  return true;
}
