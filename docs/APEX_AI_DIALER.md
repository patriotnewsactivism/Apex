# APEX AI Dialer — AI-takeover phone calls

## Marcus supporter rehearsal

The Calls panel also offers a separate one-person rehearsal: it calls the saved operator number through the dedicated Marcus supporter assistant, not the muted three-party bridge. The route requires a live operator session, checks suppression and the existing outbound send safeguard, and verifies the assistant's exact prompt hash, cloned voice, empty greeting and recording setting before dialing. It uses the APEX outbound caller ID and records the call. A request accepted by Telnyx is not proof the call was answered or that the assistant followed the script. If the provider response is ambiguous, check Telnyx call records before retrying.

The rehearsal assistant follows the published supporter script's opening and its warnings about unverified VIP benefits. Its 1.5-second silence behavior and the conversation still require live testing. This rehearsal has no SMS or link-sending tool, so it must not claim that it sent a link. It does not change Marcus's inbound phone-number assignment.

Spec: Matthew (by voice), Dec 9, 2026. Matthew said "Build it now" in chat at 4:06 PM CT.

## Spec (as captured)

- **Selectable AI participant, by name:** Marcus, Hank or Jason, with room to add more voices later.
- **Flow:** the selected AI calls Matthew first from +1 832-307-1234, APEX's own line (0065 is We the People News's number and 7665 is the buildmybot.app main line). It says it's on the line and staying quiet, then asks whether Matthew is ready for it to call the target, which gives him a moment for last-second adjustments. When he says go, the AI dials the target party itself. When the target answers, Matthew can cue the AI to take over (for example, handling the front desk), have it stay quiet while he supervises, or have it jump in as co-host with its take and the right questions. Control can be handed back to Matthew, or the AI can continue under his supervision.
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
| AI calls Matthew first from 832-307-1234 | POST /api/call-bridge/dialer/start dials the operator leg with caller ID +18323071234. |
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

## Turn-taking settings (from the Dec 9 outreach call review)

Tuned on the temporary silent Marcus assistant and verified against the call recording. Carry these into any assistant the dialer arms (the dialer does not set them; they live on the Telnyx assistant, and changing a live assistant still needs Matthew's yes).

| Setting | Before (default on the call) | Recommended |
|---|---|---|
| transcription.model | deepgram/flux | deepgram/flux (keep) |
| transcription.settings.eot_threshold | 0.8 | 0.85 (more certainty a statement is finished) |
| transcription.settings.eager_eot_threshold | 0.8 | 0.85 (no speculative starts before the real end of turn) |
| transcription.settings.eot_timeout_ms | 5000 | 3000 (still answers a finished but low-confidence statement sooner) |
| interruption_settings.enable | true | true (stop instantly when interrupted) |
| start_speaking_plan.wait_seconds | 0.1 | 0.5 |
| transcription_endpointing_plan.on_punctuation_seconds | 0.1 | 0.5 (finished sentence: answer fast) |
| transcription_endpointing_plan.on_no_punctuation_seconds | 0.1 | 2.5 (trailing "Marcus," or fragment: wait for the rest of the cue) |
| transcription_endpointing_plan.on_number_seconds | 0.1 | 1.0 |
| voice speed / pitch / style | unchanged | unchanged (no pitch or tempo changes) |

Prompt rules that matter as much as the numbers (the call showed the model skipping a complete question because the turn did not contain the name, and starting on a bare "Marcus,"):

1. Read the last several turns together. A name said earlier in the same thought still counts as the cue.
2. Complete cue and the speaker has stopped: answer at once, substance first, no "I'm here" lead-in.
3. Never start on a partial cue: bare name with a comma, trailing fragment, or filler word means wait.
4. A bare name with nothing else gets only "Yes, sir?" and then silence.
5. After an interruption, stop and stay silent until a fresh complete cue. Do not resume the old sentence.
6. When the speaker asks a question and keeps talking, answer after the whole thought ends.

Evidence (call on 2026-12-09, recording clock): 10:37.8 question to Marcus went unanswered until Matthew said "Hello, Marcus?" at 10:44 (late); starts at 13:40 and 13:52 landed before Matthew finished his cue (premature); the 9:12, 10:45, 12:12 and 13:54 answers came 0.5 to 1.4 s after the speaker stopped (good).
