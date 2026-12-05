import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  rankGitHubSuggestions,
  buildMuseTaskText,
  type GitHubRepoReview,
  type GitHubSuggestion,
} from '@workspace/core';
import {
  createGitHubSuggestionsRouter,
  type GitHubSuggestionsState,
} from '../routes/github-suggestions.js';

/**
 * Spec 2026-12-05 §2: owner-only GitHub Suggestions.
 * Pins: evidence gate (no missing-feature claim without default-branch +
 * open-PR check), ranking (impact+evidence, then effort/readiness), no
 * low-value fill in Top, read-only GitHub access (GET only), 429 hard
 * stop, save/dismiss persistence, and the owner-private mount.
 */

const repo = (over: Partial<GitHubRepoReview> = {}): GitHubRepoReview => ({
  fullName: 'patriotnewsactivism/buildmybot2',
  htmlUrl: 'https://github.com/patriotnewsactivism/buildmybot2',
  isPrivate: true,
  defaultBranch: 'main',
  included: true,
  reviewedAt: '2026-12-05T19:21:18Z',
  openPullRequestsChecked: true,
  openPullRequestCount: 0,
  defaultBranchChecked: true,
  ...over,
});

const card = (over: Partial<GitHubSuggestion> = {}): GitHubSuggestion => ({
  id: 'patriotnewsactivism/buildmybot2#118',
  repoFullName: 'patriotnewsactivism/buildmybot2',
  repoIsPrivate: true,
  title: 'Hard-load dumps to homepage',
  change: 'Fix open issue #118',
  whyItMatters: 'Core path broken for signed-in users.',
  firstStep: 'Reproduce on main.',
  effort: 'medium',
  confidence: 0.8,
  impactScore: 80,
  evidenceScore: 85,
  readinessScore: 70,
  kind: 'launch_blocker',
  claimsMissingFeature: false,
  evidence: [{ label: 'Issue #118', url: 'https://github.com/patriotnewsactivism/buildmybot2/issues/118' }],
  status: 'proposed',
  defaultBranchChecked: true,
  openPullRequestsChecked: true,
  reviewedAt: '2026-12-05T19:21:18Z',
  ...over,
});

describe('rankGitHubSuggestions', () => {
  it('rejects a missing-feature claim without default-branch + open-PR checks', () => {
    const ranked = rankGitHubSuggestions(
      [card({ claimsMissingFeature: true, openPullRequestsChecked: false })],
      [repo()],
    );
    expect(ranked.top).toHaveLength(0);
    expect(ranked.rejected[0].reason).toMatch(/open-PR/);
  });

  it('rejects cards without GitHub evidence or a first step', () => {
    const ranked = rankGitHubSuggestions(
      [card({ evidence: [] }), card({ id: 'x#2', firstStep: ' ' })],
      [repo()],
    );
    expect(ranked.top).toHaveLength(0);
    expect(ranked.smaller).toHaveLength(0);
    expect(ranked.rejected).toHaveLength(2);
  });

  it('does not fill Top with low-value or cleanup cards', () => {
    const ranked = rankGitHubSuggestions(
      [
        card({ id: 'a', impactScore: 30, evidenceScore: 90 }),
        card({ id: 'b', kind: 'cleanup', impactScore: 95, evidenceScore: 95 }),
      ],
      [repo()],
    );
    expect(ranked.top).toHaveLength(0);
    expect(ranked.smaller).toHaveLength(2);
  });

  it('ranks by impact+evidence, then effort, then readiness; excludes dismissed/excluded repos', () => {
    const ranked = rankGitHubSuggestions(
      [
        card({ id: 'low', impactScore: 61, evidenceScore: 51 }),
        card({ id: 'high-hard', impactScore: 90, evidenceScore: 90, effort: 'large' }),
        card({ id: 'high-easy', impactScore: 90, evidenceScore: 90, effort: 'small' }),
        card({ id: 'dismissed', status: 'dismissed', impactScore: 100, evidenceScore: 100 }),
      ],
      [repo()],
    );
    expect(ranked.top.map((s) => s.id)).toEqual(['high-easy', 'high-hard', 'low']);
    const excluded = rankGitHubSuggestions([card()], [repo({ included: false })]);
    expect(excluded.top).toHaveLength(0);
  });

  it('copyable Muse task carries evidence and read-only framing, no revenue claim', () => {
    const text = buildMuseTaskText(card());
    expect(text).toContain('issues/118');
    expect(text).toContain('read-only');
    expect(text).not.toMatch(/\$\d/);
  });
});

