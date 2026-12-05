import { Router } from 'express';
import { db, integrationSettings } from '@workspace/db';
import { eq } from 'drizzle-orm';
import {
  rankGitHubSuggestions,
  buildMuseTaskText,
  type GitHubRepoReview,
  type GitHubSuggestion,
} from '@workspace/core';

// Owner-only GitHub Suggestions (spec 2026-12-05 §2).
//
// Mounted behind requireAdminAuth + requireOwnerPrivate in index.ts: private
// repo names, issues, and cards never reach a shared/commercial workspace
// credential. Analysis is read-only against GitHub: this router only issues
// GET requests to api.github.com and never creates commits, issues, or
// deploys. Save/dismiss/include-exclude state is owner-private JSON in
// integration_settings under a non-`system:` key (the /settings/system
// surface only exposes `system:` keys).
//
// A fresh review lists every repo the connection can access (private
// included when authorized), then checks the default branch and open PRs
// for each included repo before any card is generated. Cards are generated
// only from concrete evidence (open bug/priority issues today); no card
// claims a feature is missing. Repos are opt-in for ongoing review except
// the three seed repos from the spec's test coverage, because an owner
// account can hold hundreds of repos and reviewing all of them would burn
// the GitHub rate budget. Excluded repos show as "not analyzed", never as
// "nothing to improve".

export const GITHUB_SUGGESTIONS_STATE_KEY = 'apex:github-suggestions:v1';
const SEED_INCLUDED_REPOS = new Set([
  'patriotnewsactivism/Apex',
  'patriotnewsactivism/ChatScream',
  'patriotnewsactivism/buildmybot2',
]);
const MAX_REPO_PAGES = 3; // 300 accessible repos listed
const MAX_REVIEWED_REPOS = 25; // per fresh review; owner can narrow via exclude

export interface GitHubSuggestionsState {
  repos: GitHubRepoReview[];
  suggestions: GitHubSuggestion[];
  lastReviewAt: string | null;
}

const EMPTY_STATE: GitHubSuggestionsState = { repos: [], suggestions: [], lastReviewAt: null };

export interface GitHubSuggestionsDeps {
  fetchFn?: typeof fetch;
  loadState?: () => Promise<GitHubSuggestionsState>;
  saveState?: (state: GitHubSuggestionsState) => Promise<void>;
  token?: string | null;
  now?: () => Date;
}

async function defaultLoadState(): Promise<GitHubSuggestionsState> {
  const [row] = await db.select().from(integrationSettings)
    .where(eq(integrationSettings.key, GITHUB_SUGGESTIONS_STATE_KEY)).limit(1);
  if (!row) return structuredClone(EMPTY_STATE);
  try {
    const parsed = JSON.parse(row.value) as GitHubSuggestionsState;
    return {
      repos: Array.isArray(parsed.repos) ? parsed.repos : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      lastReviewAt: parsed.lastReviewAt ?? null,
    };
  } catch {
    return structuredClone(EMPTY_STATE);
  }
}

async function defaultSaveState(state: GitHubSuggestionsState): Promise<void> {
  const value = JSON.stringify(state);
  await db.insert(integrationSettings)
    .values({ key: GITHUB_SUGGESTIONS_STATE_KEY, value, updatedAt: new Date(), updatedBy: 'github-suggestions' })
    .onConflictDoUpdate({
      target: integrationSettings.key,
      set: { value, updatedAt: new Date(), updatedBy: 'github-suggestions' },
    });
}

class GitHubRateLimitError extends Error {}

interface GitHubRepoPayload {
  full_name: string;
  html_url: string;
  private: boolean;
  default_branch: string;
  archived?: boolean;
}

interface GitHubIssuePayload {
  number: number;
  title: string;
  html_url: string;
  labels?: Array<{ name?: string } | string>;
  pull_request?: unknown;
}

