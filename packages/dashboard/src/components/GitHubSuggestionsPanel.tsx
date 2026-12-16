import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bookmark, Copy, Github, RefreshCw, Trash2 } from 'lucide-react';
import { api, type GitHubSuggestionRow } from '../lib/api.js';

// Owner-only GitHub view inside the Suggestions tab (spec 2026-12-05 §2).
// The API route is requireOwnerPrivate; private repo data never renders in
// a shared workspace. Top Opportunities first, Smaller Improvements
// collapsed, and "not analyzed" is shown as such — never as "all clear".

function SuggestionCard({ suggestion }: { suggestion: GitHubSuggestionRow }) {
  const queryClient = useQueryClient();
  const [copied, setCopied] = useState(false);
  const act = useMutation({
    mutationFn: (action: 'save' | 'dismiss') => api.suggestions.githubSuggestionAction(suggestion.id, action),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['github-suggestions'] }),
  });
  return (
    <article style={{ background: 'var(--color-apex-card)', border: '1px solid rgba(244, 241, 234, 0.148)', borderRadius: 12, padding: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ color: 'var(--color-apex-muted)', fontSize: 10 }}>
        {suggestion.repoFullName}{suggestion.repoIsPrivate ? ' · private' : ''}
        {suggestion.reviewedAt ? ` · reviewed ${new Date(suggestion.reviewedAt).toLocaleString()}` : ''}
      </div>
      <div style={{ color: 'var(--color-apex-text)', fontSize: 14, fontWeight: 700 }}>{suggestion.change}</div>
      <p style={{ margin: 0, color: 'var(--color-apex-muted)', fontSize: 12, lineHeight: 1.55 }}>{suggestion.whyItMatters}</p>
      <p style={{ margin: 0, color: 'var(--color-apex-muted)', fontSize: 12, lineHeight: 1.55 }}>
        <strong>First step:</strong> {suggestion.firstStep}
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 10, color: 'var(--color-apex-muted)' }}>
        <span>{suggestion.effort} effort</span>
        <span>{Math.round(suggestion.confidence * 100)}% confidence</span>
        {suggestion.evidence.map((link) => (
          <a key={link.url} href={link.url} target="_blank" rel="noreferrer" style={{ color: 'var(--color-apex-cyan)' }}>
            {link.label}
          </a>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 'auto' }}>
        <button onClick={() => act.mutate('save')} disabled={act.isPending || suggestion.status === 'saved'} style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '8px 11px', borderRadius: 8, border: '1px solid rgba(244, 241, 234, 0.212)', background: 'transparent', color: 'var(--color-apex-text)', cursor: 'pointer', fontSize: 11, minHeight: 38 }}>
          <Bookmark size={13} /> {suggestion.status === 'saved' ? 'Saved' : 'Save'}
        </button>
        <button onClick={() => act.mutate('dismiss')} disabled={act.isPending} style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '8px 11px', borderRadius: 8, border: '1px solid rgba(244, 241, 234, 0.148)', background: 'transparent', color: 'var(--color-apex-muted)', cursor: 'pointer', fontSize: 11, minHeight: 38 }}>
          <Trash2 size={13} /> Dismiss
        </button>
        <button
          onClick={async () => {
            if (suggestion.museTask) await navigator.clipboard.writeText(suggestion.museTask);
            setCopied(true);
          }}
          style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '8px 11px', borderRadius: 8, border: '1px solid rgba(244, 241, 234, 0.148)', background: 'transparent', color: 'var(--color-apex-muted)', cursor: 'pointer', fontSize: 11, minHeight: 38 }}
        >
          <Copy size={13} /> {copied ? 'Copied' : 'Copy Muse task'}
        </button>
      </div>
      {act.error && <div style={{ color: 'var(--color-apex-red)', fontSize: 10 }}>{act.error.message}</div>}
    </article>
  );
}

