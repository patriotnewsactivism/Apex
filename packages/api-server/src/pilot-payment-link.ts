// Stripe payment link for the pilot (decided Dec 23: send a payment link after
// a short fit call). The operator pastes the link from their Stripe dashboard
// into APEX_PILOT_PAYMENT_LINK on the server. The desk shows each applicant a
// copy of it with their email prefilled and the application id as Stripe's
// client_reference_id, so a payment can be matched to its application.
// Nothing here sends the link: the operator copies it and sends it themselves.

export const PILOT_PAYMENT_LINK_ENV = 'APEX_PILOT_PAYMENT_LINK';

/** The configured base link, or null when unset or not an https URL. */
export function pilotPaymentLinkBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = String(env[PILOT_PAYMENT_LINK_ENV] ?? '').trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  return url.toString();
}

/** Stripe accepts client_reference_id up to 200 letters, digits, - and _. */
function stripeReferenceId(id: string): string | null {
  const clean = id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 200);
  return clean || null;
}

/** The base link with this applicant's email and application id added. */
export function pilotPaymentLinkFor(base: string, application: { id: string; email: string }): string {
  const url = new URL(base);
  const email = application.email.trim();
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) url.searchParams.set('prefilled_email', email);
  const reference = stripeReferenceId(application.id);
  if (reference) url.searchParams.set('client_reference_id', reference);
  return url.toString();
}