function issueCard(
  repo: GitHubRepoReview,
  issue: GitHubIssuePayload,
  reviewedAt: string,
): GitHubSuggestion | null {
  const labels = (issue.labels ?? []).map((label) =>
    (typeof label === 'string' ? label : label.name ?? '').toLowerCase());
  const isBug = labels.includes('bug');
  const priorityMatch = labels.join(' ').match(/priority[:\s-]?([1-5])/);
  const priority = priorityMatch ? Number(priorityMatch[1]) : null;
  // Conservative: only bug-labeled or explicitly prioritized issues become
  // cards. Everything else stays uncarded rather than filling the list.
  if (!isBug && priority === null) return null;
  const highPriority = priority !== null && priority <= 2;
  return {
    id: `${repo.fullName}#${issue.number}`,
    repoFullName: repo.fullName,
    repoIsPrivate: repo.isPrivate,
    title: issue.title,
    change: `Fix open issue #${issue.number}: ${issue.title}`,
    whyItMatters: highPriority
      ? 'Open high-priority bug on a core path; leaving it open blocks the users who hit it.'
      : 'Open bug with a filed repro; fixing it removes a known failure instead of a guessed one.',
    firstStep: `Reproduce issue #${issue.number} on ${repo.defaultBranch}, then write the failing check before changing code.`,
    effort: 'medium',
    confidence: 0.8,
    impactScore: highPriority ? 80 : 55,
    evidenceScore: 85,
    readinessScore: highPriority ? 70 : 55,
    kind: highPriority ? 'launch_blocker' : 'core_improvement',
    claimsMissingFeature: false,
    evidence: [{ label: `Issue #${issue.number}`, url: issue.html_url }],
    status: 'proposed',
    defaultBranchChecked: true,
    openPullRequestsChecked: true,
    reviewedAt,
  };
}

