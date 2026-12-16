import { useState } from 'react';
import { motion } from 'framer-motion';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type EmailCampaignProgress, type EmailSendRow } from '../lib/api.js';
import { Play, Pause, X, ChevronDown, ChevronRight, Mail, Eye } from 'lucide-react';

// The send path (start_email_campaign / send_email_campaign_batch) has run as
// an agent-only tool chain since 2026-09-06 — this is the first place a human
// can see it or stop one. Unlike CampaignsPanel (a territory hunt with no
// natural funnel), an email campaign IS a funnel: queued -> sent -> delivered
// -> opened/clicked, with bounced/complained/failed/suppressed as the ways a
// target leaves it. The bar below renders exactly that shape instead of a
// single percentage, because "40% complete" hides whether the 40% actually
// reached anyone.

const STATUS_COLOR: Record<string, string> = {
  draft: '#5f6672',
  running: '#2f6f7f',
  paused: '#7d6218',
  completed: '#3d7550',
  cancelled: '#5f6672',
};

const FUNNEL_STEPS: Array<{ key: keyof EmailCampaignProgress; label: string; color: string }> = [
  { key: 'queued', label: 'Queued', color: 'rgba(244, 241, 234, 0.22)' },
  { key: 'sent', label: 'Sent', color: 'var(--color-apex-signal)' },
  { key: 'delivered', label: 'Delivered', color: 'var(--color-apex-green)' },
  { key: 'opened', label: 'Opened', color: 'var(--color-apex-green)' },
  { key: 'clicked', label: 'Clicked', color: 'var(--color-apex-yellow)' },
  { key: 'bounced', label: 'Bounced', color: 'var(--color-apex-red)' },
  { key: 'complained', label: 'Complained', color: '#a23b4a' },
  { key: 'failed', label: 'Failed', color: 'var(--color-apex-red)' },
  { key: 'suppressed', label: 'Suppressed', color: 'rgba(244, 241, 234, 0.132)' },
];

function formatWhen(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return 'just now';
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return `${Math.round(ms / 86_400_000)}d ago`;
}

/** Render stored email HTML in a sandboxed document instead of injecting it
 * into the dashboard DOM. Email copy can be LLM-generated and may contain
 * merge-field/customer content, so treating it as "our own HTML" is not a safe
 * XSS boundary. The CSP also blocks remote tracking pixels while previewing. */
function emailPreviewSrcDoc(body: string): string {
  const csp = [
    "default-src 'none'",
    "img-src data: cid:",
    "style-src 'unsafe-inline'",
    "font-src data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
  ].join('; ');
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"></head><body>${body}</body></html>`;
}

function FunnelBar({ campaign }: { campaign: EmailCampaignProgress }) {
  const total = campaign.totalTargets || 1;
  return (
    <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: 'rgba(244, 241, 234, 0.116)' }}>
      {FUNNEL_STEPS.map((step) => {
        const value = campaign[step.key] as number;
        if (!value) return null;
        return (
          <div
            key={step.key}
            title={`${step.label}: ${value}`}
            style={{ width: `${Math.max(0, Math.min(100, (value / total) * 100))}%`, background: step.color }}
          />
        );
      })}
    </div>
  );
}

/** One recipient row, expandable to the exact resolved subject/body — the
 *  real content that was queued or sent, not the raw template. This is the
 *  operator's window into what a campaign actually says, in place of a CC on
 *  every send (which would put a personal address in every recipient's
 *  headers and doesn't give a historical record for sends already delivered). */
