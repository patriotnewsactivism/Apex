# Asking before an AI calls

An AI sales call goes out only to a number whose owner signed an agreement to AI calls. This page covers how that works, the rules it follows, what sending can carry, and what has to be decided before it is switched on.

This is engineering documentation, not legal advice. Rules were read on December 27, 2026.

## The path

1. **Email or ad.** Both point at `https://apexwork.org/call-me`. Email links add `src=email` and a signed token that ties the form to the email. Ad links use `?src=ad&c=<campaign>`.
2. **Form.** The person enters their name, business, email, phone and time zone, ticks a box that starts unticked, and types their name as a signature. Email updates are a separate, optional box.
3. **Record.** `ai_call_consents` stores the exact wording shown, its version and hash, the signature, number, time, IP address and browser. Database triggers reject deletes and edits. An agreement can only be taken back.
4. **Call.** `stageConsentedCall` puts one call into Pending sends. It does not dial. The operator still confirms it, as with every send.
5. **Stop.** Saying "stop" on a call, `https://apexwork.org/stop`, a text STOP, or an unsubscribe puts the person on the do-not-contact list. A phone, text or all-channel opt-out also takes back every open agreement for that number. A new signed form does not undo a stop: only the operator can lift it, and the person then has to sign again.

## The block

`SendSafeguard.assertSendAllowed` is the last check before any provider is contacted. For a phone send it looks up the newest agreement for that exact number and refuses the call when the agreement is missing, unsigned, taken back, expired, made with a different seller, in wording we do not recognize, or when it is outside 8 AM to 8 PM where the person is. If the lookup fails, the call is refused. `assertOutboundAllowed` makes the same check earlier.

The check covers every phone send that is not marked otherwise. Two kinds are marked, in code, when the job is created:

- `internal`: a leg to Apex's own line or the operator's phone.
- `operator_led`: a call the operator placed and is on. An AI can be brought into such a call; whether that needs its own agreement is a question for a lawyer.

Practice calls to the saved rehearsal phone and the owner's line are exempt. Nothing in a caller's own payload can claim any of these.

This also stops AI calls that worked before without an agreement on file, such as the newsroom's sales-voice call channel and the AI-first bridge. The agreement names BuildMyBot's sales calls only. Client campaigns need their own wording and their own agreement. Calls by Marcus Cole and Hank Vance from the Newsroom have theirs: a recorded OK for each person, described in `NEWSROOM_CALLS.md`.

Every AI call opens by saying it is an AI, who is calling, and how to stop. `withAiCallOpening` and `withAiCallRules` add this in the calling client, so a campaign prompt cannot leave it out.

## Settings

| Setting | Meaning |
| --- | --- |
| `APEX_SELLER_LEGAL_NAME` | The registered name of the business, exactly as the state shows it. No default: until it is set the form stays closed. Changing it makes older agreements unusable. |
| `APEX_SELLER_BRAND` | The name people know it by. Default BuildMyBot. Changing it makes older agreements unusable. |
| `APEX_PUBLIC_SITE_URL` | Where the form lives. Default `https://apexwork.org`. |
| `APEX_LINK_SIGNING_SECRET` | At least 32 characters. Turns on one-click unsubscribe and email tracing. |
| `APEX_AI_CALL_CONSENT_DAYS` | How long an agreement lasts. Default 90, at most 365. |
| `APEX_OPTIN_STAGE_CALLS` | `true` puts a call into Pending sends as soon as someone signs. Off by default. |

`GET /api/ai-call-consents/readiness` lists what is still missing. `GET /api/ai-call-consents` lists the agreements. `POST /api/ai-call-consents/:id/stage-call` and `/:id/revoke` need the operator dashboard session. There is no dashboard screen for these yet.

To change the wording, add a new version to `DISCLOSURES` in `packages/core/src/ai-call-consent.ts` and leave the old one in place.

## The rules it follows

