import { useState, type ReactNode } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import { CostAndMonitoring, SingleCallLauncher, AutomationLauncher, UpcomingAppointments } from './SalesOpsPanel.js';
import { SalesFloor } from './SalesFloor.js';
import { LeadCampaignsSection } from './CampaignsPanel.js';
import { EmailCampaignsPanel } from './EmailCampaignsPanel.js';
import { SmsPanel } from './SmsPanel.js';
import { CallBridgePanel } from './CallBridgePanel.js';
import { CallLogPanel } from './CallLogPanel.js';
import { LineLampsPanel } from './LineLampsPanel.js';
import { Activity, PhoneCall, MessageSquare, Mail, Zap, Crosshair } from 'lucide-react';
import { PanelErrorBoundary } from './PanelErrorBoundary.js';

// ─── Sales Operations — the one-stop shop ──────────────────────────────────
//
// Every outbound/inbound channel (calls, SMS, email) plus the levers that run
// them (manual one-off, campaign, full autonomy) live under this single nav
// destination, sub-divided by an in-page tab strip rather than scattered
// across separate top-level pages. Overview (live monitoring) is the default
// tab — the point of a "one-stop shop" is that oversight is the FIRST thing
// you see, not something you have to navigate to find.
//
// Each sub-tab is composed from a component that already existed elsewhere
// (SalesOpsPanel.tsx, CampaignsPanel.tsx, EmailCampaignsPanel.tsx) or, for
// SMS, was built fresh alongside this consolidation. Nothing here duplicates
// logic; this file is purely the tab shell + wiring.

type SubTab = 'overview' | 'calls' | 'sms' | 'email' | 'automation' | 'lead-campaigns';

const TABS: Array<{ id: SubTab; label: string; icon: ReactNode }> = [
  { id: 'overview', label: 'Overview', icon: <Activity size={14} /> },
  { id: 'calls', label: 'Calls', icon: <PhoneCall size={14} /> },
  { id: 'sms', label: 'SMS', icon: <MessageSquare size={14} /> },
  { id: 'email', label: 'Email', icon: <Mail size={14} /> },
  { id: 'automation', label: 'Automation', icon: <Zap size={14} /> },
  { id: 'lead-campaigns', label: 'Lead Campaigns', icon: <Crosshair size={14} /> },
];

/** The in-page tab strip. Plain buttons with exact-text labels — the mobile
 *  overflow guard clicks these the same way it clicks top-level nav items. */