function SendRow({ send, contextLabel }: { send: EmailSendRow; contextLabel?: string }) {
  const [open, setOpen] = useState(false);
  const hasBody = Boolean(send.body);

  return (
    <div style={{ borderBottom: '1px solid rgba(244, 241, 234, 0.084)' }}>
      <button
        onClick={() => hasBody && setOpen(!open)}
        disabled={!hasBody}
        style={{
          display: 'flex',
          width: '100%',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
          fontSize: 11,
          padding: '4px 0',
          background: 'none',
          border: 'none',
          color: 'var(--color-apex-muted)',
          cursor: hasBody ? 'pointer' : 'default',
          textAlign: 'left',
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
          {hasBody && (open ? <ChevronDown size={11} /> : <Eye size={11} style={{ opacity: 0.6 }} />)}
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {send.toName ? `${send.toName} <${send.toEmail}>` : send.toEmail}
            {contextLabel ? ` · ${contextLabel}` : ''}
            {` · ${formatWhen(send.createdAt)}`}
          </span>
        </span>
        <span style={{ flex: 'none', color: STATUS_COLOR[send.status] ?? 'var(--color-apex-muted)', fontFamily: 'var(--font-mono)' }}>
          {send.status}
        </span>
      </button>
      {open && hasBody && (
        <div style={{ margin: '2px 0 10px', padding: 10, background: 'rgba(244, 241, 234, 0.068)', border: '1px solid rgba(244, 241, 234, 0.148)', borderRadius: 6 }}>
          <div style={{ fontSize: 11, color: 'var(--color-apex-text)', fontWeight: 600, marginBottom: 6 }}>{send.subject}</div>
          <iframe
            title={`Email preview to ${send.toEmail}`}
            sandbox=""
            srcDoc={emailPreviewSrcDoc(send.body ?? '')}
            style={{ width: '100%', minHeight: 220, maxHeight: 320, border: 0, borderRadius: 4, background: 'var(--color-apex-card)' }}
          />
          {send.errorMessage && (
            <div style={{ fontSize: 10, color: 'var(--color-apex-red)', marginTop: 6 }}>{send.errorMessage}</div>
          )}
        </div>
      )}
    </div>
  );
}

function EmailCampaignCard({ campaign }: { campaign: EmailCampaignProgress }) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState(false);

  const { data: detail } = useQuery({
    queryKey: ['email-campaign', campaign.campaignId],
    queryFn: () => api.emailCampaigns.get(campaign.campaignId),
    enabled: expanded,
    refetchInterval: expanded ? 5000 : false,
  });

  const control = useMutation({
    mutationFn: (action: 'pause' | 'resume' | 'cancel') => api.emailCampaigns.control(campaign.campaignId, action),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['email-campaigns'] });
      qc.invalidateQueries({ queryKey: ['email-campaign', campaign.campaignId] });
    },
  });

  const color = STATUS_COLOR[campaign.status] ?? 'var(--color-apex-muted)';
  const isLive = campaign.status === 'draft' || campaign.status === 'running' || campaign.status === 'paused';
  const nonDelivered = campaign.bounced + campaign.complained + campaign.failed;

  return (
    <motion.div className="glass-card" style={{ padding: 18, borderColor: `${color}40` }} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 14, flexWrap: 'wrap' }}>
        <button
          onClick={() => setExpanded(!expanded)}
          style={{ background: 'none', border: 'none', color: 'var(--color-apex-muted)', cursor: 'pointer', padding: 0, marginTop: 2 }}
          aria-label={expanded ? 'Collapse' : 'Expand'}
        >
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--color-apex-text)' }}>{campaign.name}</div>
          <div style={{ fontSize: 11, color: 'var(--color-apex-muted)', marginTop: 2 }}>
            {campaign.sentCount + campaign.failedCount} of {campaign.totalTargets} attempted
            {nonDelivered > 0 && ` · ${nonDelivered} bounced/complained/failed`}
            {` · last activity ${formatWhen(campaign.lastProgressAt ?? campaign.createdAt)}`}
          </div>
        </div>
        <span
          style={{
            padding: '3px 9px',
            borderRadius: 4,
            fontSize: 10,
            fontWeight: 700,
            textTransform: 'uppercase',
            letterSpacing: '0.06em',
            background: `${color}1f`,
            color,
            border: `1px solid ${color}55`,
            whiteSpace: 'nowrap',
          }}
        >
          {campaign.status}
        </span>
      </div>

      <div style={{ marginBottom: 10 }}>
        <FunnelBar campaign={campaign} />
      </div>
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11, color: 'var(--color-apex-muted)', marginBottom: 12 }}>
        {FUNNEL_STEPS.filter((s) => (campaign[s.key] as number) > 0).map((s) => (
          <span key={s.key} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: s.color }} />
            {s.label} <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--color-apex-text)' }}>{campaign[s.key] as number}</span>
          </span>
        ))}
      </div>

      {isLive && (
        <div style={{ display: 'flex', gap: 8 }}>
          {campaign.status === 'paused' ? (
            <button className="btn-primary" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }} onClick={() => control.mutate('resume')} disabled={control.isPending}>
              <Play size={13} /> Resume
            </button>
          ) : (
            <button className="btn-secondary" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }} onClick={() => control.mutate('pause')} disabled={control.isPending}>
              <Pause size={13} /> Pause
            </button>
          )}
          <button className="btn-danger" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }} onClick={() => control.mutate('cancel')} disabled={control.isPending}>
            <X size={13} /> Cancel
          </button>
        </div>
      )}

      {expanded && (
        <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid rgba(244, 241, 234, 0.116)' }}>
          {!detail ? (
            <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>Loading…</div>
          ) : (
            <>
              <div style={{ fontSize: 11, color: 'var(--color-apex-muted)', marginBottom: 10 }}>
                <strong style={{ color: 'var(--color-apex-text)' }}>Subject:</strong> {detail.campaign.subjectTemplate}
                <div>Delivery events: {detail.campaign.lastDeliveryEventAt ? new Date(detail.campaign.lastDeliveryEventAt).toLocaleString() : 'none yet — Resend webhooks are not updating this campaign'}</div>
              </div>
              {detail.campaign.failureGroups && detail.campaign.failureGroups.length > 0 && (
                <div style={{ fontSize: 12, color: 'var(--color-apex-red)', marginBottom: 8 }}>
                  {detail.campaign.failureGroups.map((group) => (
                    <div key={group.reason}>{group.count} failed: {group.reason}</div>
                  ))}
                </div>
              )}
              <div style={{ fontSize: 10, color: 'var(--color-apex-muted)', marginBottom: 6, opacity: 0.8 }}>
                Click a recipient to preview the exact email it received.
              </div>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {detail.sends.slice(0, 25).map((send) => <SendRow key={send.id} send={send} />)}
                {detail.sends.length === 0 && <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>No sends recorded yet.</div>}
              </div>
            </>
          )}
        </div>
      )}
    </motion.div>
  );
}

