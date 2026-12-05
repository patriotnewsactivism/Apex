# Manual Phase 0 baseline (Dec 5, 2026)

Recorded for the Apex Upgrade and Webinar Manual, Phases 0–1. This branch is
based on overhaul Phase 6 tip `44a1a99`. Nothing here is deployed by this
document.

## Deployed revision vs code

- Blueprint audit base: `origin/main` `844a5a8` ("Add Newsroom dissemination
  feature (#415)"), described as the production build at audit time.
- `origin/main` at this work: `e618a2c` (Phase 1 merged, #416). Phase 6 tip
  `44a1a99` is 6 commits ahead of it (Phases 2–6, unmerged/unpublished per
  blueprint status notes).
- Live check Dec 5, 2026: `GET https://apex.donmatthews.live/health`
  returned `build.sha` `4c3bca49e78b5b602ad2d2bd46ed9e8f20a11b3a`
  (built 2026-12-05T17:40:22Z). That commit is **not in local history**
  (not reachable from `origin/main` as fetched here), so the deployed
  revision cannot be reconciled with this codebase from here. Treat the
  live build as unverified against source until that SHA is identified.
  `https://apexwork.org/` returned HTTP 200 at the same check; its content
  was not audited live.

## Capability inventory (code at 44a1a99)

Usable in code (not live-proven by this pass):

- Operator app: authenticated dashboard (`/api/auth/login` → admin token +
  operator session), panels for workforce, CRM, leads, approvals, pending
  sends, reporting, settings. Newsroom panel is operator-only.
- Rooms/webinar: public attendee router (`/api/webinar/public/*`: join,
  heartbeat, engagement, qualifying, question, audio, avatar-session) and
  operator admin router (`/api/webinar/admin/*`: catalog, sessions,
  presenter/co-host state, follow-up). Catalog-driven slides/knowledge/
  qualifying questions (Phase 4); legacy sessions use
  `DEFAULT_WEBINAR_SEGMENTS`.
- Avatar: Anam and Tavus host components; avatar session token route.
  Live avatar handoff not proven in a real room (blueprint Phase 4 note).
- Voice/chat: operator chat route, floating chat UI, webinar text Q&A with
  knowledge grounding and deferral; voice Q&A rides the avatar conversation
  seam. Telephony (Telnyx/Cartesia) exists behind send safeguards.
- Scheduling: calendar booking service (Google Calendar master, slot
  holds, invite gate) plus Cal.com public booking webhook; scheduler panel
  in dashboard.
- Newsroom: stories, dissemination, hub (segments, personalization, drip
  enrollments, feed intake), all staged through Pending Sends; social is
  prepared copy only, honestly labeled.

Stub / thin / missing:

- No commercial/non-owner account or workspace type exists. Credentials are
  the owner admin token plus three single-route scoped tokens (outcome
  ingest, Vapi SMS, lead import). A commercial webinar workspace is a
  future build, not a configuration change.
- No pilot intake/onboarding API route. The redesigned landing collects
  the three intake answers and hands off via the existing pilot mailbox
  (form seam) until an intake route exists.
- Guided webinar tracks (Manual Phase 2), BuildMyBot tracks (Phase 3),
  and webinar packaging (Phase 5) are not built in this branch.
- Social publishing, outbound generic-webhook sender loop, and unified
  SMS/email inbox remain seams/copy-only per blueprint Phase 6 notes.

## Buyer vs operator entry points

- Buyer: public landing at the existing unauthenticated route
  (`PublicLanding`, rendered when no operator session), pilot application,
  plans. No newsroom navigation or copy.
- Operator: "Operator sign-in" link on the landing → login → dashboard
  with assigned work, approvals, exceptions, outcomes, and the private
  Newsroom.
- Webinar attendees: public webinar routes only; operator controls stay
  behind the admin gate.

## Newsroom owner-private boundary

- Navigation: Newsroom appears only in the authenticated dashboard nav.
  (Residual: the dashboard JS bundle shipped to unauthenticated visitors
  contains the panel code and API paths; all data stays behind the API
  gate below. Code-splitting the operator bundle is a future hardening.)
- Routes/APIs: `/api/newsroom` mounts after `requireAdminAuth` and now
  also behind `requireOwnerPrivate` (admin credential only). The webinar
  `followup-enroll` seam, which writes into newsroom drip assets, carries
  the same guard so a future commercial webinar workspace cannot reach it.
- Data/tools/permissions: newsroom tables are read/written only by the
  newsroom routers, reporting-integrations (admin-gated), and the guarded
  follow-up seam. Specialist/tool surfaces are admin-gated. Public webinar
  router contains no newsroom references.
- Tests: `packages/api-server/src/__tests__/newsroom-boundary.test.ts`
  proves unauthenticated and non-owner credentials are denied (401/403),
  the owner passes, and mount order/public-surface invariants hold.

## Open items carried forward

- Identify deployed SHA `4c3bca4…` and reconcile with source.
- Confirm pilot terms ($1,750 credit line) and published plan limits
  before publishing the Phase 1 redesign live.
- Decide webinar inclusion in plans (Manual Phase 5) before adding it to
  plan copy.
