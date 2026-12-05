import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Pause, Play, X } from 'lucide-react';
import { api, type BriefingDrill, type BriefingRange } from '../lib/api.js';

/**
 * Full-width briefing at the top of the signed-in dashboard. Today by
 * default, This Week one click away (monthly stays in Reporting).
 * Headlines rotate with pause + manual nav, pause on hover/focus, and
 * respect prefers-reduced-motion. No marquee, no pop-ups in v1: urgent
 * items, when present, render inline. Every counter/headline/outcome
 * opens the filtered records behind it via /api/briefing/records, whose
 * total reconciles to the displayed count.
 */

const COUNTERS: Array<{
  key: 'callsAttempted' | 'callsAnswered' | 'contactsAdded' | 'uniqueLeadsFound';
  label: string;
  kind: string;
}> = [
  { key: 'callsAttempted', label: 'Calls attempted', kind: 'calls_attempted' },
  { key: 'callsAnswered', label: 'Calls answered', kind: 'calls_answered' },
  { key: 'contactsAdded', label: 'Contacts added', kind: 'contacts_added' },
  { key: 'uniqueLeadsFound', label: 'Unique leads found', kind: 'leads_found' },
];

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

export function BriefingStrip() {
  const [range, setRange] = useState<BriefingRange>('today');
  const [headlineIndex, setHeadlineIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hoverOrFocus, setHoverOrFocus] = useState(false);
  const [drill, setDrill] = useState<{ title: string; drill: BriefingDrill } | null>(null);
  const reducedMotion = usePrefersReducedMotion();

  const briefing = useQuery({
    queryKey: ['briefing', range],
    queryFn: () => api.briefing.get(range),
    refetchInterval: 60_000,
  });
  const records = useQuery({
    queryKey: ['briefing-records', range, drill?.drill],
    queryFn: () => api.briefing.records(range, drill!.drill),
    enabled: drill !== null,
  });

  const headlines = briefing.data?.headlines ?? [];
  const rotating = !paused && !hoverOrFocus && !reducedMotion && headlines.length > 1;

  useEffect(() => { setHeadlineIndex(0); setDrill(null); }, [range]);
  useEffect(() => {
    if (!rotating) return;
    const timer = setInterval(
      () => setHeadlineIndex((i) => (i + 1) % headlines.length),
      6000,
    );
    return () => clearInterval(timer);
  }, [rotating, headlines.length]);

  const data = briefing.data;
  const headline = headlines.length > 0 ? headlines[headlineIndex % headlines.length] : null;
  const unavailable = briefing.isError || data?.status === 'unavailable';

  const buttonStyle: React.CSSProperties = {
    background: 'transparent', border: '1px solid var(--color-apex-line)',
    borderRadius: 6, padding: '4px 10px', cursor: 'pointer',
    color: 'var(--color-apex-text)', fontSize: 12,
  };

  return (
    <section
      className="glass-card"
      aria-label="Briefing"
      style={{ width: '100%', boxSizing: 'border-box', padding: 16, marginBottom: 20 }}
      onMouseEnter={() => setHoverOrFocus(true)}
      onMouseLeave={() => setHoverOrFocus(false)}
      onFocus={() => setHoverOrFocus(true)}
      onBlur={() => setHoverOrFocus(false)}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div className="apex-eyebrow">Briefing{data ? ` · ${data.timezone}` : ''}</div>
        <div role="group" aria-label="Briefing range" style={{ display: 'flex', gap: 6 }}>
          {(['today', 'week'] as const).map((value) => (
            <button
              key={value}
              onClick={() => setRange(value)}
              aria-pressed={range === value}
              style={{
                ...buttonStyle,
                background: range === value ? 'var(--color-apex-brass-soft)' : 'transparent',
                borderColor: range === value ? 'var(--color-apex-brass)' : 'var(--color-apex-line)',
              }}
            >
              {value === 'today' ? 'Today' : 'This Week'}
            </button>
          ))}
        </div>
      </div>

      {briefing.isLoading ? (
        <p style={{ color: 'var(--color-apex-muted)', fontSize: 13 }}>Loading briefing…</p>
      ) : unavailable && !data ? (
        <p style={{ color: 'var(--color-apex-muted)', fontSize: 13 }}>Data unavailable</p>
      ) : data ? (
        <>
          {range === 'week' && data.outcomes.length > 0 && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '12px 0' }}>
              {data.outcomes.map((outcome) => (
                <button
                  key={outcome.id}
                  onClick={() => setDrill({ title: outcome.text, drill: outcome.drill })}
                  style={{ ...buttonStyle, fontSize: 14, padding: '8px 12px' }}
                >
                  {outcome.text}
                </button>
              ))}
            </div>
          )}

          <div
            style={{
              display: 'grid', gap: 10, marginTop: 12,
              gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
            }}
          >
            {COUNTERS.map((counter) => {
              const value = data.counters[counter.key];
              return (
                <button
                  key={counter.key}
                  disabled={value === null}
                  onClick={() => setDrill({ title: counter.label, drill: { kind: counter.kind } })}
                  title={data.counterSources[counter.key]}
                  style={{
                    ...buttonStyle, textAlign: 'left', padding: 12,
                    cursor: value === null ? 'default' : 'pointer',
                  }}
                >
                  <div style={{ fontSize: 24, fontWeight: 700 }}>
                    {value === null ? '—' : value.toLocaleString()}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>
                    {counter.label}{value === null ? ' · Data unavailable' : ''}
                  </div>
                </button>
              );
            })}
          </div>

          {data.status === 'no_activity' ? (
            <p style={{ color: 'var(--color-apex-muted)', fontSize: 13, marginTop: 12 }}>
              No activity yet{range === 'today' ? ' today' : ' this week'}.
            </p>
          ) : headline ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
              <button
                onClick={() => setDrill({ title: headline.text, drill: headline.drill })}
                style={{ ...buttonStyle, border: 'none', fontSize: 15, padding: '4px 0', textAlign: 'left' }}
              >
                {headline.text}
              </button>
              {headlines.length > 1 && (
                <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                  <button
                    aria-label="Previous headline"
                    style={buttonStyle}
                    onClick={() => setHeadlineIndex((i) => (i - 1 + headlines.length) % headlines.length)}
                  >
                    <ChevronLeft size={14} />
                  </button>
                  <button
                    aria-label={paused ? 'Resume headline rotation' : 'Pause headline rotation'}
                    aria-pressed={paused}
                    style={buttonStyle}
                    onClick={() => setPaused((p) => !p)}
                  >
                    {paused ? <Play size={14} /> : <Pause size={14} />}
                  </button>
                  <button
                    aria-label="Next headline"
                    style={buttonStyle}
                    onClick={() => setHeadlineIndex((i) => (i + 1) % headlines.length)}
                  >
                    <ChevronRight size={14} />
                  </button>
                  <span style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>
                    {(headlineIndex % headlines.length) + 1}/{headlines.length}
                  </span>
                </span>
              )}
            </div>
          ) : null}

          {data.urgent.length > 0 && (
            <ul style={{ margin: '12px 0 0', paddingLeft: 18 }}>
              {data.urgent.map((item) => (
                <li key={item.id}>
                  <button
                    onClick={() => setDrill({ title: item.text, drill: item.drill })}
                    style={{ ...buttonStyle, border: 'none', padding: 0, color: 'var(--color-apex-red)' }}
                  >
                    {item.text}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {drill && (
            <div style={{ marginTop: 14, borderTop: '1px solid var(--color-apex-line)', paddingTop: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <strong style={{ fontSize: 13 }}>
                  {drill.title}
                  {records.data ? ` — ${records.data.total ?? 'Data unavailable'} record${records.data.total === 1 ? '' : 's'}` : ''}
                </strong>
                <button aria-label="Close records" style={buttonStyle} onClick={() => setDrill(null)}>
                  <X size={14} />
                </button>
              </div>
              {records.isLoading ? (
                <p style={{ color: 'var(--color-apex-muted)', fontSize: 13 }}>Loading records…</p>
              ) : records.isError || records.data?.total === null ? (
                <p style={{ color: 'var(--color-apex-muted)', fontSize: 13 }}>Data unavailable</p>
              ) : records.data && records.data.records.length === 0 ? (
                <p style={{ color: 'var(--color-apex-muted)', fontSize: 13 }}>No activity yet.</p>
              ) : (
                <ul style={{ margin: '8px 0 0', padding: 0, listStyle: 'none', maxHeight: 260, overflowY: 'auto' }}>
                  {records.data?.records.map((record) => (
                    <li
                      key={record.id}
                      style={{
                        display: 'flex', justifyContent: 'space-between', gap: 12,
                        padding: '6px 0', borderBottom: '1px solid var(--color-apex-line)', fontSize: 13,
                      }}
                    >
                      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {record.label}
                        {record.area ? ` · ${record.area}` : ''}
                        {record.source ? ` · ${record.source}` : ''}
                        {record.status ? ` · ${record.status}` : ''}
                      </span>
                      <span style={{ color: 'var(--color-apex-muted)', flexShrink: 0 }}>
                        {new Date(record.at).toLocaleString('en-US', { timeZone: data.timezone })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {records.data && records.data.total !== null && records.data.total > records.data.records.length && (
                <p style={{ color: 'var(--color-apex-muted)', fontSize: 12 }}>
                  Showing first {records.data.records.length} of {records.data.total}.
                </p>
              )}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
