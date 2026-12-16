import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  CircleDollarSign,
  Database,
  Flame,
  Gauge,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';
import { api } from '../lib/api.js';

function money(value: number | null, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toLocaleString(undefined, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: Math.max(digits, 4),
  });
}

function pct(value: number): string {
  if (!Number.isFinite(value)) return '0%';
  return `${Math.max(0, value).toFixed(value >= 10 ? 0 : 1)}%`;
}

function stateLabel(state: string): string {
  if (state === 'daily_cap') return 'DAILY CAP';
  if (state === 'paced') return 'PACING';
  if (state === 'disabled') return 'PAID OFF';
  return 'AVAILABLE';
}

function MetricCard({
  label,
  value,
  detail,
  icon,
}: {
  label: string;
  value: string;
  detail: string;
  icon: ReactNode;
}) {
  return (
    <div className="glass-card" style={{ padding: 14, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div className="apex-eyebrow">{label}</div>
        <div style={{ color: 'var(--color-apex-brass-ink)', opacity: 0.9 }}>{icon}</div>
      </div>
      <div
        className="apex-display"
        style={{
          fontSize: 24,
          lineHeight: 1.1,
          marginTop: 9,
          color: 'var(--color-apex-text)',
          overflowWrap: 'anywhere',
        }}
      >
        {value}
      </div>
      <div
        style={{
          marginTop: 7,
          fontFamily: 'var(--font-mono)',
          fontSize: 8,
          lineHeight: 1.45,
          color: 'var(--color-apex-muted)',
        }}
      >
        {detail}
      </div>
    </div>
  );
}

export function SpendBurnPanel() {
  const {
    data,
    isLoading,
    isFetching,
    error,
    refetch,
    dataUpdatedAt,
  } = useQuery({
    queryKey: ['spend', 'live'],
    queryFn: () => api.spend.live(),
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: 'always',
    staleTime: 0,
  });

  if (isLoading && !data) {
    return <div className="glass-card apex-eyebrow" style={{ padding: 28 }}>Loading spend telemetry…</div>;
  }

  if (error || !data) {
    return (
      <div className="glass-card" style={{ padding: 18 }}>
        <div className="apex-display" style={{ fontSize: 14, color: 'var(--color-apex-red)' }}>
          Spend telemetry unavailable
        </div>
        <div style={{ marginTop: 7, color: 'var(--color-apex-muted)', fontFamily: 'var(--font-mono)', fontSize: 9 }}>
          {error instanceof Error ? error.message : 'No spend snapshot returned.'}
        </div>
        <button
          type="button"
          onClick={() => void refetch()}
          style={{
            marginTop: 12,
            padding: '7px 10px',
            borderRadius: 5,
            border: '1px solid var(--color-apex-line)',
            background: 'rgba(244, 241, 234, 0.068)',
            color: 'var(--color-apex-text)',
            cursor: 'pointer',
            fontFamily: 'var(--font-mono)',
            fontSize: 9,
          }}
        >
          Retry
        </button>
      </div>
    );
  }

  const capPct = Math.min(100, Math.max(0, data.utilizationPct));
  const requestPct = Math.min(100, Math.max(0, data.requests.utilizationPct));
  const requestProjectedOver = data.requests.projectedDaily != null && data.requests.projectedDaily > data.requests.cap;
  const emergencyPct = data.requests.emergencyCap > 0
    ? Math.min(100, (data.requests.allProviderUsed / data.requests.emergencyCap) * 100)
    : 0;
  const providerMax = Math.max(0.0001, ...data.providers.map((p) => p.spentUsd));

  return (
    <div style={{ maxWidth: 1200, margin: '0 auto' }}>
      {data.efficiency && (
        <div className="glass-card" style={{ padding: 16, marginBottom: 14 }}>
          <div className="apex-display" style={{ fontSize: 15, color: 'var(--color-apex-text)' }}>
            Workforce efficiency
          </div>
          <div className="apex-eyebrow" style={{ marginTop: 4, marginBottom: 10 }}>
            Finished assignments and what each one cost · since{' '}
            {new Date(data.efficiency.since).toLocaleTimeString('en-US', { timeZone: 'America/Chicago' })}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 22, fontFamily: 'var(--font-mono)', fontSize: 13 }}>
            <div>
              <div style={{ color: 'var(--color-apex-muted)', fontSize: 9 }}>COMPLETED TASKS</div>
              {data.efficiency.completedTasks.toLocaleString()}
            </div>
            <div>
              <div style={{ color: 'var(--color-apex-muted)', fontSize: 9 }}>TASKS / HOUR</div>
              {data.efficiency.tasksPerHour ?? '—'}
            </div>
            <div>
              <div style={{ color: 'var(--color-apex-muted)', fontSize: 9 }}>REQUESTS / COMPLETED TASK</div>
              {data.efficiency.requestsPerCompletedTask ?? '—'}
            </div>
            <div>
              <div style={{ color: 'var(--color-apex-muted)', fontSize: 9 }}>COST / COMPLETED TASK</div>
              {data.efficiency.costPerCompletedTaskUsd == null
                ? '—'
                : `$${data.efficiency.costPerCompletedTaskUsd.toFixed(6)}`}
            </div>
            <div>
              <div style={{ color: 'var(--color-apex-muted)', fontSize: 9 }}>RESTED PROVIDERS</div>
              {data.efficiency.restedProviders.length}
            </div>
            {data.qwenFallback && (
              <div>
                <div style={{ color: 'var(--color-apex-muted)', fontSize: 9 }}>QWEN PAID FALLBACK</div>
                <span style={{ color: data.qwenFallback.alert ? 'var(--color-apex-orange)' : undefined }}>
                  {(data.qwenFallback.activeNow ? 'active now' : data.qwenFallback.usedToday ? 'used today' : 'idle')} ·{' '}
                  {data.qwenFallback.requestsUsed} req · ${data.qwenFallback.spentTodayUsd.toFixed(4)}
                  {data.qwenFallback.alert ? ' ⚠ over threshold' : ''}
                </span>
              </div>
            )}
          </div>
          {data.efficiency.completedTasks === 0 && (
            <div style={{ marginTop: 8, fontSize: 11, color: 'var(--color-apex-orange)' }}>
              No completed assignments yet this process — cost per completed task is undefined until one finishes.
            </div>
          )}
        </div>
      )}
      {data.capacityDiagnostics && (
        <div className="glass-card" style={{ padding: 16, marginBottom: 14 }}>
          <div className="apex-display" style={{ fontSize: 15, color: 'var(--color-apex-text)' }}>
            Why the workforce is paused
          </div>
          <div className="apex-eyebrow" style={{ marginTop: 4, marginBottom: 8 }}>
            Last block {new Date(data.capacityDiagnostics.at).toLocaleTimeString('en-US', { timeZone: 'America/Chicago' })} ·
            retries after {new Date(data.capacityDiagnostics.resumeAt).toLocaleTimeString('en-US', { timeZone: 'America/Chicago' })}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontFamily: 'var(--font-mono)', fontSize: 11 }}>
            {Array.from(new Set(data.capacityDiagnostics.blocks)).map((block, index) => (
              <div key={index} style={{ color: 'var(--color-apex-muted)' }}>
                • {block}
              </div>
            ))}
          </div>
        </div>
      )}
      <div
        className="apex-toolbar"
        style={{ marginBottom: 14, gap: 10, flexWrap: 'wrap', alignItems: 'flex-start' }}
      >
        <div style={{ minWidth: 0 }}>
          <div className="apex-display" style={{ fontSize: 18, color: 'var(--color-apex-text)' }}>
            Spend / Burn Rate
          </div>
          <div className="apex-eyebrow" style={{ marginTop: 4 }}>
            Live tracked APEX inference spend · UTC ledger day
          </div>
        </div>
        <div style={{ display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap' }}>
          <div
            style={{
              padding: '6px 8px',
              borderRadius: 5,
              border: '1px solid var(--color-apex-line)',
              color: data.state === 'available' ? 'var(--color-apex-green)' : 'var(--color-apex-orange)',
              fontFamily: 'var(--font-mono)',
              fontSize: 8,
            }}
          >
            {stateLabel(data.state)}
          </div>
          <button
            type="button"
            onClick={() => void refetch()}
            disabled={isFetching}
            title="Refresh spend now"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '7px 10px',
              borderRadius: 5,
              border: '1px solid var(--color-apex-line)',
              background: 'rgba(244, 241, 234, 0.068)',
              color: 'var(--color-apex-muted)',
              cursor: isFetching ? 'default' : 'pointer',
              fontFamily: 'var(--font-mono)',
              fontSize: 9,
            }}
          >
            <RefreshCw size={12} /> {isFetching ? 'SYNCING' : 'LIVE · 5S'}
          </button>
        </div>
      </div>

      <div className="apex-eyebrow" style={{ margin: '0 0 8px 2px' }}>
        Request burn
      </div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(155px, 1fr))',
          gap: 10,
          marginBottom: 10,
        }}
      >
        <MetricCard
          label="OpenRouter requests"
          value={data.requests.used.toLocaleString()}
          detail={`${pct(data.requests.utilizationPct)} of ${data.requests.cap.toLocaleString()} OpenRouter ceiling`}
          icon={<Activity size={16} />}
        />
        <MetricCard
          label="Projected RPD"
          value={data.requests.projectedDaily == null ? 'Warming up' : data.requests.projectedDaily.toLocaleString()}
          detail={requestProjectedOver ? 'OVER CAP — pacing will block this trajectory' : 'Projected requests for the UTC day'}
          icon={<TrendingUp size={16} />}
        />
        <MetricCard
          label="Request headroom"
          value={data.requests.remaining == null ? 'Uncapped' : data.requests.remaining.toLocaleString()}
          detail={`${data.requests.releasedSoFar.toLocaleString()} released so far by pacing`}
          icon={<Gauge size={16} />}
        />
        <MetricCard
          label="Last 60 seconds"
          value={data.requests.lastMinute.toLocaleString()}
          detail={`Short-window guard: ${data.requests.ratePerMinute.toLocaleString()}/min max`}
          icon={<Flame size={16} />}
        />
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
          gap: 10,
          marginBottom: 10,
        }}
      >
        <MetricCard
          label="All providers"
          value={data.requests.allProviderUsed.toLocaleString()}
          detail={`${pct(emergencyPct)} of ${data.requests.emergencyCap.toLocaleString()} emergency ceiling`}
          icon={<Gauge size={16} />}
        />
        {data.requests.directProviders.map((pool) => (
          <MetricCard
            key={pool.pool}
            label={`${pool.pool.toUpperCase()} BYOK`}
            value={pool.requests.toLocaleString()}
            detail={
              pool.cap > 0
                ? `${pool.remaining?.toLocaleString() ?? '0'} left · ${pool.ratePerMinute}/min max`
                : `Uncapped · ${pool.ratePerMinute}/min max`
            }
            icon={<Activity size={16} />}
          />
        ))}
      </div>

      <div className="glass-card" style={{ padding: 14, marginBottom: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}>
          <div>
            <div className="apex-eyebrow">OpenRouter ceiling utilization</div>
            <div style={{ marginTop: 4, fontFamily: 'var(--font-mono)', fontSize: 9, color: 'var(--color-apex-muted)' }}>
              {data.requests.used.toLocaleString()} / {data.requests.cap.toLocaleString()} requests
            </div>
          </div>
          <div
            className="apex-display"
            style={{
              fontSize: 15,
              color: requestProjectedOver || requestPct >= 90 ? 'var(--color-apex-red)' : 'var(--color-apex-text)',
            }}
          >
            {pct(data.requests.utilizationPct)}
          </div>
        </div>
        <div
          style={{
            height: 8,
            borderRadius: 999,
            background: 'rgba(244, 241, 234, 0.116)',
            overflow: 'hidden',
            marginTop: 11,
          }}
        >
          <div
            style={{
              width: `${requestPct}%`,
              height: '100%',
              borderRadius: 999,
              background: requestProjectedOver || requestPct >= 90 ? 'var(--color-apex-red)' : 'var(--color-apex-brass)',
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      </div>

      {data.turnEconomy && <div className="glass-card" style={{ padding: 14, marginBottom: 10 }}>
        <div className="apex-eyebrow">Turn economy · this process since {new Date(data.turnEconomy.since).toLocaleString()}</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(155px, 1fr))', gap: 10, marginTop: 10 }}>
          <MetricCard label="Successful tools / request" value={data.turnEconomy.successfulToolsPerRequest?.toFixed(2) ?? '—'}
            detail="All upstream attempts, including retries. Successful tools are not a quality score." icon={<Activity size={16} />} />
          <MetricCard label="Items coalesced" value={String(data.turnEconomy.itemsCoalesced)}
            detail={data.turnEconomy.bundlingEnabled ? `Opt-in bundles · ${data.turnEconomy.bundleWindowMs / 1000}s window` : 'Bundling disabled'} icon={<Gauge size={16} />} />
          <MetricCard label="Tasks without LLM" value={String(data.turnEconomy.deterministicTasks)}
            detail="Completed deterministic campaign snapshots" icon={<Activity size={16} />} />
        </div>
      </div>}
      {data.requests.accounts?.map(account => <div key={account.account} className="glass-card" style={{ padding: 12, marginBottom: 6, overflowWrap: 'anywhere' }}>
        <strong>{account.account}</strong>: {account.accountRequests.toLocaleString()} / {account.cap || 'uncapped'} account requests
        {account.openRouterAccount && <span> · shared account {account.openRouterAccount}</span>}
        {account.capReached && <span> · cap reached</span>}
      </div>)}

      <div className="apex-eyebrow" style={{ margin: '0 0 8px 2px' }}>
        Dollar burn
      </div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(155px, 1fr))',
          gap: 10,
          marginBottom: 10,
        }}
      >
        <MetricCard
          label="Spent today"
          value={money(data.spentUsd)}
          detail={`${pct(data.utilizationPct)} of ${money(data.capUsd)} daily cap`}
          icon={<CircleDollarSign size={16} />}
        />
        <MetricCard
          label="Burn rate"
          value={data.hourlyBurnUsd == null ? 'Warming up' : `${money(data.hourlyBurnUsd)}/hr`}
          detail="Extrapolated from today's settled spend"
          icon={<Flame size={16} />}
        />
        <MetricCard
          label="Projected today"
          value={money(data.projectedUsd)}
          detail={data.projectedUsd == null ? 'Available after 15 minutes of UTC-day data' : 'At the current spend pace'}
          icon={<TrendingUp size={16} />}
        />
        <MetricCard
          label="30-day run-rate"
          value={money(data.projected30DayUsd)}
          detail="Today's projected daily pace × 30"
          icon={<Activity size={16} />}
        />
        <MetricCard
          label="Remaining"
          value={money(data.remainingUsd)}
          detail={`${money(data.releasedUsd)} released by spend pacing`}
          icon={<Gauge size={16} />}
        />
      </div>

      <div className="glass-card" style={{ padding: 14, marginBottom: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}>
          <div>
            <div className="apex-eyebrow">Daily budget utilization</div>
            <div style={{ marginTop: 4, fontFamily: 'var(--font-mono)', fontSize: 9, color: 'var(--color-apex-muted)' }}>
              {money(data.spentUsd)} / {money(data.capUsd)}
            </div>
          </div>
          <div className="apex-display" style={{ fontSize: 15, color: capPct >= 90 ? 'var(--color-apex-red)' : 'var(--color-apex-text)' }}>
            {pct(data.utilizationPct)}
          </div>
        </div>
        <div
          style={{
            height: 8,
            borderRadius: 999,
            background: 'rgba(244, 241, 234, 0.116)',
            overflow: 'hidden',
            marginTop: 11,
          }}
        >
          <div
            style={{
              width: `${capPct}%`,
              height: '100%',
              borderRadius: 999,
              background: capPct >= 90 ? 'var(--color-apex-red)' : 'var(--color-apex-brass)',
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      </div>

      <div className="glass-card" style={{ overflow: 'hidden' }}>
        <div style={{ padding: '10px 13px', borderBottom: '1px solid var(--color-apex-line)' }}>
          <div className="apex-eyebrow">Spend by provider</div>
        </div>

        {data.providers.length === 0 ? (
          <div style={{ padding: 28, textAlign: 'center', color: 'var(--color-apex-muted)' }}>
            <CircleDollarSign size={28} style={{ margin: '0 auto 8px', opacity: 0.45 }} />
            <div className="apex-display" style={{ fontSize: 13 }}>No paid inference spend recorded today</div>
          </div>
        ) : (
          data.providers.map((provider) => {
            const share = data.spentUsd > 0 ? (provider.spentUsd / data.spentUsd) * 100 : 0;
            const relative = Math.max(2, (provider.spentUsd / providerMax) * 100);
            return (
              <div
                key={provider.provider}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(110px, 0.8fr) minmax(120px, 2fr) auto',
                  gap: 10,
                  alignItems: 'center',
                  padding: '11px 13px',
                  borderBottom: '1px solid var(--color-apex-line)',
                }}
              >
                <div
                  style={{
                    minWidth: 0,
                    fontFamily: 'var(--font-mono)',
                    fontSize: 9,
                    color: 'var(--color-apex-text)',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {provider.provider}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ height: 6, borderRadius: 999, background: 'rgba(244, 241, 234, 0.108)', overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${relative}%`,
                        height: '100%',
                        borderRadius: 999,
                        background: 'var(--color-apex-brass)',
                      }}
                    />
                  </div>
                  <div style={{ marginTop: 4, fontFamily: 'var(--font-mono)', fontSize: 8, color: 'var(--color-apex-muted)' }}>
                    {share.toFixed(share >= 10 ? 0 : 1)}% of tracked spend
                  </div>
                </div>
                <div className="apex-display" style={{ fontSize: 12, color: 'var(--color-apex-text)' }}>
                  {money(provider.spentUsd, provider.spentUsd < 0.01 ? 4 : 2)}
                </div>
              </div>
            );
          })
        )}
      </div>

      <div
        style={{
          display: 'flex',
          gap: 6,
          alignItems: 'center',
          flexWrap: 'wrap',
          marginTop: 9,
          color: 'var(--color-apex-muted)',
          fontFamily: 'var(--font-mono)',
          fontSize: 8,
        }}
      >
        <Database size={10} />
        {data.persistence === 'postgres+memory' ? 'Postgres-backed ledger' : 'Memory-only fallback'}
        <span>·</span>
        <span>Ledger day {data.day}</span>
        <span>·</span>
        <span>Last synced {dataUpdatedAt ? new Date(dataUpdatedAt).toLocaleTimeString() : 'not yet'}</span>
      </div>
    </div>
  );
}
