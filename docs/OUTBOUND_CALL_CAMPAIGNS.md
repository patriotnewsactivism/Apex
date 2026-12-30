# Outbound call campaigns

CRM → **Campaigns** is a separate calling workspace for Don Matthews' web-design outreach. It does not replace Atlas CRM contacts. A campaign call links to that lead's CRM contact. If the lead has no contact yet, Apex creates one from the lead's own phone and business name. It does not attach the call to a different contact just because a test destination matches that contact's phone.

This is engineering documentation, not legal advice.

## What Don does

1. Create a campaign. It stays **draft**. Nothing dials.
2. Import the CSV. Duplicate phones in the same campaign are dropped.
3. Place a **Test call** to his own number, using a sample lead's data, the live script, Cartesia Daniel, and the same pickup timing.
4. Watch the live monitor: status, transcript, sentiment, stage, browser listen-in, phone listen / whisper / take over.
5. Press **Start** only when he wants real dials. Pause, resume, and the kill switch stay on the same screen.

## Voice

Default provider is Cartesia Sonic (`sonic-3.6`) with Daniel (`47c38ca4-5f35-497b-b1a3-415245fb35e1`). Quick-switch presets also include Archie (`ef191366-f52f-447a-a398-ed8c0f2943a1`), Parker (`30894953-bcce-41fe-892c-15ce19c843ff`), Jameson (`a5136bf9-224c-4d76-b823-52bd5efcffcc`), and Corey (`630ed21c-2c5c-41cf-9d82-10a7fd668370`). Those IDs were read from Cartesia's public voice library on 2026-12-30; the voices API returned 401 here because `CARTESIA_API_KEY` is unset. Tyler is not a preset. The default sales rep is **RT01**. The dashboard, logs, and CRM timeline show `RT01`. On the call the rep introduces itself as **Daniel**, using the Cartesia Daniel voice. More reps such as RT02 can be added, each with its own spoken name, voice, and stats. Speed, volume, and emotion are campaign settings. Other Cartesia voices and Telnyx voices stay selectable. Preview uses Cartesia TTS when `CARTESIA_API_KEY` is set.

## Offer

The default offer is a campaign field with an expiry. Until midnight America/Chicago on December 31, 2026, the agent mentions the year-end special: a $500 one-page site, with the $150/month care plan waived for 3 months. It then asks for a quick call with Don or a free mockup. After the expiry the script stops mentioning the special. Change the offer text or expiry on the campaign Agent tab.

## Pickup and timing

After answer the agent waits for the other party to speak (`Hello?`) before talking. Telnyx answering-machine detection separates voicemail from a person. The agent pauses briefly, then says "Hey, this is Daniel with Don Matthews Design, I'm looking for {first name}." If no name is known, or the named person is not there, he asks "Who up there handles everything in regards to y'all's website?" and pauses. He never asks whether the owner is there or available, and he never says he is looking for the owner. Daniel does not volunteer that he is an AI. If anyone asks whether the caller is human or AI, the answer is truthful and the call continues. The agent does not assume the person who answered is the decision maker. When someone names the website contact, Apex saves `website_contact_name` on the lead and writes a CRM note `Website contact: <name> (<role>), captured on call <date>`. After the right person confirms, Daniel asks one question about how customers find the business, then names the specific website problem, what it costs them, and how the site would be fixed. After rapport he can mention social media and overall online presence. He mentions one or two real projects only: Hudson County Truth, Give-A-Gallon, We The People News, Free Press Pass, or BuildMyBot, matched to the business. He points them to the work at Don Matthews dot lyve, spoken with Cartesia phonemes so "live" rhymes with "five". He pitches once. If nobody handles the website, it asks for the best callback time and a number or email, then wraps up. After the pitch, Daniel asks for an email and reads it back. On hangup, if that address was captured, Apex sends one plain-text follow-up from `Daniel <daniel@donmatthews.live>` through `RESEND_DONMATTHEWS_API_KEY`. The note has no offer. The signature phone defaults to `(832) 307-1234` and can be changed with `FOLLOWUP_SIGNATURE_PHONE`. `(346) 646-0065` is never used in that email. Every call, including test calls, is logged on the CRM timeline at dial time and updated on hangup. A reconciler pulls Telnyx call status if a webhook is missed. Voicemail is a short message that leaves the campaign caller ID, default `(832) 307-1234`. The website problem is spoken mid-sentence with a lowercase first letter and no trailing period. An IVR or another AI gets a short goodbye. Ring timeout defaults to 40 seconds and is a cadence setting. A call ends after 4 minutes, or sooner if the conversation loops. Tunable settings: wait-for-hello, hello timeout, pause, silence endpointing, barge-in, ring timeout, max call length, callback number. Test calls log milliseconds from hello to the agent's first word. The spoken script lives in `packages/core/src/outbound-call-campaign.ts`. The dialer in `packages/api-server/src/outbound-call-campaign-dialer.ts` speaks that greeting and voicemail.

