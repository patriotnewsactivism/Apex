# APEX Overhaul Blueprint — Autonomous Workforce as AI Operating System

Matthew's directive, Dec. 5, 2026. Audit base: `origin/main` 844a5a8
("Add Newsroom dissemination feature (#415)"), the production build.
Nothing in this blueprint is deployed by writing it; phases land as
reviewed PRs.

## Vision

APEX is the brains and powerhouse behind any business or app: a full
corporate workforce (CEO → CTO/COO tiers → researchers, sales,
front/back-end developers, marketing, social) that can run any
repository or business, delegates properly, produces measurable output
from every agent, and burns extremely little — free credits and
subscriptions first, paid resources last.

## Audit: what is real, stub, or broken (Dec. 5, 2026)

### Real and working in code
- **Workforce**: 13 standing agents (CEO, CTO, COO, Lead Developer,
  QA Director, specialists) plus a virtual specialist department layer
  routed through standing roles (`packages/agents`, `packages/core/src/specialists`).
  Agent Network panel exists (175 lines).
- **Cost routing**: seven-route LLM chain, free OpenRouter/BYOK pools
  first, metered fallback last, daily spend cap fail-closed
  (`packages/core/src/llm-client.ts`, `model-routing.ts`). Spend/burn
  panel exists. This already matches "free first"; the gap is output
  accountability per run, not routing.
- **CRM contact book**: revenue-ops tables (companies, contacts,
  consent, suppressions, sequences, interactions, timeline append-only,
  pipeline_stages + sales_opportunities, reporting, integrations).
  Contacts/Companies/Pipeline/Reporting/Integrations panels and routes
  all exist (`packages/core/src/crm/*`, `routes/crm.ts`).