function TabStrip({ active, onChange }: { active: SubTab; onChange: (tab: SubTab) => void }) {
  return (
    <div
      style={{
        display: 'flex',
        gap: 4,
        flexWrap: 'wrap',
        padding: 4,
        borderRadius: 8,
        background: 'var(--color-apex-card)',
        border: '1px solid var(--color-apex-line)',
      }}
    >
      {TABS.map((tab) => {
        const isActive = active === tab.id;
        return (
          <button
            key={tab.id}
            onClick={() => onChange(tab.id)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '7px 12px',
              borderRadius: 6,
              border: 'none',
              cursor: 'pointer',
              background: isActive ? 'var(--color-apex-brass)' : 'transparent',
              color: isActive ? '#14120f' : 'var(--color-apex-muted)',
              fontFamily: 'var(--font-sans)',
              fontSize: 12.5,
              fontWeight: isActive ? 700 : 500,
              whiteSpace: 'nowrap',
              transition: 'background 0.12s, color 0.12s',
            }}
          >
            {tab.icon}
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}

/** Chicago calendar date (YYYY-MM-DD) shifted by whole days. Date-only
 *  bounds are Chicago days on the server and `to` is inclusive of that day,
 *  so each card asks for exactly its own period. */
function chicagoDate(offsetDays: number, from?: { year: number; month: number; day: number }): string {
  const base = from ?? (() => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const read = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    return { year: read('year'), month: read('month'), day: read('day') };
  })();
  const shifted = new Date(Date.UTC(base.year, base.month - 1, base.day + offsetDays));
  return shifted.toISOString().slice(0, 10);
}

function productionCardRanges(): Array<{ id: string; title: string; granularity: 'day' | 'week' | 'month'; from: string; to: string }> {
  const today = chicagoDate(0);
  const [year, month, day] = today.split('-').map(Number);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const mondayOffset = -((weekday + 6) % 7);
  const monthStart = { year, month, day: 1 };
  const nextMonthStart = month === 12 ? { year: year + 1, month: 1, day: 1 } : { year, month: month + 1, day: 1 };
  return [
    { id: 'today', title: 'Production today', granularity: 'day', from: today, to: today },
    { id: 'week', title: 'Production this week', granularity: 'week', from: chicagoDate(mondayOffset), to: chicagoDate(mondayOffset + 6) },
    { id: 'month', title: 'Production this month', granularity: 'month', from: chicagoDate(0, monthStart), to: chicagoDate(-1, nextMonthStart) },
  ];
}

/** Today/week/month call production from call_outcomes (Chicago periods). */
function ProductionSummaryCards() {
  const ranges = productionCardRanges();
  const queries = useQueries({
    queries: ranges.map((range) => ({
      queryKey: ['crm-report-production-card', range.id, range.from, range.to],
      queryFn: () =>
        api.crm.reporting.production({
          granularity: range.granularity,
          groupBy: 'none',
          from: range.from,
          to: range.to,
        }),
      refetchInterval: 30000,
    })),
  });
  return (
    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', minWidth: 0 }}>
      {ranges.map((range, index) => {
        const query = queries[index];
        const totals = query.data?.totals;
        return (
          <div
            key={range.id}
            className="glass-card"
            style={{ flex: '1 1 220px', minWidth: 0, padding: 16, display: 'flex', flexDirection: 'column', gap: 6 }}
          >
            <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>
              {range.title} · {range.from === range.to ? range.from : `${range.from} → ${range.to}`}
            </div>
            {query.isLoading && <div style={{ fontSize: 13, color: 'var(--color-apex-muted)' }}>Loading…</div>}
            {query.isError && <div style={{ fontSize: 13, color: 'var(--color-apex-red)' }}>Production unavailable</div>}
            {totals && (
              <>
                <div style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.15 }}>
                  {totals.calls.toLocaleString('en-US')} calls
                </div>
                <div style={{ fontSize: 13, color: 'var(--color-apex-muted)', overflowWrap: 'anywhere' }}>
                  {totals.contactsReached} reached · {totals.connected} connected · {totals.demos} demos ·{' '}
                  {totals.callbacks} callbacks
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Load and compose the single Sales Operations destination: live monitoring
 *  always fetched (the Overview tab needs it, and the header strip could grow
 *  a persistent summary later), sub-tabs for every channel and lever. */
export function SalesOperationsPanel() {
  const [tab, setTab] = useState<SubTab>('overview');

  const { data: overview, isLoading, isError, error } = useQuery({
    queryKey: ['sales-ops-overview'],
    queryFn: () => api.salesOps.overview(),
    refetchInterval: 8000,
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, paddingBottom: 24, minWidth: 0, overflowWrap: 'anywhere' }}>
      <TabStrip active={tab} onChange={setTab} />

      {/* Only Overview and Automation actually need the overview query — SMS,
          Email, Calls, and Lead Campaigns fetch their own data and must stay
          usable even while that one query is slow or erroring. */}
      {(tab === 'overview' || tab === 'automation') && isLoading && (
        <div className="glass-card" style={{ padding: 24, color: 'var(--color-apex-muted)', fontSize: 13 }}>
          Loading…
        </div>
      )}

      {(tab === 'overview' || tab === 'automation') && isError && (
        <div
          className="glass-card"
          style={{ padding: 24, color: 'var(--color-apex-red)', fontSize: 13, fontFamily: 'var(--font-mono)' }}
        >
          Failed to load: {error instanceof Error ? error.message : String(error)}
        </div>
      )}

      {(tab === 'overview' || tab === 'calls') && <LineLampsPanel />}
      {tab === 'overview' && (
        <PanelErrorBoundary name="Sales floor">
          <SalesFloor />
        </PanelErrorBoundary>
      )}
      {tab === 'overview' && overview && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <ProductionSummaryCards />
          <UpcomingAppointments />
          <CostAndMonitoring data={overview} />
        </div>
      )}
      {tab === 'calls' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* The newer, more capable option first: you talk to the customer
              directly and can bring the AI in live. SingleCallLauncher below
              is the older, entirely-AI-run call — still useful for pure
              outreach where you never intend to be on the line yourself. */}
          <CallBridgePanel />
          <SingleCallLauncher />
          <CallLogPanel />
        </div>
      )}
      {tab === 'sms' && <SmsPanel />}
      {tab === 'email' && <EmailCampaignsPanel />}
      {tab === 'automation' && overview && <AutomationLauncher overview={overview} />}
      {tab === 'lead-campaigns' && <LeadCampaignsSection />}
    </div>
  );
}