## Compliance defaults

- Guardrails on.
- Auto-dial only business landlines unless `consent_recorded` is true. FCC treats AI voices as artificial voice under the TCPA.
- Internal DNC plus CRM do-not-contact. Spoken "stop" / "do not call" writes the internal list immediately.
- Calling window default 9 AM–5 PM local, weekdays, in the lead's time zone.
- Allowed states default to every US state except all-party recording-consent states (CA, CT, DE, FL, IL, MD, MA, MI, MT, NV, NH, OR, PA, WA) and the AI-disclosure states Maine and Colorado. Those leads are flagged `skipped: state AI-disclosure law` at import and at dial time.
- Recording announcement is **off**.
- Every call opens by saying Daniel with Don Matthews Design. Daniel does not volunteer that he is an AI. If anyone asks whether they are talking to a human or AI, the agent answers truthfully and keeps going.

The National Do Not Call Registry is not connected. Upload or add numbers to the internal list, and keep CRM suppressions current.

This campaign path is started by the operator. It still honors the campaign kill switch, DNC, landline/consent, allowed states, and calling windows. It does not use the older signed AI-call consent form that other Apex sales calls require. That difference is intentional for this landline campaign and should be reviewed before live volume.

## Live monitor limits

- Browser listen-in needs Telnyx media streaming to a public `PUBLIC_URL` websocket. If streaming cannot start, use Listen on phone.
- Listen / whisper / take over ring `TELNYX_OWNER_NUMBER`. Whisper needs a live customer leg.
- Takeover stops Cartesia playback, speaks a short handoff line, then rings Don in as barge. The AI does not stay in the conversation after that.
- Cartesia audio is played into the Telnyx call from a short-lived Apex URL. Telnyx must be able to fetch `PUBLIC_URL`.
- Recording playback uses the Telnyx recording URL after the call.
- Mobile layout uses the same Campaigns page, large tap targets, and a Campaigns item on the phone bar.
- Inbound calls to `+18323071234` are answered by Daniel. That number stays on the Telnyx call-control app whose webhook is `https://apex.donmatthews.live/api/telnyx/webhook`. Apex routes that number to Daniel in that handler. Do not change the Telnyx number assignment from CI.
- Answering-machine detection defaults to human. Voicemail is left only after Telnyx reports a machine and the greeting ends or a beep is heard. Any caller speech locks the call as human.

## Env vars Don must set

| Variable | Why |
| --- | --- |
| `CARTESIA_API_KEY` | Cartesia voice list, preview, and Sonic speech on calls |
| `TELNYX_API_KEY` | Place calls, AMD, transcription, recording, conference join |
| `TELNYX_CALL_BRIDGE_CONNECTION_ID` | Call Control application used for outbound legs |
| `TELNYX_CALL_BRIDGE_WEBHOOK_SECRET` or `OUTBOUND_CAMPAIGN_WEBHOOK_SECRET` | Shared key on campaign webhooks, playback URLs, and media streams |
| `PUBLIC_URL` | Public origin Telnyx can reach, for example `https://apex.donmatthews.live` |
| `TELNYX_OWNER_NUMBER` | Don's phone for listen / whisper / take over |
| `OUTBOUND_CAMPAIGN_FROM_NUMBER` | RT01 caller ID. Defaults to `+18323071234`. Campaigns never use `APEX_FRONT_DESK_NUMBER`. |
| `RESEND_DONMATTHEWS_API_KEY` | Follow-up email from `Daniel <daniel@donmatthews.live>`. If unset, the send is skipped and logged. |
| `APEX_SELLER_BRAND` or campaign business name | Name spoken at the start of every call |
| `DATABASE_URL` | Campaign, lead, call, event, and DNC tables |

Optional: `OUTBOUND_CAMPAIGN_CALLER_NAME` (default `Daniel`), `OUTBOUND_CAMPAIGN_VOICE_ID` (default Daniel), `OUTBOUND_CAMPAIGN_TTS_MODEL` (default `sonic-3.6`).

## Sample CSV

`data/web-design-campaign-sample.csv` ships the expected header plus sample rows. The real 200-lead file can be imported when it is ready.