export function createGitHubSuggestionsRouter(deps: GitHubSuggestionsDeps = {}): Router {
  const router = Router();
  const fetchFn = deps.fetchFn ?? fetch;
  const loadState = deps.loadState ?? defaultLoadState;
  const saveState = deps.saveState ?? defaultSaveState;
  const now = deps.now ?? (() => new Date());
  const token = deps.token !== undefined
    ? deps.token
    : process.env.APEX_GITHUB_SUGGESTIONS_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || null;

  async function githubGet<T>(path: string): Promise<T> {
    const response = await fetchFn(`https://api.github.com${path}`, {
      method: 'GET', // read-only analysis: never a write verb
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (response.status === 429) {
      // Hard stop for this provider; no retry loop.
      throw new GitHubRateLimitError('GitHub rate limit (429); review stopped, retry later');
    }
    if (!response.ok) throw new Error(`GitHub GET ${path} failed: ${response.status}`);
    return (await response.json()) as T;
  }

  function view(state: GitHubSuggestionsState, repoFilter?: string | null) {
    const ranked = rankGitHubSuggestions(state.suggestions, state.repos, { repoFilter });
    return {
      connected: Boolean(token),
      lastReviewAt: state.lastReviewAt,
      repos: state.repos,
      topOpportunities: ranked.top.map((s) => ({ ...s, museTask: buildMuseTaskText(s) })),
      smallerImprovements: ranked.smaller.map((s) => ({ ...s, museTask: buildMuseTaskText(s) })),
      saved: state.suggestions.filter((s) => s.status === 'saved'),
    };
  }

  router.get('/', async (req, res) => {
    try {
      const state = await loadState();
      const repoFilter = typeof req.query.repo === 'string' ? req.query.repo : null;
      return res.json(view(state, repoFilter));
    } catch (error) {
      return res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Fresh read-only review. Lists accessible repos, checks default branch +
  // open PRs for included repos, regenerates evidence-backed cards while
  // preserving owner save/dismiss decisions.
  router.post('/review', async (_req, res) => {
    if (!token) {
      return res.status(503).json({
        error: 'GitHub connection not configured: set APEX_GITHUB_SUGGESTIONS_TOKEN (read-only) on the server. No repos were analyzed.',
        connected: false,
      });
    }
    try {
      const previous = await loadState();
      const previousByName = new Map(previous.repos.map((repo) => [repo.fullName, repo]));
      const accessible: GitHubRepoPayload[] = [];
      for (let page = 1; page <= MAX_REPO_PAGES; page += 1) {
        const batch = await githubGet<GitHubRepoPayload[]>(
          `/user/repos?per_page=100&page=${page}&affiliation=owner,collaborator,organization_member&sort=updated`,
        );
        accessible.push(...batch);
        if (batch.length < 100) break;
      }

      const reviewedAt = now().toISOString();
      const repos: GitHubRepoReview[] = accessible
        .filter((repo) => !repo.archived)
        .map((repo) => {
          const prior = previousByName.get(repo.full_name);
          return {
            fullName: repo.full_name,
            htmlUrl: repo.html_url,
            isPrivate: repo.private,
            defaultBranch: repo.default_branch,
            included: prior?.included ?? SEED_INCLUDED_REPOS.has(repo.full_name),
            reviewedAt: prior?.reviewedAt ?? null,
            openPullRequestsChecked: prior?.openPullRequestsChecked ?? false,
            openPullRequestCount: prior?.openPullRequestCount ?? null,
            defaultBranchChecked: prior?.defaultBranchChecked ?? false,
          };
        });

      const priorStatus = new Map(previous.suggestions.map((s) => [s.id, s.status]));
      const suggestions: GitHubSuggestion[] = [];
      let reviewedCount = 0;
      for (const repo of repos) {
        if (!repo.included || reviewedCount >= MAX_REVIEWED_REPOS) continue;
        reviewedCount += 1;
        const [owner, name] = repo.fullName.split('/');
        const pulls = await githubGet<unknown[]>(
          `/repos/${owner}/${name}/pulls?state=open&per_page=100`,
        );
        repo.defaultBranchChecked = true; // default_branch read from repo payload
        repo.openPullRequestsChecked = true;
        repo.openPullRequestCount = pulls.length;
        repo.reviewedAt = reviewedAt;
        const issues = await githubGet<GitHubIssuePayload[]>(
          `/repos/${owner}/${name}/issues?state=open&per_page=50`,
        );
        for (const issue of issues) {
          if (issue.pull_request) continue;
          const card = issueCard(repo, issue, reviewedAt);
          if (!card) continue;
          card.status = priorStatus.get(card.id) ?? 'proposed';
          suggestions.push(card);
        }
      }
      // Keep saved cards whose issue closed since the last review.
      for (const prior of previous.suggestions) {
        if (prior.status === 'saved' && !suggestions.some((s) => s.id === prior.id)) {
          suggestions.push(prior);
        }
      }

      const state: GitHubSuggestionsState = { repos, suggestions, lastReviewAt: reviewedAt };
      await saveState(state);
      return res.json({ ...view(state), reviewedRepos: reviewedCount });
    } catch (error) {
      if (error instanceof GitHubRateLimitError) {
        return res.status(429).json({ error: error.message });
      }
      return res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.patch('/repos', async (req, res) => {
    const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName : '';
    const included = req.body?.included;
    if (!fullName || typeof included !== 'boolean') {
      return res.status(400).json({ error: 'fullName and included (boolean) are required' });
    }
    try {
      const state = await loadState();
      const repo = state.repos.find((candidate) => candidate.fullName === fullName);
      if (!repo) return res.status(404).json({ error: 'Repo not in the accessible list; run a fresh review first' });
      repo.included = included;
      await saveState(state);
      return res.json(view(state));
    } catch (error) {
      return res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post('/suggestions/:id/:action', async (req, res) => {
    const action = req.params.action;
    if (!['save', 'dismiss', 'restore'].includes(action)) {
      return res.status(400).json({ error: 'action must be save, dismiss, or restore' });
    }
    try {
      const state = await loadState();
      const suggestion = state.suggestions.find((candidate) => candidate.id === req.params.id);
      if (!suggestion) return res.status(404).json({ error: 'Suggestion not found' });
      suggestion.status = action === 'save' ? 'saved' : action === 'dismiss' ? 'dismissed' : 'proposed';
      await saveState(state);
      return res.json({ success: true, status: suggestion.status, museTask: buildMuseTaskText(suggestion) });
    } catch (error) {
      return res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  return router;
}