function DesignedCampaign() {
  const queryClient = useQueryClient();
  const playbooks = useQuery({ queryKey: ['sales-playbooks'], queryFn: () => api.salesFloor.playbooks() });
  const start = useMutation({
    mutationFn: (id: string) => api.emailCampaigns.fromPlaybook(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['email-campaigns'] }),
  });
  const playbook = playbooks.data?.playbooks[0];
  if (!playbook) return null;
  return (
    <div className="glass-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="apex-display" style={{ fontSize: 15 }}>{playbook.name}</div>
      <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>{playbook.summary}</div>
      <div style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>{playbook.text}</div>
      <button className="btn-primary" disabled={start.isPending} onClick={() => start.mutate(playbook.id)}>
        {start.isPending ? 'Creating draft…' : 'Enroll leads with email into this draft'}
      </button>
      {start.data && <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>{start.data.message} {start.data.totalTargets} targets.</div>}
      {start.isError && <div style={{ fontSize: 12, color: 'var(--color-apex-red)' }}>{start.error instanceof Error ? start.error.message : 'Could not create the draft'}</div>}
    </div>
  );
}

export function EmailCampaignsPanel() {
  const { data: campaigns = [] } = useQuery({
    queryKey: ['email-campaigns'],
    queryFn: () => api.emailCampaigns.list(),
    refetchInterval: 5000,
  });
  const { data: recentSends = [] } = useQuery({
    queryKey: ['email-sends', 'recent'],
    queryFn: () => api.emailCampaigns.sends({ limit: 100, scope: 'all' }),
    refetchInterval: 5000,
  });

  const live = campaigns.filter((c) => c.status === 'draft' || c.status === 'running' || c.status === 'paused');
  const finished = campaigns.filter((c) => c.status === 'completed' || c.status === 'cancelled');
  const campaignNameById = new Map<string, string>(campaigns.map((c) => [c.campaignId, c.name] as const));
  const oneOffCount = recentSends.filter((s) => !s.campaignId).length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <DesignedCampaign />
      <div style={{ fontSize: 13, color: 'var(--color-apex-muted)' }}>
        {live.length} active · {finished.length} finished · {recentSends.length} recent sends · {oneOffCount} one-off
      </div>

      <div className="glass-card" style={{ padding: 18 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <Mail size={15} />
          <strong style={{ fontSize: 13, color: 'var(--color-apex-text)' }}>Recent email activity</strong>
        </div>
        <div style={{ fontSize: 11, color: 'var(--color-apex-muted)', marginBottom: 10 }}>
          Campaign and one-off emails share this feed. Expand any row to audit the exact stored subject/body and current delivery state.
        </div>
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {recentSends.slice(0, 50).map((send) => (
            <SendRow
              key={send.id}
              send={send}
              contextLabel={send.campaignId ? (campaignNameById.get(send.campaignId) ?? 'Campaign') : 'One-off'}
            />
          ))}
          {recentSends.length === 0 && (
            <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>No outbound email activity recorded yet.</div>
          )}
        </div>
      </div>

      {campaigns.length === 0 && (
        <div
          style={{
            textAlign: 'center',
            color: 'var(--color-apex-muted)',
            padding: '60px 20px',
            border: '1px dashed rgba(244, 241, 234, 0.148)',
            borderRadius: 12,
          }}
        >
          <Mail size={28} style={{ opacity: 0.6, marginBottom: 8 }} />
          <div style={{ fontSize: 14, fontWeight: 500 }}>No email campaigns yet</div>
          <div style={{ fontSize: 12, marginTop: 4 }}>
            Ask Apex to email a lead campaign's targets — it enqueues and sends under approval, and shows up here.
          </div>
        </div>
      )}

      {live.map((c) => <EmailCampaignCard key={c.campaignId} campaign={c} />)}
      {finished.length > 0 && live.length > 0 && (
        <div style={{ fontSize: 10, color: 'var(--color-apex-muted)', textTransform: 'uppercase', letterSpacing: '0.08em', marginTop: 6 }}>
          Finished
        </div>
      )}
      {finished.map((c) => <EmailCampaignCard key={c.campaignId} campaign={c} />)}
    </div>
  );
}
