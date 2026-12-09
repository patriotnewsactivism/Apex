# APEX AI Dialer — AI-takeover phone calls

Spec: Matthew (by voice), Dec 9, 2026. Matthew said "Build it now" in chat at 4:06 PM CT.

## Spec (as captured)

- **Selectable AI participant, by name:** Marcus, Hank or Jason, with room to add more voices later.
- **Flow:** the selected AI calls Matthew first from +1 346-646-0065 (0065). It says it's on the line and staying quiet, then asks whether Matthew is ready for it to call the target, which gives him a moment for last-second adjustments. When he says go, the AI dials the target party itself. When the target answers, Matthew can cue the AI to take over (for example, handling the front desk), have it stay quiet while he supervises, or have it jump in as co-host with its take and the right questions. Control can be handed back to Matthew, or the AI can continue under his supervision.
- Matthew can give the AI quick directions at any time during the call.
- The AI takes notes continuously for the whole call.
- **Natural human cadence is required for all AI voices:** pacing, rhythm and pauses matched to the call's tone (compassionate for outreach, professional for others). It comes from the voice model and how lines are written, never from pitch or tempo processing.
- **Call recording is on.**
- **Planned calls (two separate calls):**
  1. **Sheriff Joey East** (example target): the AI asks the front desk for Sheriff Joey East while Matthew stays quiet or supervises.
  2. **Homeless outreach:** a compassionate three-way call to a man who wants to help the homeless, a cause Matthew personally shares.
- **Jason:** planned voice clone of Atlas's existing voice.
- **Dialer platform:** use or extend the recent SignalWire integration if it fits, otherwise evaluate another dialer.
- **Approval:** nothing gets built, cloned or dialed without Matthew's explicit go.

## Platform

There is no SignalWire code in the APEX repo (GitHub code search for "signalwire" in patriotnewsactivism/Apex returns nothing; the only org hit is buildmybot2:api/lib/telephony-provider.ts). This build extends the existing **Telnyx Call Bridge** (packages/api-server/src/routes/call-bridge.ts), which already runs operator + customer + muted AI conference legs from 0065.

## What is built

| Spec item | Implementation |
|---|---|
| Selectable participant | DIALER_PARTICIPANTS registry in packages/api-server/src/apex-dialer.ts (Marcus, Hank, Jason). Picker in the dashboard "APEX AI Dialer" card. |
| AI calls Matthew first from 0065 | POST /api/call-bridge/dialer/start dials the operator leg with caller ID +13466460065. |
| Announces on the line, staying quiet, asks if ready | On Matthew's answer, Telnyx speak plays the ready prompt to his leg only. |
| Waits for go before dialing target | Session status awaiting_go. Target is dialed by POST /api/call-bridge/:id/go (Go button) or a spoken go detected in transcription on Matthew's leg. The claim is atomic, so it dials once. |
| Takeover / stay quiet / hand back | Existing POST /:id/takeover (unmute AI) and POST /:id/hand-back (mute AI). |
| Quick directions | POST /api/call-bridge/:id/direction stores the direction on the session. **Not delivered to the live AI** (see stubbed). |
| Continuous notes | Transcription on Matthew's leg; dialer sessions keep up to 20,000 chars of transcript (existing bridge keeps 800). GET /api/call-bridge/:id/notes. Shown in the live panel. |
| Recording on | Existing conference recording starts when the AI leg joins the conference. |
| Cadence | Prompt text is written with natural pauses; no pitch/tempo processing anywhere. |

No database migration: dialer metadata rides in the existing assistant_topic column behind an [apex-dialer] prefix, and session_mode = 'apex_dialer'.

## Stubbed / not built

- **Distinct voices per participant.** The AI leg is whatever Telnyx assistant answers the AI line. Choosing Marcus/Hank/Jason changes the briefing name, not the voice. Per-name voices need assistant/voice configuration, which is a settings change.
- **Jason voice clone (Atlas's voice):** planned only.
- **Directions reaching the live AI:** stored only. Pushing them mid-call would rewrite the Telnyx assistant's dynamic variables, which this PR deliberately avoids.
- **Spoken cue to take over:** takeover is the existing button/API. Spoken detection is only implemented for "go".
- **Ready prompt voice:** Telnyx speak uses a Telnyx TTS voice, not the participant's voice.
- **AI leg before the target exists:** the muted AI leg is dialed when Matthew answers. The existing bridge warns when the AI leg is requested before the customer leg exists; this needs a live test (not run — no test calls).

## Needs Matthew's yes

- Merge and deploy of this PR.
- Any live test call.
- Any Telnyx assistant or number configuration (per-participant voices, Jason clone).
