import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';

// ─── Workforce accountability (overhaul Phase 5) ─────────────────────────────
// Yesterday + today output and cost per agent, zero-output runs listed with
// reason, auto-paused agents, and a human-readable activity feed. Raw logs
// stay in LogStream as drill-down; this surface is outcomes first.

function dollars(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(micros >= 1_000_000 ? 2 : 4)}`;
}

/** The feed shows the newest runs however old they are, so each line needs its
 * date: without one, a two-day-old failure reads as if it just happened. */
function when(at: string): string {
  return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function WorkforcePanel() {
  const overview = useQuery({ queryKey: ['workforce-overview'], queryFn: () => api.workforce.overview() });
  const activity = useQuery({ queryKey: ['workforce-activity'], queryFn: () => api.workforce.activity(30) });

  if (overview.isLoading) return <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>Loading workforce output…</div>;
  if (overview.isError || !overview.data) {
    return <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>Workforce accountability unavailable.</div>;
  }
  const data = overview.data;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="apex-eyebrow">Output accountability · yesterday + today</div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12.5 }}>
        <span><strong>{data.totals.outputs}</strong> outputs</span>
        <span><strong>{data.totals.zeroOutputRuns}</strong> zero-output runs</span>
        <span>paid burn <strong>{dollars(data.totals.paidCostMicros)}</strong></span>
      </div>

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--color-apex-muted)' }}>
              <th style={{ padding: '6px 8px' }}>Agent</th>
              <th style={{ padding: '6px 8px' }}>Tier</th>
              <th style={{ padding: '6px 8px' }}>Outputs</th>
              <th style={{ padding: '6px 8px' }}>Yesterday</th>
              <th style={{ padding: '6px 8px' }}>Zero-output</th>
              <th style={{ padding: '6px 8px' }}>Paid burn</th>
              <th style={{ padding: '6px 8px' }}>Output / $</th>
              <th style={{ padding: '6px 8px' }}>Last artifact</th>
            </tr>
          </thead>
          <tbody>
            {data.workforce.map((agent) => (
              <tr key={agent.id} style={{ borderTop: '1px solid var(--color-apex-line)' }}>
                <td style={{ padding: '6px 8px' }}>
                  {agent.name}
                  {agent.paused && (
                    <span style={{ color: 'var(--color-apex-orange)' }}> · auto-paused {agent.pauseMinutes}m ({agent.consecutiveZero} zero-output)</span>
                  )}
                </td>
                <td style={{ padding: '6px 8px' }}>{agent.tierLabel}</td>
                <td style={{ padding: '6px 8px' }}>{agent.outputs}</td>
                <td style={{ padding: '6px 8px' }}>{agent.yesterday.outputs} · {dollars(agent.yesterday.paidCostMicros)}</td>
                <td style={{ padding: '6px 8px' }}>{agent.zeroOutputRuns}</td>
                <td style={{ padding: '6px 8px' }}>{dollars(agent.paidCostMicros)}</td>
                <td style={{ padding: '6px 8px' }}>{agent.outputPerDollar ? agent.outputPerDollar.toFixed(1) : '—'}</td>
                <td style={{ padding: '6px 8px', overflowWrap: 'anywhere' }}>{agent.lastArtifact ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {data.zeroOutputTasks.length > 0 && (
        <div>
          <div className="apex-eyebrow" style={{ marginBottom: 8 }}>Zero-output tasks</div>
          {data.zeroOutputTasks.slice(0, 20).map((task) => (
            <div key={task.taskId} style={{ fontSize: 12.5, padding: '4px 0' }}>
              <strong>{task.title}</strong> — {task.reason}
              {task.assignedAgentId ? ` (${task.assignedAgentId})` : ''}
            </div>
          ))}
        </div>
      )}

      <div>
        <div className="apex-eyebrow" style={{ marginBottom: 8 }}>Activity</div>
        {(activity.data ?? []).map((item, index) => (
          <div key={`${item.at}-${index}`} style={{ fontSize: 12.5, padding: '4px 0', color: item.kind === 'zero_output' ? 'var(--color-apex-orange)' : undefined }}>
            <span style={{ color: 'var(--color-apex-muted)' }}>{when(item.at)} · </span>
            {item.headline}
            {item.detail ? <span style={{ color: 'var(--color-apex-muted)' }}> · {item.detail}</span> : null}
          </div>
        ))}
        {(activity.data ?? []).length === 0 && (
          <div style={{ fontSize: 12.5, color: 'var(--color-apex-muted)' }}>No recorded agent output yet.</div>
        )}
      </div>
    </div>
  );
}
