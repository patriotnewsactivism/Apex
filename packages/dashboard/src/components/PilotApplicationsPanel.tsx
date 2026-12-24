import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type PilotApplication, type PilotApplicationStatus } from '../lib/api.js';

// Pilot applications from the apexwork.org "Apply for the 30-day pilot" form.
// The public form only records the application; this panel is where the
// operator sees and triages it. Changing a status here sends nothing to the
// applicant: any reply is written and sent by the operator. With
// APEX_PILOT_PAYMENT_LINK set on the server, each application also offers
// "Copy payment link" (the Stripe link with the applicant's email prefilled),
// which the operator sends themselves after the fit call.

const STATUSES: PilotApplicationStatus[] = ['new', 'reviewing', 'contacted', 'accepted', 'declined'];

const STATUS_COLOR: Record<string, string> = {
  new: 'var(--color-apex-gold, #c9a86a)',
  reviewing: 'var(--color-apex-text, #e7e9ee)',
  contacted: 'var(--color-apex-text, #e7e9ee)',
  accepted: 'var(--color-apex-green, #79b98b)',
  declined: 'var(--color-apex-muted, #939aa8)',
};

function when(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function PilotApplicationsPanel() {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [shownLink, setShownLink] = useState<string | null>(null);
  const apps = useQuery({
    queryKey: ['pilot-applications'],
    queryFn: () => api.pilot.applications(),
    refetchInterval: 60_000,
  });

  const all = apps.data?.applications ?? [];
  const open = all.filter((a) => a.status !== 'accepted' && a.status !== 'declined');
  const shown = filter === 'open' ? open : all;
  const newCount = all.filter((a) => a.status === 'new').length;

  async function setStatus(app: PilotApplication, status: PilotApplicationStatus) {
    setError(null);
    try {
      await api.pilot.setStatus(app.id, status);
      await queryClient.invalidateQueries({ queryKey: ['pilot-applications'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the application');
    }
  }

  async function copyPaymentLink(app: PilotApplication) {
    if (!app.payment_link) return;
    setError(null);
    try {
      await navigator.clipboard.writeText(app.payment_link);
      setCopied(app.id);
      setShownLink(null);
      window.setTimeout(() => setCopied((current) => (current === app.id ? null : current)), 2500);
    } catch {
      // Clipboard can be blocked (http, older browsers): show the link to copy by hand.
      setShownLink(app.id);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width: '100%', maxWidth: '100%', minWidth: 0 }}>
      <section className="glass-card" style={{ padding: 16, minWidth: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div>
            <div style={{ fontSize: 13, color: 'var(--color-apex-muted)' }}>apexwork.org</div>
            <h2 style={{ margin: '4px 0 0', fontSize: 18 }}>
              Pilot applications {newCount > 0 && <span data-testid="pilot-new-count">· {newCount} new</span>}
            </h2>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {(['open', 'all'] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
                style={{ opacity: filter === value ? 1 : 0.6, background: 'transparent', color: 'inherit', border: '1px solid var(--color-apex-border, #2b303a)', borderRadius: 7, padding: '6px 10px', cursor: 'pointer' }}
              >
                {value === 'open' ? `Open (${open.length})` : `All (${all.length})`}
              </button>
            ))}
          </div>
        </div>
        <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--color-apex-muted)' }}>
          Changing a status only updates this list. Nothing is sent to the applicant.
        </p>
        {error && <p style={{ color: 'var(--color-apex-red)', marginBottom: 0 }}>{error}</p>}
        {apps.isLoading && <p style={{ color: 'var(--color-apex-muted)' }}>Loading…</p>}
        {apps.isError && <p style={{ color: 'var(--color-apex-red)' }}>Could not load applications.</p>}
        {!apps.isLoading && !apps.isError && shown.length === 0 && (
          <p style={{ color: 'var(--color-apex-muted)' }}>No {filter === 'open' ? 'open ' : ''}applications yet.</p>
        )}
      </section>

      {shown.map((app) => (
        <article key={app.id} className="glass-card" style={{ padding: 16, minWidth: 0, display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <strong style={{ overflowWrap: 'anywhere' }}>{app.email}</strong>
            <span style={{ fontSize: 13, color: 'var(--color-apex-muted)' }}>{when(app.created_at)}</span>
          </div>
          <dl style={{ margin: 0, display: 'grid', gap: 6, fontSize: 14 }}>
            <div><dt style={{ color: 'var(--color-apex-muted)', fontSize: 12 }}>Sells</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{app.sell}</dd></div>
            <div><dt style={{ color: 'var(--color-apex-muted)', fontSize: 12 }}>Wants to reach</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{app.reach}</dd></div>
            <div><dt style={{ color: 'var(--color-apex-muted)', fontSize: 12 }}>Qualified meeting</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{app.qualified}</dd></div>
          </dl>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
            <span style={{ color: STATUS_COLOR[app.status] ?? 'inherit' }}>Status</span>
            <select
              value={app.status}
              onChange={(event) => void setStatus(app, event.target.value as PilotApplicationStatus)}
              aria-label={`Status for ${app.email}`}
            >
              {STATUSES.map((status) => (
                <option key={status} value={status}>{status}</option>
              ))}
            </select>
          </label>
          {app.payment_link && app.status !== 'declined' && (
            <div style={{ display: 'grid', gap: 6, fontSize: 13 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => void copyPaymentLink(app)}
                  style={{ background: 'transparent', color: 'inherit', border: '1px solid var(--color-apex-border, #2b303a)', borderRadius: 7, padding: '6px 10px', cursor: 'pointer' }}
                >
                  {copied === app.id ? 'Copied' : 'Copy payment link'}
                </button>
                <span style={{ color: 'var(--color-apex-muted)' }}>
                  Stripe link with this email filled in. You send it; nothing goes out from here.
                </span>
              </div>
              {shownLink === app.id && (
                <input
                  readOnly
                  value={app.payment_link}
                  aria-label={`Payment link for ${app.email}`}
                  onFocus={(event) => event.currentTarget.select()}
                  style={{ width: '100%', minWidth: 0, boxSizing: 'border-box' }}
                />
              )}
            </div>
          )}
        </article>
      ))}
    </div>
  );
}
