/**
 * Overhaul Phase 6: cross-module reporting + integration registry +
 * explainable automations. Read-only except automation dry-run, which
 * writes only its own run log and sends nothing.
 */
import type { CSSProperties } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';

const wrap: CSSProperties = { overflowWrap: 'anywhere', wordBreak: 'break-word', minWidth: 0, maxWidth: '100%' };
const label: CSSProperties = { fontSize: 12, color: 'var(--color-apex-muted)' };
const card: CSSProperties = { minWidth: 0, padding: 12, borderRadius: 10, background: 'var(--color-apex-card)', border: '1px solid rgba(244, 241, 234, 0.18)' };
const row: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', minWidth: 0 };

function pct(v: number | null): string {
  return v === null ? '—' : `${Math.round(v * 100)}%`;
}

function Stat({ title, value, hint }: { title: string; value: string; hint?: string }) {
  return (
    <div style={{ ...card, flex: '1 1 150px', display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={label}>{title}</span>
      <span style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.15 }}>{value}</span>
      {hint && <span style={{ ...label, ...wrap }}>{hint}</span>}
    </div>
  );
}

export function ReportingIntegrationsPanel() {
  const overview = useQuery({
    queryKey: ['reporting-integrations', 'overview'],
    queryFn: () => api.crm.reporting.crossModule(),
  });
  const registry = useQuery({
    queryKey: ['reporting-integrations', 'registry'],
    queryFn: () => api.crm.reporting.registry(),
  });
  const automations = useQuery({
    queryKey: ['reporting-integrations', 'automations'],
    queryFn: () => api.crm.reporting.automations(),
  });
  const dryRun = useMutation({
    mutationFn: (id: string) =>
      api.crm.reporting.automationDryRun(id, [
        { consent: 'granted', suppressed: false, replied: false },
        { consent: 'denied', suppressed: true, replied: true },
      ]),
  });

  const o = overview.data;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
      <div>
        <h3 style={{ margin: '0 0 4px' }}>Cross-module reporting</h3>
        <span style={label}>
          Lead → qualified → deal → won, Newsroom and webinar engagement, agent burn.
          Sent and received are counted separately, never netted.
        </span>
      </div>
      {overview.isLoading && <span style={label}>Loading…</span>}
      {overview.isError && <span style={label}>Could not load cross-module report.</span>}
      {o && (
        <>
          <div style={row}>
            <Stat title="Leads" value={String(o.funnel.leads)} hint={`${o.funnel.qualified} qualified`} />
            <Stat title="Deals" value={String(o.funnel.deals)} hint={`${o.funnel.won} won · $${Math.round(o.funnel.wonUsd).toLocaleString()}`} />
            <Stat title="Lead → won" value={pct(o.funnel.leadToWon)} />
            <Stat title="Sent / received" value={`${o.campaign.sent} / ${o.campaign.received}`} hint={`${o.campaign.opens} opens · ${o.campaign.clicks} clicks`} />
            <Stat title="Newsroom reply rate" value={pct(o.newsroom.replyRate)} hint={`${o.newsroom.enrollments} enrollments`} />
            <Stat title="Webinar conversion" value={pct(o.webinar.conversionRate)} hint={`${o.webinar.attendees} attendees`} />
            <Stat title="Agent outputs" value={String(o.agents.totalOutputs)} hint={`paid burn $${o.agents.totalPaidBurnUsd}`} />
            <Stat title="Cost / outcome" value={o.agents.costPerOutcomeUsd === null ? '—' : `$${o.agents.costPerOutcomeUsd}`} hint="null on free burn" />
            <Stat title="Open deals" value={String(o.velocity.openDeals)} hint={`${o.velocity.staleDeals} stale`} />
          </div>
          <a href="/api/reporting-integrations/export.csv" style={{ ...label, textDecoration: 'underline' }}>
            Download CSV export
          </a>
        </>
      )}

      <div>
        <h3 style={{ margin: '0 0 8px' }}>Integration registry</h3>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {(registry.data?.integrations ?? []).map((r) => (
            <div key={r.id} style={{ ...row, justifyContent: 'space-between' }}>
              <span style={{ ...wrap, fontWeight: 600 }}>{r.label}</span>
              <span style={label}>{r.state} · {r.detail}</span>
            </div>
          ))}
          {registry.isLoading && <span style={label}>Loading…</span>}
        </div>
      </div>

      <div>
        <h3 style={{ margin: '0 0 8px' }}>Explainable automations</h3>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {(automations.data?.automations ?? []).map((a) => (
            <div key={a.id} style={card}>
              <div style={{ ...row, justifyContent: 'space-between' }}>
                <span style={{ ...wrap, fontWeight: 600 }}>{a.name}</span>
                <span style={label}>{a.status}</span>
              </div>
              <div style={{ ...label, ...wrap }}>Trigger: {a.trigger}</div>
              <div style={{ ...label, ...wrap }}>
                Conditions: {a.conditions.map((c) => `${c.field} ${c.op} ${JSON.stringify(c.value ?? '')}`).join(' · ') || 'none'}
              </div>
              <div style={{ ...label, ...wrap }}>Actions: {a.actions.join(' → ') || 'none'}</div>
              <div style={{ ...label, ...wrap }}>
                Last run: {a.lastRunAt ?? 'never'}{a.lastRunOutcome ? ` · ${a.lastRunOutcome}` : ''}
              </div>
              <button
                type="button"
                onClick={() => dryRun.mutate(a.id)}
                style={{ marginTop: 8, padding: '6px 10px', borderRadius: 6, cursor: 'pointer' }}
              >
                Dry-run (sends nothing)
              </button>
            </div>
          ))}
          {automations.data && automations.data.automations.length === 0 && (
            <span style={label}>No automations defined yet.</span>
          )}
          {dryRun.data && (
            <span style={label}>
              Dry-run: {dryRun.data.matched}/{dryRun.data.total} matched. {dryRun.data.note}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