export function GitHubSuggestionsPanel() {
  const queryClient = useQueryClient();
  const [repoFilter, setRepoFilter] = useState('');
  const { data, error, isLoading } = useQuery({
    queryKey: ['github-suggestions', repoFilter],
    queryFn: () => api.suggestions.github(repoFilter || undefined),
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['github-suggestions'] });
  const review = useMutation({ mutationFn: () => api.suggestions.githubReview(), onSuccess: invalidate });
  const toggleRepo = useMutation({
    mutationFn: ({ fullName, included }: { fullName: string; included: boolean }) =>
      api.suggestions.githubRepoIncluded(fullName, included),
    onSuccess: invalidate,
  });

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h3 style={{ fontSize: 15, fontWeight: 700, color: 'var(--color-apex-text)', display: 'flex', alignItems: 'center', gap: 8, margin: 0 }}>
            <Github size={18} /> GitHub — Top Opportunities
          </h3>
          <div style={{ color: 'var(--color-apex-muted)', fontSize: 11, marginTop: 4 }}>
            Owner-only · read-only analysis ·{' '}
            {data?.lastReviewAt
              ? `last review ${new Date(data.lastReviewAt).toLocaleString()}`
              : 'not analyzed yet'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 7, alignItems: 'center' }}>
          <select
            aria-label="Filter by repo"
            value={repoFilter}
            onChange={(event) => setRepoFilter(event.target.value)}
            style={{ background: 'var(--color-apex-card)', color: 'var(--color-apex-text)', border: '1px solid rgba(244, 241, 234, 0.212)', borderRadius: 8, padding: '8px 10px', fontSize: 11, minHeight: 38 }}
          >
            <option value="">All included repos</option>
            {(data?.repos ?? []).filter((repo) => repo.included).map((repo) => (
              <option key={repo.fullName} value={repo.fullName}>{repo.fullName}</option>
            ))}
          </select>
          <button onClick={() => review.mutate()} disabled={review.isPending} style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '8px 11px', borderRadius: 8, border: '1px solid rgba(90,158,174,0.25)', background: 'rgba(90,158,174,0.08)', color: 'var(--color-apex-cyan)', cursor: 'pointer', fontSize: 11, minHeight: 38 }}>
            <RefreshCw size={13} className={review.isPending ? 'animate-spin' : ''} />
            {review.isPending ? 'Reviewing…' : 'Fresh review'}
          </button>
        </div>
      </div>

      {(error || review.error) && (
        <div style={{ color: 'var(--color-apex-red)', fontSize: 11 }}>{(error ?? review.error)?.message}</div>
      )}
      {data && !data.connected && (
        <div style={{ color: 'var(--color-apex-muted)', fontSize: 11 }}>
          GitHub connection not configured on the server (APEX_GITHUB_SUGGESTIONS_TOKEN). Nothing has been analyzed.
        </div>
      )}

      {isLoading ? (
        <div style={{ color: 'var(--color-apex-muted)', fontSize: 12 }}>Loading GitHub suggestions…</div>
      ) : (data?.topOpportunities.length ?? 0) === 0 ? (
        <div style={{ color: 'var(--color-apex-muted)', fontSize: 12, background: 'var(--color-apex-card)', borderRadius: 12, padding: 16 }}>
          No top opportunities qualify right now. That means no evidence-backed card cleared the bar — not that every repo was analyzed; check the repo list below.
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 340px), 1fr))', gap: 12 }}>
          {data?.topOpportunities.map((suggestion) => <SuggestionCard key={suggestion.id} suggestion={suggestion} />)}
        </div>
      )}

      {(data?.smallerImprovements.length ?? 0) > 0 && (
        <details>
          <summary style={{ cursor: 'pointer', color: 'var(--color-apex-muted)', fontSize: 12 }}>
            Smaller Improvements ({data?.smallerImprovements.length})
          </summary>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 340px), 1fr))', gap: 12, marginTop: 10 }}>
            {data?.smallerImprovements.map((suggestion) => <SuggestionCard key={suggestion.id} suggestion={suggestion} />)}
          </div>
        </details>
      )}

      {(data?.repos.length ?? 0) > 0 && (
        <details>
          <summary style={{ cursor: 'pointer', color: 'var(--color-apex-muted)', fontSize: 12 }}>
            Repos ({data?.repos.length} accessible · {data?.repos.filter((repo) => repo.included).length} included in review)
          </summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
            {data?.repos.map((repo) => (
              <label key={repo.fullName} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 11, color: 'var(--color-apex-muted)' }}>
                <input
                  type="checkbox"
                  checked={repo.included}
                  onChange={(event) => toggleRepo.mutate({ fullName: repo.fullName, included: event.target.checked })}
                />
                <a href={repo.htmlUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--color-apex-text)' }}>{repo.fullName}</a>
                <span>{repo.isPrivate ? 'private' : 'public'} · default {repo.defaultBranch}</span>
                <span>
                  {repo.reviewedAt
                    ? `reviewed ${new Date(repo.reviewedAt).toLocaleString()} · ${repo.openPullRequestCount ?? 0} open PRs checked`
                    : 'not analyzed'}
                </span>
              </label>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