- **AI voices count as artificial voices.** A sales call with one needs the person's prior express written consent: a signed agreement, electronic is fine, that names the seller, covers calls made with an artificial voice or automatic dialing, includes the number, and says agreeing is not required to buy. FCC 24-17 (February 2024); [47 CFR 64.1200](https://www.law.cornell.edu/cfr/text/47/64.1200)(a)(2), (f)(9).
- **At the start of the call** say who is calling, and offer a spoken or keypress opt-out. Give a callback number during it. Same rule, (b).
- **Stopping** must be easy and honored within 10 business days. Apex does it at once. [FCC 26-67](https://www.govinfo.gov/content/pkg/FR-2026-10-26/html/2026-21821.htm), effective November 25, 2026.
- **Spoken consent** is enough in the Fifth Circuit (Texas, Louisiana, Mississippi) after *Bradford v. Sovereign Pest Control*, No. 24-20379 (February 25, 2026). It binds no other circuit, and state law can ask for more, so Apex keeps to signed agreements.
- **Cold business email** is legal under [CAN-SPAM](https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business) with honest headers and subject, a clear statement that it is an ad, a postal address, and an opt-out honored within 10 business days. Penalties run up to $53,088 per email.

## What sending can carry

- **Resend, which Apex sends through, bans cold email** at any volume. Its [acceptable use policy](https://resend.com/legal/acceptable-use) requires every recipient to have opted in and allows account closure above 4% bounces or 0.08% complaints. Apex's own compliance check also refuses email to anyone without email consent. So Apex does not send the first email below to a cold list today.
- **Other bulk services are no way around that.** [Brevo](https://www.brevo.com/legal/antispampolicy/) bars bought and scraped lists. [Twilio SendGrid](https://www.twilio.com/en-us/legal/service-country-specific-terms/email) requires consent before any marketing email. [Amazon SES](https://docs.aws.amazon.com/ses/latest/dg/tips-and-best-practices.html) says to send only to people who want the mail. [Apollo](https://www.apollo.io/acceptable-use-policy) requires consent too.
- **Hunter is the closest free fit for small, hand-picked cold email.** Its free plan sends from one connected Gmail or Outlook inbox, up to 500 people per sequence, starting at [15 emails a day](https://help.hunter.io/en/articles/6732234-how-many-emails-can-i-send-per-day). It adds an unsubscribe line, and its [API](https://hunter.io/api/campaigns) can add people to a sequence without a paid plan. Its [content policy](https://hunter.io/transparency/content-policy) forbids using contacts found in Hunter as a mass list. Apex is not connected to it.
- **The inbox has its own rules, and no free one clearly allows this.** [Free Gmail](https://support.google.com/mail/answer/16734397) forbids unsolicited commercial mail and can disable the account. [Zoho Mail](https://www.zoho.com/mail/help/usage-policy.html) forbids marketing mail. [Google Workspace](https://workspace.google.com/terms/use_policy/), though paid, lists unsolicited promotions as spam. [Microsoft](https://www.microsoft.com/en/servicesagreement) defines spam as unwanted or unsolicited *bulk* mail, so a paid Microsoft 365 inbox sending a few individually written emails a day is the closest fit, not a guarantee. Never connect a personal inbox or one on a main domain. Use a separate domain, so a block there does not reach the main one.
- **Gmail** treats 5,000 or more messages a day to personal Gmail addresses as bulk and requires SPF, DKIM, DMARC, one-click unsubscribe, and spam complaints under 0.1%, never 0.3%. [Sender guidelines](https://support.google.com/a/answer/14229414).
- **Pace.** Campaign batches stop at the saved daily email cap, 25 by default. They also stop when the last seven days show 5 or more bounces at 3% or higher, or 2 or more complaints at 0.08% or higher. Raise the cap slowly, and only while bounces and complaints stay low.
- **Volume.** Calls are limited by how many people sign. As an illustration only, if 1 in 100 people who get an email signed, 10,000 calls a day would take a million emails a day. The sourced list holds about 4,600 email addresses, which at that rate is about 46 calls in total.

## The sign-up spot

`docs/ai-call-signup-spot.html` holds draft boxes for the owner's own sites. Open it in a browser to see them. Each links to the form and collects nothing itself, because only the form shows and records the agreement. No site uses them yet.

Links carry `src=web&c=<site>`, so each agreement shows where the person came from: `buildmybot`, `apexwork`, `news-site`, `youtube`, `social`. For a video description or a post:

> Run a business? Our AI answers the phone. Have it call you and hear it yourself: https://apexwork.org/call-me?src=web&c=youtube (AI voice, sales call, only if you sign up.)

Publish a spot only once the form is live and the voice agent is ready to be judged by strangers.

## The first emails

Playbook `ai-call-optin` in `packages/core/src/sales-playbooks.ts` holds both. Sent through Apex, they get the postal address, an unsubscribe link and the mail-app unsubscribe headers added. Sent through any other service, the sender has to add a postal address and a working unsubscribe, and use the plain link `https://apexwork.org/call-me?src=email`.

## To decide or supply before switching on

1. **Sending route for cold email:** the owner's own sites come first. Cold email needs a separate domain and a paid inbox before Hunter can send from it.
2. **Postal address** for the email footer. It is public in every email.
3. **Seller name:** set `APEX_SELLER_LEGAL_NAME` to the exact name the business is registered under, and publish a privacy policy and terms that name the same business. Until then the form stays closed. A DBA alone is not enough: an AI call has to open with the registered or legal name, and a DBA can only be added to it ([47 CFR 64.1200](https://www.law.cornell.edu/cfr/text/47/64.1200)(b)(1); [FCC, April 13, 2005](https://www.federalregister.gov/documents/2005/04/13/05-7346/rules-and-regulations-implementing-the-telephone-consumer-protection-act-of-1991)).
4. **A lawyer's read** of the wording and the open questions below.
5. **Link secret and mail DNS:** `APEX_LINK_SIGNING_SECRET`, and SPF, DKIM and DMARC on the sending domain.
6. **Calling limits:** each call waits for the operator's confirmations. Whether that should change is a separate decision.
7. **Merge, deploy, then switch on.** Each is the owner's call.

## Open questions for a lawyer

- State telemarketing laws, registration, and AI disclosure rules, including Texas, Florida and Oklahoma. These were not reviewed.
- Whether business landlines need the same consent. Apex asks for it on every number, because it cannot reliably tell a landline from a cell.
- The form cannot prove that the person signing uses that number, and numbers change hands. The FCC's reassigned numbers database is not connected.
- National Do Not Call Registry checks, and call recording consent in states that need everyone's agreement.
