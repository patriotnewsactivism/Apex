// Owner-only GitHub Suggestions: pure ranking + evidence-gate logic.
//
// Contract (spec 2026-12-05 §2):
// - Analysis is read-only. Nothing here commits, opens issues, or deploys.
// - A feature is never called "missing" unless the default branch AND the
//   relevant open PRs were checked. Gap claims without that check are
//   dropped, not downgraded.
// - Every card carries evidence links; a card without evidence never ranks.
// - Top Opportunities is earned, not filled: cards below the impact /
//   evidence bar go to Smaller Improvements (collapsed in the UI), and an
//   empty Top section stays empty.
// - Revenue is never stated as fact here; `whyItMatters` is qualitative.

export type GitHubSuggestionEffort = 'small' | 'medium' | 'large';
export type GitHubSuggestionStatus = 'proposed' | 'saved' | 'dismissed';
export type GitHubSuggestionKind =
  | 'launch_blocker'
  | 'core_improvement'
  | 'differentiator'
  | 'revenue_path'
  | 'cleanup'
  | 'polish';

export interface GitHubEvidenceLink {
  label: string;
  url: string;
}

export interface GitHubRepoReview {
  /** "owner/name" */
  fullName: string;
  htmlUrl: string;
  isPrivate: boolean;
  defaultBranch: string;
  /** Owner include/exclude for ongoing review. Excluded repos are listed
   *  but never analyzed and never contribute cards. */
  included: boolean;
  /** ISO timestamp of the last completed read-only review, null = never.
   *  "Not analyzed" must never render as "nothing to improve". */
  reviewedAt: string | null;
  openPullRequestsChecked: boolean;
  openPullRequestCount: number | null;
  defaultBranchChecked: boolean;
}

export interface GitHubSuggestion {
  id: string;
  repoFullName: string;
  repoIsPrivate: boolean;
  title: string;
  /** Specific proposed change. */
  change: string;
  whyItMatters: string;
  firstStep: string;
  effort: GitHubSuggestionEffort;
  /** 0..1 */
  confidence: number;
  /** 0..100 expected user/business impact. */
  impactScore: number;
  /** 0..100 strength of supporting evidence. */
  evidenceScore: number;
  /** 0..100 how ready this is to start (spec clarity, no blockers). */
  readinessScore: number;
  kind: GitHubSuggestionKind;
  /** True when the card asserts a feature/gap is absent today. Such cards
   *  require the default-branch + open-PR check (see evidence gate). */
  claimsMissingFeature: boolean;
  evidence: GitHubEvidenceLink[];
  status: GitHubSuggestionStatus;
  /** Review provenance copied onto the card so the UI can show it. */
  defaultBranchChecked: boolean;
  openPullRequestsChecked: boolean;
  reviewedAt: string | null;
}

export interface RankedGitHubSuggestions {
  top: GitHubSuggestion[];
  smaller: GitHubSuggestion[];
  /** Cards removed by the evidence gate, with the reason. Surfaced in
   *  diagnostics/tests; never rendered as recommendations. */
  rejected: Array<{ id: string; reason: string }>;
}

export const TOP_OPPORTUNITY_MIN_IMPACT = 60;
export const TOP_OPPORTUNITY_MIN_EVIDENCE = 50;
export const TOP_OPPORTUNITY_MAX = 7;

const EFFORT_RANK: Record<GitHubSuggestionEffort, number> = {
  small: 0,
  medium: 1,
  large: 2,
};

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

/** Evidence gate. Returns a rejection reason, or null when the card may rank. */
export function gitHubSuggestionRejectionReason(
  suggestion: GitHubSuggestion,
): string | null {
  if (!suggestion.evidence.some((link) => /^https:\/\/github\.com\//.test(link.url))) {
    return 'no GitHub evidence link';
  }
  if (!suggestion.firstStep.trim()) return 'no concrete first step';
  if (suggestion.claimsMissingFeature) {
    if (!suggestion.defaultBranchChecked) {
      return 'gap claim without default-branch check';
    }
    if (!suggestion.openPullRequestsChecked) {
      return 'gap claim without open-PR check';
    }
  }
  return null;
}

/**
 * Rank by expected impact + evidence first, then effort and readiness.
 * Dismissed cards and cards from excluded repos never rank.
 */
export function rankGitHubSuggestions(
  suggestions: GitHubSuggestion[],
  repos: GitHubRepoReview[],
  options: { repoFilter?: string | null } = {},
): RankedGitHubSuggestions {
  const included = new Map(repos.map((repo) => [repo.fullName, repo.included]));
  const rejected: RankedGitHubSuggestions['rejected'] = [];
  const eligible: GitHubSuggestion[] = [];

  for (const suggestion of suggestions) {
    if (suggestion.status === 'dismissed') continue;
    if (options.repoFilter && suggestion.repoFullName !== options.repoFilter) continue;
    // Unknown repo = not in the owner's reviewed set; never surface it.
    if (included.get(suggestion.repoFullName) !== true) continue;
    const reason = gitHubSuggestionRejectionReason(suggestion);
    if (reason) {
      rejected.push({ id: suggestion.id, reason });
      continue;
    }
    eligible.push(suggestion);
  }

  const sorted = [...eligible].sort((a, b) => {
    const primary =
      clampScore(b.impactScore) + clampScore(b.evidenceScore) -
      (clampScore(a.impactScore) + clampScore(a.evidenceScore));
    if (primary !== 0) return primary;
    const effort = EFFORT_RANK[a.effort] - EFFORT_RANK[b.effort];
    if (effort !== 0) return effort;
    return clampScore(b.readinessScore) - clampScore(a.readinessScore);
  });

  const top: GitHubSuggestion[] = [];
  const smaller: GitHubSuggestion[] = [];
  for (const suggestion of sorted) {
    const qualifies =
      suggestion.kind !== 'cleanup' &&
      suggestion.kind !== 'polish' &&
      clampScore(suggestion.impactScore) >= TOP_OPPORTUNITY_MIN_IMPACT &&
      clampScore(suggestion.evidenceScore) >= TOP_OPPORTUNITY_MIN_EVIDENCE;
    if (qualifies && top.length < TOP_OPPORTUNITY_MAX) top.push(suggestion);
    else smaller.push(suggestion);
  }
  return { top, smaller, rejected };
}

/** Copyable Muse task text. Read-only analysis framing is baked in. */
export function buildMuseTaskText(suggestion: GitHubSuggestion): string {
  const evidence = suggestion.evidence
    .map((link) => `- ${link.label}: ${link.url}`)
    .join('\n');
  return [
    `Repo: ${suggestion.repoFullName}${suggestion.repoIsPrivate ? ' (private — owner-only, do not share outside the newsroom)' : ''}`,
    `Change: ${suggestion.change}`,
    `Why it matters: ${suggestion.whyItMatters}`,
    `First step: ${suggestion.firstStep}`,
    `Effort: ${suggestion.effort} · Confidence: ${Math.round(Math.max(0, Math.min(1, suggestion.confidence)) * 100)}%`,
    'Evidence:',
    evidence,
    'Before claiming anything is missing, verify the default branch and relevant open PRs. Analysis is read-only until I approve implementation; no automatic commits, issues, or deploys.',
  ].join('\n');
}