describe('github suggestions router', () => {
  let server: http.Server;
  let base = '';
  let state: GitHubSuggestionsState = { repos: [], suggestions: [], lastReviewAt: null };
  const methods: string[] = [];
  let rateLimited = false;

  const fetchFn = (async (url: string, init?: RequestInit) => {
    methods.push(init?.method ?? 'GET');
    if (rateLimited) return new Response('rate limited', { status: 429 });
    const path = new URL(url).pathname + new URL(url).search;
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path.startsWith('/user/repos')) {
      return json([
        { full_name: 'patriotnewsactivism/Apex', html_url: 'https://github.com/patriotnewsactivism/Apex', private: false, default_branch: 'main' },
        { full_name: 'patriotnewsactivism/ChatScream', html_url: 'https://github.com/patriotnewsactivism/ChatScream', private: false, default_branch: 'main' },
        { full_name: 'patriotnewsactivism/buildmybot2', html_url: 'https://github.com/patriotnewsactivism/buildmybot2', private: true, default_branch: 'main' },
        { full_name: 'patriotnewsactivism/other', html_url: 'https://github.com/patriotnewsactivism/other', private: true, default_branch: 'main' },
      ]);
    }
    if (path.includes('/pulls')) return json([]);
    if (path.includes('/repos/patriotnewsactivism/buildmybot2/issues')) {
      return json([{
        number: 118,
        title: 'Smoke: Hard-load of /app dumps to public homepage',
        html_url: 'https://github.com/patriotnewsactivism/buildmybot2/issues/118',
        labels: [{ name: 'bug' }, { name: 'priority:2' }],
      }]);
    }
    if (path.includes('/issues')) return json([]);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/suggestions/github', createGitHubSuggestionsRouter({
      fetchFn,
      token: 'test-token',
      loadState: async () => structuredClone(state),
      saveState: async (next) => { state = structuredClone(next); },
      now: () => new Date('2026-12-05T19:21:18Z'),
    }));
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => server.close());

  it('fresh review is read-only, checks default branch + open PRs, seeds only the 3 spec repos', async () => {
    const res = await fetch(`${base}/api/suggestions/github/review`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(methods.every((m) => m === 'GET')).toBe(true);
    expect(body.repos).toHaveLength(4);
    expect(body.repos.filter((r: any) => r.included).map((r: any) => r.fullName)).toEqual([
      'patriotnewsactivism/Apex',
      'patriotnewsactivism/ChatScream',
      'patriotnewsactivism/buildmybot2',
    ]);
    const buildmybot = body.repos.find((r: any) => r.fullName.endsWith('buildmybot2'));
    expect(buildmybot.isPrivate).toBe(true);
    expect(buildmybot.defaultBranchChecked).toBe(true);
    expect(buildmybot.openPullRequestsChecked).toBe(true);
    expect(buildmybot.reviewedAt).toBe('2026-12-05T19:21:18.000Z');
    // ChatScream: no evidence-backed card generated (Facebook flow exists on
    // main per the 2026-12-05 evidence check) — nothing invented.
    expect(body.topOpportunities.map((s: any) => s.repoFullName)).toEqual(['patriotnewsactivism/buildmybot2']);
    expect(body.topOpportunities[0].evidence[0].url).toContain('/issues/118');
  });

  it('save/dismiss persist and dismissed cards stop ranking', async () => {
    const id = encodeURIComponent('patriotnewsactivism/buildmybot2#118');
    const save = await fetch(`${base}/api/suggestions/github/suggestions/${id}/save`, { method: 'POST' });
    expect((await save.json() as any).status).toBe('saved');
    const dismiss = await fetch(`${base}/api/suggestions/github/suggestions/${id}/dismiss`, { method: 'POST' });
    expect((await dismiss.json() as any).status).toBe('dismissed');
    const view = await (await fetch(`${base}/api/suggestions/github`)).json() as any;
    expect(view.topOpportunities).toHaveLength(0);
  });

  it('429 is a hard stop with no retry', async () => {
    rateLimited = true;
    const before = methods.length;
    const res = await fetch(`${base}/api/suggestions/github/review`, { method: 'POST' });
    expect(res.status).toBe(429);
    expect(methods.length - before).toBe(1);
    rateLimited = false;
  });

  it('mount is owner-private and before the general suggestions router', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const index = readFileSync(join(here, '../index.ts'), 'utf8');
    const github = index.indexOf("app.use('/api/suggestions/github', requireOwnerPrivate");
    const general = index.indexOf("app.use('/api/suggestions', createSuggestionsRouter())");
    expect(github).toBeGreaterThan(-1);
    expect(github).toBeLessThan(general);
  });
});
