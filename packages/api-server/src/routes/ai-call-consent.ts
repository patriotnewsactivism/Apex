import express, { Router, type Request, type Response } from 'express';
import {
  CONSENT_TIMEZONES,
  callFormUrl,
  campaignLabel,
  checkAiCallConsent,
  consentSellerName,
  consentSource,
  currentAiCallDisclosure,
  isOwnerPhone,
  listAiCallConsents,
  listAiCallOptOuts,
  loadOutboundPolicy,
  markDoNotContactByDestination,
  normalizeNanpPhone,
  pilotIntakeRateLimit,
  publicSiteUrl,
  readEmailLink,
  recordAiCallConsent,
  revokeAiCallConsent,
  sellerBrand,
  sellerLegalName,
  signEmailLink,
  stageConsentedCall,
  validateAiCallConsentForm,
} from '@workspace/core';
import { db, emailSends } from '@workspace/db';
import { eq } from 'drizzle-orm';
import { operatorDashboardSessionValid } from '../operator-session.js';

// The public form where a person agrees in writing to AI sales calls, the page
// where anyone can stop calls and email, and the unsubscribe link in our email.
// These pages place no call and send no message. The wording, the form rules
// and the legal reasoning are in packages/core/src/ai-call-consent.ts and
// docs/AI_CALL_CONSENT.md.

const esc = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `:root{color-scheme:light}*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:#f7f6f3;color:#1d1c1a;font:17px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:600px;margin:0 auto;padding:40px 20px 72px}h1{font-size:28px;line-height:1.2;margin:0 0 12px}
label{display:block;font-weight:600;margin:18px 0 6px}input[type=text],input[type=email],input[type=tel],select{width:100%;font:inherit;padding:11px 12px;border:1px solid #8b877f;border-radius:8px;background:#fff;color:inherit}
input:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible{outline:3px solid #1f5fbf;outline-offset:2px}
.box{margin:26px 0 0;padding:18px;border:2px solid #1d1c1a;border-radius:10px;background:#fff}.box p{margin:0 0 14px}
.tick{display:flex;gap:12px;align-items:flex-start;font-weight:600;margin:0}.tick input{width:22px;height:22px;margin-top:3px;flex:none}
.plain{font-weight:400;margin-top:20px}.error{color:#a3210f;font-size:15px;margin:6px 0 0}
button{margin-top:24px;width:100%;font:inherit;font-weight:600;padding:14px;border:0;border-radius:8px;background:#1d1c1a;color:#fff;cursor:pointer}
.trap{position:absolute;left:-9999px}footer{margin-top:40px;font-size:14px;color:#55524c}a{color:#1f4f9f}`;

function page(res: Response, status: number, title: string, body: string): void {
  const legalName = sellerLegalName();
  res.status(status)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    })
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}<footer>${legalName ? `${esc(sellerBrand())} is a service of ${esc(legalName)}. ` : ''}<a href="/privacy.html">Privacy</a> &middot; <a href="/stop">Stop calls and email</a></footer></main></body></html>`);
}

const field = (input: Record<string, unknown>, name: string): string =>
  (typeof input[name] === 'string' ? (input[name] as string) : '').slice(0, 300);

function formPage(res: Response, status: number, values: Record<string, unknown>, errors: Record<string, string>): void {
  const wording = currentAiCallDisclosure();
  const brand = esc(sellerBrand());
  const problem = (name: string): string => (errors[name] ? `<p class="error" id="${name}-error" role="alert">${esc(errors[name]!)}</p>` : '');
  const described = (name: string): string => (errors[name] ? ` aria-invalid="true" aria-describedby="${name}-error"` : '');
  const text = (name: string, label: string, type: string, autocomplete: string): string =>
    `<label for="${name}">${label}</label><input id="${name}" name="${name}" type="${type}" autocomplete="${autocomplete}" required value="${esc(field(values, name))}"${described(name)}>${problem(name)}`;
  const zone = field(values, 'timezone');
  page(res, status, `Have our AI call you · ${sellerBrand()}`, `<h1>Have our AI call you</h1>
