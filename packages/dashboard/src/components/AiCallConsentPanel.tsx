import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.js';

function when(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

export function AiCallConsentPanel() {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const consents = useQuery({
    queryKey: ['ai-call-consents'],
    queryFn: () => api.aiCallConsents.list(),
    refetchInterval: 15_000,
  });
  const optOuts = useQuery({
    queryKey: ['ai-call-opt-outs'],
    queryFn: () => api.aiCallConsents.optOuts(),
    refetchInterval: 15_000,
  });
  const readiness = useQuery({
    queryKey: ['ai-call-consent-readiness'],
    queryFn: () => api.aiCallConsents.readiness(),
  });

  async function revoke(id: string) {
    setError(null);
    setNotice(null);
    try {
      await api.aiCallConsents.revoke(id, 'operator dashboard');
      setNotice('Agreement revoked. That number will not get an AI sales call from this record.');
      await queryClient.invalidateQueries({ queryKey: ['ai-call-consents'] });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke the agreement.');
    }
  }

  const formClosed = readiness.data?.sellerLegalNameSet !== true;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width: '100%', maxWidth: '100%', minWidth: 0 }}>
      <section className="glass-card" style={{ padding: 16, minWidth: 0 }}>
        <div style={{ fontSize: 13, color: 'var(--color-apex-muted)' }}>AI-call consent</div>
        <h2 className="apex-display" style={{ margin: '6px 0 8px', fontSize: 22 }}>Agreements and opt-outs</h2>
        <p style={{ margin: 0, color: 'var(--color-apex-muted)', fontSize: 14 }}>
          Inspect signed AI-call agreements and recorded opt-outs. Revoking an agreement does not place a call.
          The public form stays closed until APEX_SELLER_LEGAL_NAME is set.
        </p>
        {formClosed && (
          <p style={{ margin: '12px 0 0', color: 'var(--color-apex-brass-ink)', fontSize: 13 }}>
            Public form is closed: the registered seller legal name is not configured.
          </p>
        )}
        {readiness.data?.formUrl && (
          <p style={{ margin: '8px 0 0', fontSize: 13 }}>
            Form: <a href={readiness.data.formUrl} style={{ color: 'var(--color-apex-brass)' }}>{readiness.data.formUrl}</a>
          </p>
        )}
      </section>

      {error && <div className="glass-card" style={{ padding: 12, color: 'var(--color-apex-red)' }}>{error}</div>}
      {notice && <div className="glass-card" style={{ padding: 12 }}>{notice}</div>}

      <section className="glass-card" style={{ padding: 16, minWidth: 0, overflowX: 'auto' }}>
        <h3 style={{ margin: '0 0 12px', fontSize: 16 }}>Signed agreements</h3>
        {consents.isLoading && <p>Loading agreements…</p>}
        {consents.error && <p>Could not load agreements.</p>}
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--color-apex-muted)' }}>
              <th style={{ padding: '6px 8px' }}>Name</th>
              <th style={{ padding: '6px 8px' }}>Phone</th>
              <th style={{ padding: '6px 8px' }}>Business</th>
              <th style={{ padding: '6px 8px' }}>Granted</th>
              <th style={{ padding: '6px 8px' }}>Status</th>
              <th style={{ padding: '6px 8px' }}></th>
            </tr>
          </thead>
          <tbody>
            {(consents.data?.consents ?? []).map((row) => (
              <tr key={row.id} style={{ borderTop: '1px solid var(--color-apex-line)' }}>
                <td style={{ padding: '8px' }}>{row.fullName}</td>
                <td style={{ padding: '8px' }}>{row.phoneE164}</td>
                <td style={{ padding: '8px' }}>{row.businessName}</td>
                <td style={{ padding: '8px' }}>{when(row.grantedAt)}</td>
                <td style={{ padding: '8px' }}>{row.revokedAt ? `revoked ${when(row.revokedAt)}` : 'active'}</td>
                <td style={{ padding: '8px' }}>
                  {!row.revokedAt && (
                    <button type="button" onClick={() => void revoke(row.id)} style={{ cursor: 'pointer' }}>
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {(consents.data?.consents ?? []).length === 0 && !consents.isLoading && (
          <p style={{ color: 'var(--color-apex-muted)' }}>No signed agreements yet.</p>
        )}
      </section>

      <section className="glass-card" style={{ padding: 16, minWidth: 0, overflowX: 'auto' }}>
        <h3 style={{ margin: '0 0 12px', fontSize: 16 }}>Opt-outs</h3>
        {optOuts.isLoading && <p>Loading opt-outs…</p>}
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: 'var(--color-apex-muted)' }}>
              <th style={{ padding: '6px 8px' }}>Phone</th>
              <th style={{ padding: '6px 8px' }}>Email</th>
              <th style={{ padding: '6px 8px' }}>Channel</th>
              <th style={{ padding: '6px 8px' }}>Reason</th>
              <th style={{ padding: '6px 8px' }}>Recorded</th>
              <th style={{ padding: '6px 8px' }}>Lifted</th>
            </tr>
          </thead>
          <tbody>
            {(optOuts.data?.optOuts ?? []).map((row) => (
              <tr key={row.id} style={{ borderTop: '1px solid var(--color-apex-line)' }}>
                <td style={{ padding: '8px' }}>{row.phoneE164 ?? '—'}</td>
                <td style={{ padding: '8px' }}>{row.email ?? '—'}</td>
                <td style={{ padding: '8px' }}>{row.channel}</td>
                <td style={{ padding: '8px' }}>{row.reason}</td>
                <td style={{ padding: '8px' }}>{when(row.createdAt)}</td>
                <td style={{ padding: '8px' }}>{row.liftedAt ? when(row.liftedAt) : 'active'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {(optOuts.data?.optOuts ?? []).length === 0 && !optOuts.isLoading && (
          <p style={{ color: 'var(--color-apex-muted)' }}>No phone opt-outs recorded.</p>
        )}
      </section>
    </div>
  );
}
