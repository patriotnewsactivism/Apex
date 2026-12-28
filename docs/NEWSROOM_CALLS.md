# Newsroom calls

Marcus Cole or Hank Vance phones one person, or everyone on a list, from the Newsroom. Built December 2026. Newsroom only: sales calls keep their own path and their signed form (`AI_CALL_CONSENT.md`).

This page records what the code does and why. It is not legal advice.

## What the operator does

1. **Caller setup** (once per anchor). Pick one of the Telnyx numbers on the account. Apex makes a separate calling assistant on Telnyx for that anchor. The assistants that answer the live phone lines are never read, changed or used.
2. Pick Marcus or Hank, pick the kind of call, and edit the opening line and the pitch.
3. **One person:** tick the OK, press the call button. That press is the go-ahead for that one call.
4. **A list:** paste or open names and numbers. Each person needs their own OK, in an `ok` column or ticked on screen. People without one are left out. Saving calls nobody.
5. **Start calling** takes the same two confirmations as every other send, and the four-digit send code for five or more people. Pause, Go on, and Stop are on the campaign.

## Rules built in

| Rule | Where it comes from |
| --- | --- |
| Every person needs a recorded OK: they gave us the number, or said it is OK to call | 47 CFR 64.1200(a)(1); FCC 24-17 treats AI voices as artificial voices |
| Asking for money or selling needs a written OK | 47 CFR 64.1200(a)(2); 16 CFR 310.4(b)(1)(v) |
| 8 AM to 8 PM where the person is. An area code that spans two zones has to fit both | 47 CFR 64.1200(c)(1) allows 8 to 9; we stop earlier |
| No fundraising or selling on Sundays | Our own caution, not a federal rule |
| At most 3 calls to one person in 30 days | 47 CFR 64.1200(a)(3), applied to every number |
| The call opens with who it is, that it is an AI, and that the line is recorded | 47 CFR 64.1200(b); recording laws differ by state, so it is always said |
| "Stop" in any words ends the call and sets do-not-contact for calls, texts and email | 47 CFR 64.1200(a)(10) |
| Voicemail and machines are hung up on | No message is left without a person hearing the rules |

The OK is stored with the exact words of the tick (`newsroom_call_oks`). Rows cannot be edited or deleted, last 365 days, and are taken back by any opt-out, whichever part of Apex recorded it. A new tick does not undo an opt-out: only lifting it in the contact book does.

A story call to a government or business office is treated like any other number: it needs an OK. The law is looser there, but Apex cannot tell a desk phone from a cell phone.

Not settled here, and worth a lawyer's time: whether the outlet's own fundraising counts as telemarketing, state calling and recording laws, and registration to ask for donations.

## How a call is kept in bounds

- `SendSafeguard.createJob` accepts `newsroomCall` only from the signed-in operator, only for phone, and only with an OK id for every recipient. It writes the marker itself and strips one from any caller's payload. Agents, tools and the admin token cannot start a newsroom call.
- `assertSendAllowed` reads the OK again at the moment of dialing, along with the kill switch, the lockout, do-not-contact, hours and the 30-day count. A lookup that fails is a no.
- Before dialing, Apex checks that the assistant on Telnyx still has the opening, rules and voice in `packages/core/src/newsroom-calls.ts`. If someone changed it there, nothing dials until setup is pressed again.
- A dial that Telnyx does not clearly accept or refuse is marked "Not sure" and is never repeated.
- Limits: 2 calls at once (5 at most), $10 in 24 hours ($100 at most), a spending limit per campaign, and a longest call length (15 minutes at most). A running call counts at the most it could cost.
- "Stop" is caught twice: by the anchor's `do_not_call` tool during the call, and by reading the transcript after it.

## Cost

About 7 cents a minute, by the whole minute. That is an estimate from Telnyx records in December 2026 (voice engine, phone line, recording and AI together), not a bill. Calls nobody answers cost nothing. Checking for voicemail adds under a cent.

## Files

| What | Where |
| --- | --- |
| Rules, wording, limits | `packages/core/src/newsroom-calls.ts` |
| Database | `packages/core/src/newsroom-calls-store.ts`, `lib/db/drizzle/20261228_newsroom_calls.sql` |
| Dialing, Telnyx reports, campaign runner | `packages/api-server/src/newsroom-caller.ts` |
| Routes | `packages/api-server/src/routes/newsroom-calls.ts` |
| Screen | `packages/dashboard/src/components/NewsroomCallsPanel.tsx` |
| Checks | `scripts/verify-newsroom-calls.ts`, `scripts/verify-newsroom-calls-postgres.ts` |

Needs `TELNYX_API_KEY`, `TELNYX_ASSISTANT_WEBHOOK_SECRET` and a public `APEX_PUBLIC_SITE_URL`, all of which the front desk already uses or has a default for. Deploying it dials nobody: until an anchor is set up, no call can be placed.

Phone numbers of people called never belong in this repository.