<p>${brand} answers calls for businesses. Fill this in and our AI assistant will call, so you can hear it and ask it anything.</p>
<form method="post" action="/call-me">
${text('full_name', 'Your name', 'text', 'name')}
${text('business_name', 'Business name', 'text', 'organization')}
${text('email', 'Email', 'email', 'email')}
${text('phone', 'Phone number to call', 'tel', 'tel')}
<label for="timezone">Your time zone</label><select id="timezone" name="timezone" required${described('timezone')}><option value="">Choose one</option>${CONSENT_TIMEZONES.map((option) => `<option value="${option.id}"${option.id === zone ? ' selected' : ''}>${option.label}</option>`).join('')}</select>${problem('timezone')}
<div class="box"><p>${esc(wording.text)}</p>
<label class="tick"><input type="checkbox" name="agree" value="yes" required${described('agree')}><span>I agree to get these calls, including calls that use an AI voice.</span></label>${problem('agree')}
<label for="signature">Type your name as your signature</label><input id="signature" name="signature" type="text" autocomplete="off" required${described('signature')}>${problem('signature')}</div>
<label class="tick plain"><input type="checkbox" name="email_opt_in" value="yes"><span>Also send me occasional email about ${brand}. This is optional.</span></label>
<div class="trap" aria-hidden="true"><label for="website_url">Leave this empty</label><input id="website_url" name="website_url" type="text" tabindex="-1" autocomplete="off"></div>
<input type="hidden" name="wording" value="${wording.sha256}"><input type="hidden" name="src" value="${consentSource(values.src)}"><input type="hidden" name="c" value="${esc(campaignLabel(values.c) ?? '')}"><input type="hidden" name="t" value="${esc(field(values, 't'))}">
<button type="submit">Yes, call me</button></form>`);
}

const attempts = new Map<string, number[]>();

function allowed(req: Request, kind: string, limit: number): boolean {
  // Keep the table small: this is a long-lived process on public pages.
  if (attempts.size > 10_000) attempts.clear();
  return pilotIntakeRateLimit(attempts, `${kind}:${String(req.ip ?? 'unknown').slice(0, 64)}`, Date.now(), limit);
}

const busy = (res: Response): void => page(res, 429, 'Please try again later', '<h1>Please try again later</h1><p>There have been too many requests from your connection. Try again in an hour.</p>');

/** Nobody can sign until the business has a registered legal name to agree with. */
const closed = (res: Response): void => page(res, 503, 'Not open yet', '<h1>Not open yet</h1><p>Sign-up for a call from our AI is not open yet. Nothing was saved.</p>');

function failed(res: Response, where: string, error: unknown): void {
  console.error(`[ai-call-form] ${where} failed:`, error instanceof Error ? error.message : 'error');
  page(res, 500, 'Something went wrong', '<h1>Something went wrong</h1><p>Nothing was saved. Please try again in a few minutes.</p>');
}

async function emailForLink(token: unknown): Promise<string | null> {
  const sendId = readEmailLink('unsubscribe', token);
  if (!sendId) return null;
  const [row] = await db.select({ toEmail: emailSends.toEmail }).from(emailSends).where(eq(emailSends.id, sendId)).limit(1);
  return row?.toEmail ?? null;
}

export function createAiCallConsentPublicRouter(): Router {
  const router = Router();
  const body = express.urlencoded({ extended: false, limit: '20kb', parameterLimit: 30 });

  router.get('/call-me', (req, res) => {
    if (!sellerLegalName()) return closed(res);
    // A link in an email or an ad may say where the person came from. It never
    // fills in the form or ticks the box for them.
    formPage(res, 200, { src: req.query.src, c: req.query.c, t: req.query.t }, {});
  });

  router.post('/call-me', body, async (req, res) => {
    try {
      if (!sellerLegalName()) return closed(res);
      if (!allowed(req, 'form', 5)) return busy(res);
      const input = (req.body ?? {}) as Record<string, unknown>;
      const result = validateAiCallConsentForm(input);
      const thanks = `<h1>Thank you</h1><p>We have your agreement. Our AI assistant will call you between 8 AM and 8 PM your time.</p><p>Changed your mind? Say &ldquo;stop&rdquo; on the call, or <a href="/stop">enter your number here</a>.</p>`;
      if (!result.ok) {
        // Honeypot: answer like success, record nothing.
        if (result.spam) return page(res, 200, 'Thank you', thanks);
        return formPage(res, 400, input, result.errors);
      }
      const saved = await recordAiCallConsent({
        form: result.form,
        pageUrl: `${publicSiteUrl()}/call-me`,
        ipAddress: req.ip ?? null,
        userAgent: req.header('user-agent') ?? null,
        emailSendId: readEmailLink('form', input.t),
      });
      if (saved.doNotContact) {
        return page(res, 200, 'Thank you', '<h1>Thank you</h1><p>You asked us before not to contact you, and we still have that on file, so we will not call. If you would like that changed, reply to any email we have sent you.</p>');
      }
      // Lining the call up is off until the operator turns it on. Even then the
      // call waits in Pending sends.
      if (process.env.APEX_OPTIN_STAGE_CALLS === 'true') {
        const staged = await stageConsentedCall(saved.consentId).catch((error: unknown) => ({
          ok: false as const, reason: 'error', message: error instanceof Error ? error.message : 'error',
        }));
        if (!staged.ok) console.warn(`[ai-call-form] call not lined up consent=${saved.consentId} reason=${staged.reason}`);
      }
      return page(res, 200, 'Thank you', thanks);
    } catch (error) {
      return failed(res, 'form', error);
    }
  });

  const stopForm = (error = ''): string => `<h1>Stop calls and email</h1>
