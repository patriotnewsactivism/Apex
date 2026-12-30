// Central Resend POST. Every Apex email that leaves through Resend goes here
// so a From address on donmatthews.live always CCs the configured owner copy.
// The API key is never logged.

export const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
export const DEFAULT_DONMATTHEWS_CC = 'don@donmatthews.live';
export const DANIEL_FROM = 'Daniel <daniel@donmatthews.live>';

export function emailAddressOf(from: string): string {
  const angled = from.match(/<([^>]+)>/);
  return (angled?.[1] ?? from).trim().toLowerCase();
}

export function fromUsesDonmatthewsDomain(from: string): boolean {
  return emailAddressOf(from).endsWith('@donmatthews.live');
}

/** daniel@ always sends as "Daniel", with no company name in the From line. */
export function normalizeResendFrom(from: string): string {
  const address = emailAddressOf(from);
  if (address === 'daniel@donmatthews.live') return DANIEL_FROM;
  return from.trim();
}

export function donmatthewsCcAddress(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.APEX_DONMATTHEWS_CC_EMAIL;
  if (raw !== undefined && raw.trim() === '') return '';
  return (raw ?? DEFAULT_DONMATTHEWS_CC).trim() || DEFAULT_DONMATTHEWS_CC;
}

export function ccForFrom(from: string, existing: string[] = [], env: NodeJS.ProcessEnv = process.env): string[] {
  const cc = [...existing.map((value) => value.trim()).filter(Boolean)];
  if (!fromUsesDonmatthewsDomain(from)) return cc;
  const required = donmatthewsCcAddress(env);
  if (required && !cc.some((value) => value.toLowerCase() === required.toLowerCase())) cc.push(required);
  return cc;
}

export interface ResendSendInput {
  apiKey: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string | string[];
  headers?: Record<string, string>;
  tags?: Array<{ name: string; value: string }>;
}

export async function postResendEmail(
  input: ResendSendInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; id: string | null; error: string | null }> {
  const from = normalizeResendFrom(input.from);
  const cc = ccForFrom(from, input.cc ?? []);
  const payload: Record<string, unknown> = {
    from,
    to: input.to,
    subject: input.subject,
  };
  if (cc.length > 0) payload.cc = cc;
  if (input.text) payload.text = input.text;
  if (input.html) payload.html = input.html;
  if (input.replyTo) payload.reply_to = input.replyTo;
  if (input.headers) payload.headers = input.headers;
  if (input.tags) payload.tags = input.tags;

  const res = await fetchImpl(RESEND_EMAILS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${input.apiKey}` },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null) as { id?: string; message?: string } | null;
  if (!res.ok) {
    return { ok: false, status: res.status, id: null, error: `Resend ${res.status}` };
  }
  return { ok: true, status: res.status, id: body?.id ?? null, error: null };
}
