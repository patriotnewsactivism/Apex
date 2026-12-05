# GitHub Suggestions — design + evidence (2026-12-05)

Branch: `feat/github-suggestions` off origin/main `3587932`. Not merged, not deployed.
Spec: `BRIEFING-SUGGESTIONS-SPEC-2026-12-05.md` §2.

## Evidence table (read-only GitHub check, 2026-12-05T19:21Z / 13:21 CST)

| Repo | Visibility | Default branch checked | Open PRs checked | Candidate opportunities | Reviewed |
|---|---|---|---|---|---|
| patriotnewsactivism/Apex | public | main | 0 open | None qualifies. Only open issue #281 is a lead-gen task request, not a product change — not carded. | 2026-12-05T19:21Z |
| patriotnewsactivism/ChatScream | public | main | 1 open: #114 "OIDC WIF probe (no functional change)" | **Facebook one-click / Android stream example explicitly NOT surfaced.** Default branch already has the implemented Facebook flow (`shared/facebookOAuth.js`, Page-only LiveVideo) and `TODO.md` §2 "STREAMING TO FACEBOOK — Working" (Page selection, token refresh, Create Live parsing all checked). No open issue supports an open gap, so no card. | 2026-12-05T19:21Z |
| patriotnewsactivism/buildmybot2 | private (owner-only) | main | 0 open | Top: fix #118 hard-load of `/app`/`/app/phone` dumps signed-in user to public homepage (bug, Priority 2) — https://github.com/patriotnewsactivism/buildmybot2/issues/118. Smaller: #120 Demo Website URL trainer scrape/summarize failure (bug, Priority 4) — https://github.com/patriotnewsactivism/buildmybot2/issues/120 | 2026-12-05T19:21Z |

No feature was called missing: every candidate is an open, filed bug; the
ChatScream gap claim failed the evidence check and was dropped.

## What was built

- `packages/core/src/github-suggestions.ts` — pure ranking + evidence gate.
  Rank by impact+evidence, then effort, then readiness. Top Opportunities
  requires impact ≥60, evidence ≥50, non-cleanup/polish kind, max 7, never
  filled with low-value cards. Missing-feature claims without
  default-branch + open-PR checks are rejected. Cards need a GitHub
  evidence link and a concrete first step. `buildMuseTaskText` produces the
  copyable Muse task (read-only framing, no revenue figures).
- `packages/api-server/src/routes/github-suggestions.ts` — mounted at
  `/api/suggestions/github` behind `requireAdminAuth` + `requireOwnerPrivate`
  (same boundary as Newsroom), before the general suggestions router.
  - `GET /` — repos + ranked top/smaller + saved; `?repo=` filter.
  - `POST /review` — fresh read-only review: lists every accessible repo
    (private included when authorized, ≤300), checks default branch + open
    PRs for included repos (≤25/review), generates cards only from open
    bug/priority issues, preserves save/dismiss. GET-only against
    api.github.com; 429 is a hard stop, no retry. Needs server env
    `APEX_GITHUB_SUGGESTIONS_TOKEN` (read-only) or `GITHUB_TOKEN`; without
    it, 503 and nothing is analyzed (no fake data).
  - `PATCH /repos` — include/exclude. New repos default excluded (owner
    accounts can hold hundreds; reviewing all would burn rate budget)
    except the three spec seed repos. Excluded/unreviewed shows
    "not analyzed", never "nothing to improve".
  - `POST /suggestions/:id/save|dismiss|restore`.
  - State: owner-private JSON in `integration_settings` under
    `apex:github-suggestions:v1` (non-`system:` key, so `/settings/system`
    never exposes it). No DB migration. Follow-up if volume grows: real
    tables.
- Dashboard: `GitHubSuggestionsPanel` at the top of the existing
  Suggestions tab — Top Opportunities, collapsed Smaller Improvements,
  repo filter, fresh-review button, include/exclude repo list with
  reviewed-at + open-PR counts, save/dismiss/copy-Muse-task per card.

## Auth / privacy

Owner credential only; scoped non-owner tokens (outcome ingest, Vapi SMS,
lead import) and any future commercial workspace credential are denied by
`requireOwnerPrivate`. Private repo data lives only in that owner-private
state blob and the owner dashboard. Analysis never commits, opens issues,
or deploys.

## Tests

`packages/api-server/src/__tests__/github-suggestions.test.ts` — 9 tests:
evidence gate, no-evidence/no-first-step rejection, no low-value fill,
ranking order, dismissed/excluded exclusion, Muse task text, read-only
review (GET only, seed repos, private flag, reviewed-at), save/dismiss
persistence, 429 hard stop (exactly one request), owner-private mount
order. Run locally 2026-12-05: 9/9 passed with deps aliased from the main
checkout (worktree has no node_modules/pnpm; full workspace typecheck and
dashboard build still owed in CI / a checkout with installed deps).

## Integration notes / blockers

- No execution-risk notice hit on checkout of origin/main in this child.
- Server needs a read-only GitHub token env before first live review;
  until then the panel honestly shows "not configured / not analyzed".
- Card generation is deliberately conservative (open bug/priority issues
  only). LLM-generated roadmap cards are a follow-up and must pass the
  same evidence gate in core.
- Not merged to main, not deployed, prod untouched.