<p>Enter your phone number, your email address, or both. ${esc(consentSellerName())} will not use them to contact you again.</p>
<form method="post" action="/stop">${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
<label for="phone">Phone number</label><input id="phone" name="phone" type="tel" autocomplete="tel">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email">
<button type="submit">Stop contacting me</button></form>`;

  router.get('/stop', (_req, res) => page(res, 200, 'Stop calls and email', stopForm()));

  router.post('/stop', body, async (req, res) => {
    try {
      if (!allowed(req, 'stop', 20)) return busy(res);
      const input = (req.body ?? {}) as Record<string, unknown>;
      const phoneText = field(input, 'phone').trim();
      const phone = normalizeNanpPhone(phoneText);
      const emailText = field(input, 'email').trim().toLowerCase();
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailText) ? emailText : null;
      if ((phoneText && !phone) || (emailText && !email) || (!phone && !email)) {
        return page(res, 400, 'Stop calls and email', stopForm('Enter a 10-digit phone number, an email address, or both.'));
      }
      // The operator's own line is how Apex reaches them; a stranger typing it
      // in here must not be able to cut that off.
      const targets = [phone && !isOwnerPhone(phone) ? phone : null, email].filter((value): value is string => Boolean(value));
      for (const destination of targets) {
        await markDoNotContactByDestination({ destination, reason: 'web_stop', setBy: 'stop-page', channel: 'all' });
      }
      return page(res, 200, 'You are off our list', '<h1>You are off our list</h1><p>We will not use what you entered to call, text or email you again.</p>');
    } catch (error) {
      return failed(res, 'stop', error);
    }
  });

  // Opening the link only shows a button: mail scanners open links, and a scan
  // must not unsubscribe anyone. Mail apps' own unsubscribe button posts here.
  router.get('/unsubscribe/:token', async (req, res) => {
    try {
      if (!(await emailForLink(req.params.token))) {
        return page(res, 404, 'Link not recognized', '<h1>We could not read that link</h1><p>You can still <a href="/stop">stop our email here</a>.</p>');
      }
      return page(res, 200, 'Unsubscribe', `<h1>Unsubscribe</h1><p>Press the button and ${esc(sellerBrand())} will not email you again.</p><form method="post" action="/unsubscribe/${encodeURIComponent(req.params.token)}"><button type="submit">Unsubscribe</button></form>`);
    } catch (error) {
      return failed(res, 'unsubscribe', error);
    }
  });

  router.post('/unsubscribe/:token', async (req, res) => {
    try {
      const email = await emailForLink(req.params.token);
      if (!email) {
        return page(res, 404, 'Link not recognized', '<h1>We could not read that link</h1><p>You can still <a href="/stop">stop our email here</a>.</p>');
      }
      await markDoNotContactByDestination({ destination: email, reason: 'unsubscribed', setBy: 'unsubscribe-link', channel: 'email' });
      return page(res, 200, 'You are unsubscribed', '<h1>You are unsubscribed</h1><p>We will not email you again. To stop calls as well, <a href="/stop">enter your number here</a>.</p>');
    } catch (error) {
      return failed(res, 'unsubscribe', error);
    }
  });

  return router;
}

export function createAiCallConsentAdminRouter(): Router {
  const router = Router();

  const operator = async (req: Request, res: Response): Promise<boolean> => {
    if (await operatorDashboardSessionValid(req.header('x-apex-operator-session') ?? '')) return true;
    res.status(403).json({ error: 'This needs a signed-in operator dashboard session.' });
    return false;
  };

  router.get('/', async (_req, res) => {
    try {
      res.json({ consents: await listAiCallConsents() });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Could not read the agreements.' });
    }
  });

  router.get('/opt-outs', async (_req, res) => {
    try {
      res.json({ optOuts: await listAiCallOptOuts() });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Could not read opt-outs.' });
    }
  });

  /** What still has to be in place before email or calls can be switched on. Reads only. */
  router.get('/readiness', async (_req, res) => {
    const policy = await loadOutboundPolicy();
    res.json({
      sellerName: consentSellerName(),
      sellerLegalNameSet: sellerLegalName() !== null,
      formUrl: callFormUrl(null),
      wording: currentAiCallDisclosure().text,
      linkSigningSecretSet: signEmailLink('unsubscribe', 'check') !== null,
      postalAddressSet: Boolean(policy?.postalAddress?.trim()),
      dailyEmailCap: policy?.dailyEmailCap ?? null,
      dailyCallCap: policy?.dailyCallCap ?? null,
      outboundMode: policy?.mode ?? 'unknown',
      killSwitchOn: policy?.killSwitch ?? null,
      linesUpCallsAutomatically: process.env.APEX_OPTIN_STAGE_CALLS === 'true',
    });
  });

  router.get('/check', async (req, res) => {
    try {
      res.json(await checkAiCallConsent(String(req.query.phone ?? '')));
    } catch {
      res.status(500).json({ ok: false, message: 'The agreement could not be checked.' });
    }
  });

  /** Put one call to this person into Pending sends. Does not dial. */
  router.post('/:id/stage-call', async (req, res) => {
    try {
      if (!(await operator(req, res))) return;
      const result = await stageConsentedCall(String(req.params.id));
      res.status(result.ok ? 201 : 409).json(result);
    } catch (error) {
      res.status(500).json({ ok: false, message: error instanceof Error ? error.message : 'The call could not be lined up.' });
    }
  });

  router.post('/:id/revoke', async (req, res) => {
    try {
      if (!(await operator(req, res))) return;
      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : 'operator';
      const revoked = await revokeAiCallConsent(String(req.params.id), reason, 'operator');
      res.status(revoked ? 200 : 404).json({ revoked });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Could not revoke the agreement.' });
    }
  });

  return router;
}