- **Newsroom** (new, #415): stories + disseminations tables; one story
  staged to email/SMS/call through the send safeguard (operator
  confirms twice in Pending Sends, code at 5+/24h); social is prepared
  copy only, honestly labeled. Audience filter is tag/state/lifecycle.
- **Webinar**: sessions/attendees/questions/engagement, Anam + Tavus
  hosts, autonomous + director modes, text Q&A, voice. But segments
  are one hardcoded topic (APEX + BuildMyBot) in
  `DEFAULT_WEBINAR_SEGMENTS`; there is no webinar catalog.
- **Comms**: call bridge, Cartesia sales, Telnyx SMS, email campaigns,
  Pending Sends safeguard, rehearsal ("Sell to me") path that dials the
  operator's saved rehearsal phone immediately.
- **Territories**: territory_exclusivity table, routes, availability
  panel; lead campaigns already segment by industry × city.

### Stub / thin / misleading
- **Newsroom dissemination is broadcast, not relationship**: same copy
  to everyone in the filter. No per-contact personalization, no
  reference to prior discussion (contact_timeline/interactions exist
  but Newsroom never reads them), no drip sequencing (sequences exist
  in CRM but Newsroom doesn't enroll anyone), no article source
  (stories are hand-typed; no feed from wtpnews.org).
- **Pipeline confusion**: nav "Pipeline" is the deals board, but
  `PipelinePanel.tsx` is CI/CD; leads have a separate `pipelineState`
  lifecycle that nothing auto-advances from enrichment results, and
  leads never become deals automatically. That is why it reads as
  "hasn't worked since the beginning": three pipelines, no connective
  tissue.
- **Decision maker**: extraction from page text is strict and good
  (`decision-maker.ts`), but there is no inference from a personal
  email local-part, so `jane@company.com` still leaves the lead
  "decision maker pending". `contactResearchStatus: complete` is
  whatever the researching agent claims; nothing enforces a standard.
- **Outreach angle**: a free-text field agents may or may not fill;
  generic angles pass.
- **Atlas CRM**: no reference to crm.apexwork.org anywhere in the
  Apex repo. Whatever Atlas CRM is, it is a separate system; Apex's
  own CRM (above) is already substantial. "Build Atlas CRM into Apex"
  is therefore a merge/embed decision, not a build-from-zero.
- **Activity log**: LogStream (562 lines) is a raw log tail, not a
  relevant, human-readable activity feed. Agent Network shows
  structure, not output.
- **Automations**: sequences/sequence_steps exist in schema; there is
  no explainable automations surface ("why did this fire, what happens
  next").
- **Reporting/integrations**: CRM reporting endpoints + panel exist;
  integrations panel exists (provider connections, syncs, webhooks).
  Thin on cross-module reporting (newsroom → pipeline → revenue).

### Attendance count — substitution, stated plainly
Matthew suggested inflating the live attendee number to create a
Jones effect. **That will not be implemented**: fake attendance and
fake scarcity ("next 2 people") are deceptive. The underlying goal —
don't drive away a sole attendee, keep the wow factor — is met
honestly: hide the numeric count below a threshold and show "Live now"
without a number; show the real count only when it is genuinely
impressive. `WebinarRoom.tsx:459` currently always shows the count.

## Data model (target additions, all additive)

- `contacts` stays the single person record; `companies` the single
  business record. Leads (`researched_leads`) are pre-CRM candidates
  that graduate into contact+company+deal; no parallel contact store.
- Newsroom: `newsroom_stories` gains `source_url`, `topic_tags`;
  new `newsroom_drip_enrollments` (story, contact, channel plan,
  step, next_at, status) riding the existing sequences engine;
  personalization reads `contact_timeline` last interaction summary.
- Webinar: `webinars` catalog table (slug, title, topic, knowledge
  pack ref, slide deck JSON, host avatar, CTA, mode defaults);
  sessions reference a webinar instead of hardcoded segments.
- Agent accountability: `agent_run_outputs` (task, agent, artifact
  type/ref, metric, cost) — a run with no output row is flagged, not
  celebrated.
- Cost: existing usage/spend ledgers stay; add per-module cost
  attribution (newsroom, webinar, lead-gen) via existing usage_ledger.

## Phased roadmap

### Phase 1 — Stabilization + lead pipeline truth (this PR)
Decision-maker inference from personal email (labeled inferred, never
overwrites verified), enforced research-status standard, unique
outreach angle generation when missing/generic, pipelineState derived
from enrichment. Acceptance: unit tests pin inference rejects
(info@/sales@/role mailboxes), status standard, angle uniqueness,
state derivation; wired into save + enrichment paths; no sends.

### Phase 2 — CRM/pipeline unification (Atlas decision first)
One Pipeline surface: leads → contact/company/deal graduation,
drag-stage deals, searchable companies (already queryable; surface
it), contacts/companies folded under one CRM nav. Territories:
keep as exclusivity/availability guard on campaigns, not a sales
surface. Acceptance: a qualified lead becomes a deal in one click;
board reflects it; company search returns contacts+deals+timeline.

### Phase 3 — Newsroom dissemination hub
Article intake (wtpnews.org feed/manual), audience segments from CRM
(tags, lifecycle, prior-topic interest), per-contact personalized
copy referencing last discussion, drip plan text → email → call over
days, all staged through Pending Sends with approval; engagement
(replies, opens, call outcomes) writes back to timeline and pipeline.
Acceptance: publish story → dry-run shows per-contact personalized
messages + drip schedule → operator approves → staged jobs only.

### Phase 4 — Webinar platform
Webinar catalog (multiple topics), knowledge pack + slides per
webinar, co-host mode (Matthew leads, hands to avatar) and full
autonomous, qualifying questions, engagement prompts, honest
attendance display (hide count when low), follow-up enrollment into
CRM/newsroom drip. Acceptance: create a second webinar (e.g.
BuildMyBot-only) without code changes; co-host handoff works;
attendee becomes contact with timeline entry.

### Phase 5 — Agent workforce + cost routing accountability
Visible org chart with live output per agent (artifacts, leads,
deals, posts), every run must produce an artifact/metric or not run,
free-pool-first routing already present gets per-module budgets and
burn alerts. Practice pitch always calls Matthew simulating the exact
campaign (rehearsal path exists; make it one-click, no setup).
Acceptance: dashboard shows yesterday's output + cost per agent;
zero-output runs are listed with reason.

### Phase 6 — Reporting + integrations
Cross-module funnel (story → reply → call → deal → revenue), webinar
→ pipeline attribution, integration health (Telnyx, Cartesia, Resend,
Stripe, social when connected), explainable automations view.
Suggested additions: social publishing connection (Newsroom social is
copy-only today), article feed ingestion, calendar booking surface in
CRM (booking engine exists), SMS/email inbox unified thread view.

## Cost-routing design
Free OpenRouter/BYOK pools first (existing), paid continuity only
behind the daily spend cap (existing, default fail-closed). New:
per-module daily budgets, deterministic non-LLM paths preferred
(inference/templating in Phase 1 costs zero tokens), cache-first
research (existing), and output accountability (Phase 5) so spend
maps to artifacts. No new paid resources without Matthew's say-so.

## Decisions needed from Matthew
1. Territories: keep as campaign exclusivity guard (recommended) or
   build a territory sales surface?
2. Atlas CRM (crm.apexwork.org): merge its data into Apex CRM, embed
   it as a panel, or retire it in favor of Apex CRM? No code link
   exists today; need to know what lives there.
3. Webinar topics/order after AI Workforce (BuildMyBot-only first?),
   and which avatar hosts each.
4. Newsroom article source: wtpnews.org feed, manual entry, or both.

## Phase 2 status (Dec. 5, 2026 — built in PR, not merged, not deployed)

Stacked on Phase 1 (PR #416). What was built against the Phase 2
acceptance criteria:

- **One pipeline vocabulary** (`crm/unified-pipeline.ts`): 12 unified
  stages from discovered to won/lost; lead `pipelineState` and deal
  stage/status both map onto it deterministically; auto-advance state
  machine (forward only, terminal stages never move, replies are
  engagement not a stage). Deals carry `unifiedStage`; the board shows
  the unified lead→deal funnel (`GET /crm/pipeline/unified`).
- **Qualified lead becomes a deal in one click**
  (`crm/graduate.ts`, `POST /crm/leads/:id/graduate`, "Make deal" in
  Prospects): matches or creates company (domain, then name key) and
  contact (email, then phone, then prior import stamp), opens a deal in
  the first board stage, stamps the lead. Idempotent — a second click
  returns the same deal. Board reflects it immediately.
- **Searchable companies**: server-side search across name, domain,
  website, industry, and contact name/email; sort by name/open
  value/won value/contacts/recent; pagination with total. Company page
  returns contacts + deals + timeline across its contacts.
- **CRM nav**: Pipeline/Contacts/Companies/Territories folded under one
  CRM group. Territories kept as the exclusivity/availability guard
  (decision still Matthew's; nothing removed).
- **Backfill**: `POST /crm/companies/backfill-links` (dry-run default)
  links orphan contacts to companies and deals to their contact's
  company. Idempotent, fills empty links only.
- **Atlas CRM seam**: `crm/atlas-import.ts` +
  `POST /crm/atlas/import/preview` normalize an Atlas export into
  contact/company candidates with a dry-run plan and unknown-column
  report. Writes nothing; merge/embed/retire and what data lives at
  crm.apexwork.org remain Matthew's decision.
- Tests: 10 new (state machine, mapping, matching, Atlas plan);
  core/api-server/dashboard typecheck clean. The Phase 1 api-server
  typecheck errors were a worktree symlink artifact (@workspace/db
  resolving to the older checkout); with links pointed at the worktree
  they are gone.

Not done / not claimed: no prod deploy, no Atlas data migrated, drag
stage remains select-to-move (existing board behavior), graduation
requires QUALIFIED+ unless forced by the operator.

## Phase 3 status (Dec. 5, 2026 — built in PR, not merged, not deployed)

Stacked on Phase 2 (PR #417). What was built against the Phase 3
acceptance criteria (publish story → dry-run shows per-contact
personalized messages + drip schedule → operator approves → staged
jobs only):

- **Article intake**: manual entry gains source URL + topic tags;
  operator-configured RSS/Atom feed import (`POST /newsroom/feed/import`)
  lands articles as drafts with guid/link dedupe. Both paths built;
  default is manual, feed only from a URL Matthew configures, private
  hosts refused. Article-source decision (wtpnews.org/manual/both)
  remains his — nothing auto-publishes.
- **Audience segments** (`newsroom_segments`, criteria JSON): tags,
  lifecycle stages, unified pipeline stages, companies, industries,
  states, territories, prior-topic interest, require-prior-discussion.
  Consent (denied/revoked), suppressions (incl. email/phone-only rows),
  and do-not-contact are hard gates per channel — no segment can
  include a suppressed or opted-out contact on that channel, and
  exclusions are counted by reason in the preview.
- **Personalization** (`packages/core/src/newsroom-hub.ts`,
  deterministic, zero tokens): per-contact email/text/call copy
  referencing the last timeline discussion (topic + summary), template
  tokens, optional LLM rewrite seam with deterministic fallback. Every
  generated message is stored in `newsroom_messages` exactly as staged,
  tagged with its generator and prior-discussion reference.
- **Drip sequences** (`newsroom_sequences` +
  `newsroom_drip_enrollments`): default text day 0 → email day 2 →
  call day 5, custom steps/templates, enrollment from a published
  story, per-contact state, stop on reply (reply after enrollment),
  opt-out, suppression, or operator stop; terminal states never move.
  Due steps stage only into Pending Sends (`process-due` re-checks
  consent/suppression/reply before staging).
- **Approval gating**: dry-run preview writes nothing and shows exact
  per-contact messages + schedule; enroll/process-due create only
  send-safeguard jobs awaiting operator confirmation. No real sends
  were made or proven in this phase; tests use the pure core.
- **UI**: hub section in Newsroom — feed import, segment/sequence
  creation, story/segment/sequence pickers, dry-run preview, enroll,
  process-due, enrollment list with stop, pending-approval count,
  outbound vs received logs separated. Every action confirms on
  screen immediately with counts; no ambiguous pending state.
- Tests: 13 new (segmentation/consent gates, personalization,
  drip state machine, feed parsing). Core/api-server/dashboard/db
  typecheck clean; dashboard build passes. Full api-server suite:
  330 passed, 33 skipped, 1 pre-existing failure in
  sales-playbook-call-line (untouched by this phase).

Not done / not claimed: no prod deploy, no real send/call proven,
engagement write-back is read-side (inbound timeline + reply-stop);
opens/call-outcome attribution to pipeline is Phase 6 reporting.

## Phase 4 status (Dec. 5, 2026 — built in PR, not merged, not deployed)

Stacked on Phase 3 (Newsroom hub). What was built against the Phase 4
acceptance criteria (create a second webinar without code changes;
co-host handoff works; attendee becomes contact with timeline entry):

- **Catalog as data** (`webinars` table + `packages/core/src/webinar-platform.ts`):
  topic, host avatar, avatar provider, mode, slides, knowledge docs,
  qualifying questions, offer/CTA are catalog fields. Admin CRUD
  (`GET/POST /webinar/admin/catalog`, `PATCH /webinar/admin/catalog/:id`);
  sessions created from a catalog entry inherit its deck/knowledge/
  qualifying/CTA and can be scheduled (`scheduled_at`). The existing
  APEX + BuildMyBot webinar is seeded as the first catalog entry with
  qualifying questions and a product-brief knowledge doc; no other
  topics invented as live — topics/hosts per topic remain Matthew's call.
- **Co-host handoff state machine**: presenter_state
  host_led <-> avatar_led, autonomous, ended (terminal).
  `POST /webinar/admin/:id/presenter` validates transitions; avatar-led
  and autonomous auto-advance slides, host-led does not. Director UI
  has Hand to avatar / Take back controls and a catalog picker.
- **Slides**: catalog deck drives room, audio, segment advance
  (next/previous/direct), engagement prompts, and a recommendation
  from qualifying answers (tag match). Legacy sessions keep the
  built-in default deck.
- **Knowledge grounding**: Q&A retrieves from the webinar's knowledge
  docs, grounds the LLM prompt with citations, falls back to a cited
  excerpt, and defers instead of guessing when nothing matches.
- **Qualifying flow**: room asks catalog qualifying questions, answers
  stored per attendee, intent scored into engagement, recommendation
  returned. Join creates/links a CRM contact and writes a timeline
  entry (best-effort; join never blocks on CRM).
- **Honest attendance**: numeric count hidden below 10 ("Live now"),
  real count only at/above threshold. Never inflated, no fake scarcity.
- **Follow-up seam**: `POST /webinar/admin/:id/followup-enroll` enrolls
  attendees with CRM contacts into the Phase 3 newsroom drip
  (approval-gated waiting enrollments; nothing sends).
- Tests: 10 new (catalog normalization, attendance rule, co-host
  machine, slide advance/recommendation, grounding deferral, qualifying
  flow) + existing webinar suite. Core/api-server/dashboard/db
  typecheck clean.

Not done / not claimed: no prod deploy, no live avatar handoff proven
with Anam/Tavus in a real room, voice Q&A remains the existing avatar
conversation seam, webinar topics/hosts beyond the seeded entry are
Matthew's decision.

## Phase 5 status (Dec. 5, 2026 — built in PR, not merged, not deployed)

Stacked on Phase 4 (PR #419). What was built against the Phase 5
acceptance criteria (dashboard shows yesterday's output + cost per agent;
zero-output runs listed with reason):

- **Per-run output ledger** (`agent_run_outputs` +
  `packages/core/src/workforce-accountability.ts`): objective, module,
  artifact type/ref or metric, cost route (free/BYOK/paid classified from
  provider/model), tokens, cost micros. Artifact claimed without a
  reference is flagged; finished tasks with no output row and no result
  artifacts are listed as zero-output with reason.
- **Auto-pause/backoff**: 3+ consecutive zero-output runs pause the agent
  (15m doubling, capped 24h) instead of burning; surfaced in the panel.
- **Module budgets**: paid route fails closed at per-module daily cap
  (`APEX_MODULE_BUDGET_<MODULE>_MICROS`); free/BYOK always allowed.
  Existing seven-route free-first routing and daily spend cap unchanged.
- **Workforce view**: Agent Network now carries output accountability —
  tiers, yesterday + today outputs and paid burn per agent, counters by
  artifact type (leads qualified, PRs, commits, content — real artifacts
  only), output-per-dollar, last artifact, zero-output task list, and a
  human-readable activity feed (raw LogStream remains drill-down).
  `GET /api/workforce/overview|activity`, `POST /api/workforce/outputs`.
- **Delegation ledger** (`agent_delegations`): parent/child task,
  from/to agent, acceptance check required; completion requires artifact
  evidence, not a claim. `POST/GET /api/workforce/delegations`,
  `POST /api/workforce/delegations/:id/complete`.
- **Practice pitch**: one-click path already existed
  (`POST /sales-ops/rehearsal/lead/:id`, operator phone only). Phase 5
  adds the exact-campaign simulation plan
  (`GET /api/workforce/practice-pitch/lead/:id/plan`: opening line from
  the lead's outreach angle, qualifying questions, objection drills,
  guardrails, scorecard) and scorecard storage
  (`POST /api/workforce/practice-pitch/:runId/scorecard`). Plan never
  dials, never includes the lead's number, explicit click remains the
  only authorization, no auto-dial. No real call was placed in this phase.
- Tests: 10 new (cost-route classification, zero-output flagging,
  summary/auto-pause, module budget fail-closed, delegation evidence,
  tiers/activity, practice-pitch guardrails/scorecard). Core/api-server/
  dashboard/db typecheck clean; dashboard build passes.

Not done / not claimed: no prod deploy, no live practice-pitch call
proven, module budget caps need Matthew's numbers per module. (Output
recording was an API seam in this phase; the runtime auto-write landed
in the Phase 5/6 gap closure below.)

## Phase 6 status (Dec. 5, 2026 — built in PR, not merged, not deployed)

Stacked on Phase 5 (PR #420). What was built against the Phase 6
acceptance criteria (cross-module funnel, webinar → pipeline attribution,
integration health, explainable automations):

- **Cross-module reporting** (`packages/core/src/reporting-integrations.ts`,
  `GET /api/reporting-integrations/overview`, CSV at `export.csv`):
  lead → qualified → deal → won funnel with null-safe conversion rates;
  campaign performance by channel/story plus angle and segment qualified
  rates; Newsroom enrollment/reply engagement; webinar attendees,
  qualifying answer rate, attendee-contact deals and conversion; agent
  outputs, paid burn, and cost per outcome (null on free burn, never a
  flattering zero); pipeline velocity, aging buckets, stale deals; usage
  ledger burn. Date ranges supported; drill-down is the existing CRM
  record pages. Sent and received are counted separately from timeline
  directions and never netted; reconciliation note states the sources.
- **Engagement write-back**: provider events normalize to one engagement
  shape (email open/click/bounce/complaint, SMS reply/opt-out, call
  outcome) with deterministic actions — timeline append, drip stop on
  reply/opt-out, suppression on bounce/complaint/opt-out, pipeline
  attribution (last engagement + touch history on the contact's latest
  deal). Ingestion is idempotent on provider_events unique
  (provider, external_event_id): a replayed webhook writes nothing twice.
- **Integration registry** (`GET /api/reporting-integrations/registry`):
  Telnyx, Cartesia, Resend, Stripe, Google Calendar, social, and the
  marketing providers with honest state — connected, configured
  (credentials present, no sync recorded), stub (social: prepared copy
  only), or not_connected — plus last sync/error where recorded.
- **Generic webhooks**: HMAC-SHA256 signing/verification
  (`x-apex-signature: sha256=<hex>`), exponential retry schedule capped
  at 1h / 5 attempts, delivery audit ledger (`webhook_deliveries`).
  Inbound generic webhook fails closed without
  `APEX_GENERIC_WEBHOOK_SECRET` and feeds engagement write-back.
- **Explainable automations** (`GET /api/reporting-integrations/automations`,
  `POST .../:id/explain`, `POST .../:id/dry-run`): Newsroom drip sequences
  and CRM sequences surface trigger, conditions, actions, status, and
  last run; explain evaluates a record condition-by-condition with
  expected vs actual; dry-run counts matches over records, logs the run
  (`automation_runs`), and sends/stages nothing.
- **UI**: Reporting view gains the cross-module panel (funnel, sent/
  received, Newsroom/webinar/agent economics, CSV download), registry
  list, and automation cards with dry-run.
- Tests: 12 new (funnel math, sent/received separation, webinar
  conversion, cost-per-outcome, velocity/aging, engagement normalization
  actions, webhook signing/retry, registry honesty, automation
  explain/dry-run, CSV escaping). Core/api-server/dashboard/db typecheck
  clean; dashboard build passes. Full api-server suite: 360 passed,
  33 skipped, 1 pre-existing failure (sales-playbook-call-line) plus
  load-flaky timeouts on rerun.

Not done / not claimed: no prod deploy, no real provider webhook proven
end to end, social publishing remains copy-only until an account
connects, unified SMS/email inbox thread view and calendar booking
surface remain suggested additions, not built. (The outbound sender
loop landed in the Phase 5/6 gap closure below.)

## Phase 5/6 gap closure (Dec. 5, 2026 — built on branch, not merged, not deployed)

Stacked on Phase 6 (44a1a99), branch `overhaul/phase56-gap-closure`.
Closes the four code gaps buildable without Matthew decisions; no real
sends, calls, or provider traffic were made.

- **Per-run output ledger auto-write** (`packages/core/src/agent-run-ledger.ts`,
  wired into `TaskQueue.complete()`/`fail()`): every finished run writes
  one `agent_run_outputs` row — artifact (first result artifact, all refs
  in detail), metric, or explicit zero-output (`output_count = 0` with
  reason). Deterministic `run_key` (`task:<id>:attempt:<n>`, unique index)
  makes a retried write dedupe instead of double-counting; a new attempt
  is a new row. Capacity defers and hard-timeout quarantine are not
  finished runs and write nothing. Best-effort telemetry: a ledger
  failure never fails the task; zero-output task detection is the
  backstop. `POST /api/workforce/outputs` accepts `runKey` idempotently.
- **Outbound webhook sender loop** (`packages/core/src/outbound-webhooks.ts`,
  started in runtime bootstrap): enqueue (idempotent on delivery key) →
  signed POST (`x-apex-signature`) → audit ledger with response status →
  capped retries (30s doubling, 1h cap, 5 attempts then failed).
  Fail-closed without `APEX_OUTBOUND_WEBHOOK_ENABLED=true` + https URL +
  secret; dry-run/test mode records and previews signed requests and
  sends nothing (`POST /api/reporting-integrations/webhooks/outbound/enqueue|drain`,
  dry-run default, explicit `dryRun:false` required to send). Tests
  inject fetch; no test path reaches a real endpoint.
- **Provider webhook test harness** (`packages/core/src/provider-webhook-harness.ts`):
  synthetic HMAC-signed email open/click/bounce, SMS reply/opt-out, and
  call-outcome events verified and normalized through the production
  path, applied to an in-memory write-back store mirroring
  `applyEngagementEvent` (timeline, drip stop, suppression, pipeline
  attribution). Replay of identical signed events is deduped — counts
  unchanged. Bad signature / no secret / unknown shape write nothing.
- **Practice-pitch readiness** (`validatePracticePitchReadiness`,
  `validatePracticePitchScores`): plan route now gates on operator
  phone saved, operator-only destination, explicit click, no auto-dial,
  lead number absent from the plan, scorecard present, and returns the
  checks; scorecard route rejects missing/out-of-range/unknown scores
  and replays idempotently (different scores on a scored run = 409).
  No call was placed.
- Tests: 15 new (`phase56-gap-closure.test.ts`) + existing workforce (10)
  and reporting (12) suites: 37 passed. Core/api-server/db typecheck
  clean. Full suite not run (targeted only).
- Module budget numbers remain Matthew's decision; fail-closed defaults
  unchanged, no numbers invented.

Still owed (live proofs, not code): a real practice-pitch call to
Matthew, a real provider webhook end to end, module budget numbers,
merge/deploy through the reviewed path.

## Overall overhaul status (Dec. 5, 2026)

All six phases are built as stacked PRs: Phase 1 (#416) and Phase 2
(#417) merged to main; Phase 3 (#418), Phase 4 (#419), Phase 5 (#420),
and Phase 6 (this PR) open in merge order. Nothing from Phases 3–6 is
deployed. Completing the overhaul means: merge #418 → #419 → #420 →
Phase 6 in order, deploy through the normal reviewed path, then live
proofs still owed — a real Newsroom drip approval, a live webinar
co-host handoff, a practice-pitch call to Matthew, provider webhook
write-back, and the decisions still Matthew's (Atlas CRM merge/embed/
retire, territories, webinar topics/hosts, Newsroom article source,
module budget numbers).
