import {
  ArrowRight,
  BadgeCheck,
  Building2,
  CircleSlash2,
  MessageSquare,
  Newspaper,
  PhoneCall,
  Radio,
  ShieldCheck,
  Users,
  Workflow,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { api, type Agent, type LeadStats, type NewsroomChannel } from '../lib/api.js';
import { useWebSocket } from '../hooks/useWebSocket.js';
import './CommandCenter.css';

interface CommandCenterProps {
  agents: Agent[];
  onNavigate: (page: string) => void;
}

/**
 * The real conveyor. Each key is a `pipelineState` value the lead pipeline
 * actually writes (packages/background-jobs/src/lead-pipeline.ts), in the order
 * it advances. Nothing here is decorative — the counts come from /leads/stats.
 */
const ENGINE_STAGES: Array<{ key: string; label: string; detail: string }> = [
  { key: 'DISCOVERED', label: 'Discovered', detail: 'Business found in the market sweep' },
  { key: 'BASIC_ENRICHMENT', label: 'Verified', detail: "Identity confirmed on the business's own site" },
  { key: 'CONTACT_FOUND', label: 'Contact found', detail: 'Named decision-maker, email or phone' },
  { key: 'QUALIFIED', label: 'Qualified', detail: 'Scored against the ideal customer' },
  { key: 'DEEP_RESEARCH', label: 'Deep research', detail: 'Notes, angles and context' },
  { key: 'CAMPAIGN_READY', label: 'Campaign ready', detail: 'First touch and call opener drafted' },
];

function statusFor(agent: Agent, statuses: Record<string, string>) {
  return statuses[agent.id] ?? agent.liveStatus ?? agent.status ?? 'idle';
}

function isWorking(status: string) {
  return status === 'thinking' || status === 'acting';
}

function maskPhone(phone: string) {
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 4 ? `••• ••• ${digits.slice(-4)}` : 'saved';
}

function Metric({ label, value, note }: { label: string; value: string | number; note: string }) {
  return (
    <article className="cc-metric">
      <span className="cc-eyebrow">{label}</span>
      <strong>{value}</strong>
      <small>{note}</small>
    </article>
  );
}

export function CommandCenter({ agents, onNavigate }: CommandCenterProps) {
  const { agentStatuses } = useWebSocket();

  const stats = useQuery<LeadStats>({ queryKey: ['cc-lead-stats'], queryFn: () => api.leads.stats(), refetchInterval: 30_000 });
  const floor = useQuery({ queryKey: ['cc-floor'], queryFn: () => api.salesFloor.floor(), refetchInterval: 15_000 });
  const newsroom = useQuery({ queryKey: ['cc-newsroom'], queryFn: () => api.newsroom.overview(), refetchInterval: 60_000 });

  const working = agents.filter((agent) => isWorking(statusFor(agent, agentStatuses))).length;
  const attention = agents.filter((agent) => ['blocked', 'error'].includes(statusFor(agent, agentStatuses))).length;

  const s = stats.data;
  const pipeline = s?.byPipelineState ?? {};
  const inFlight = (s?.contactReady ?? 0) + (s?.pendingOrUnverified ?? 0) + (s?.rejected ?? 0);
  const readyShare = inFlight > 0 ? Math.round(((s?.contactReady ?? 0) / inFlight) * 100) : 0;

  const policy = floor.data?.policy;
  const channels: NewsroomChannel[] = newsroom.data?.channels ?? [];
  const phoneChannel = channels.find((c) => c.channel === 'phone');
  const connectedChannels = channels.filter((c) => c.configured).length;
  const stories = newsroom.data?.stories.length ?? 0;
  const sends = newsroom.data?.disseminations.length ?? 0;

  // Real hierarchy: agents carry a tier and a parentId, so the spine below is
  // the org chart the API reports, not a picture of one.
  const tiers = [...new Set(agents.map((a) => a.tier))].sort((a, b) => a - b);

  return (
    <div className="command-center">
      <section className="cc-masthead">
        <div className="cc-masthead-copy">
          <span className="cc-eyebrow">APEX · CONTROL PLANE</span>
          <h2>One machine runs the whole revenue function.</h2>
          <p>
            APEX sweeps a market for businesses, verifies each one against its own website, fills the contact
            record, scores the fit, drafts the outreach and runs the campaign — then the newsroom pushes the
            story out over the same channels. The work is delegated down a tiered workforce and checked on the
            way back up.
          </p>
          <div className="cc-masthead-actions">
            <button className="btn-primary cc-action" onClick={() => onNavigate('chat')}>
              <MessageSquare size={16} /> Give APEX an objective
              <ArrowRight size={15} />
            </button>
            <button className="btn-secondary cc-action" onClick={() => onNavigate('sales-ops')}>
              <Workflow size={15} /> Open revenue operations
            </button>
          </div>
        </div>

        <div className="cc-live" aria-label="Live engine state">
          <span className="cc-eyebrow">LIVE STATE</span>
          <div className="cc-live-row">
            <span className={working ? 'cc-dot cc-dot-live' : 'cc-dot'} />
            <strong>{working || 'No'}</strong>
            <span>{working === 1 ? 'agent working now' : 'agents working now'}</span>
          </div>
          <div className="cc-live-row">
            <span className={attention ? 'cc-dot cc-dot-warn' : 'cc-dot cc-dot-ok'} />
            <strong>{attention || 'Clear'}</strong>
            <span>{attention ? 'need review' : 'no agent errors'}</span>
          </div>
          <div className="cc-live-row">
            <span className={s?.contactReady ? 'cc-dot cc-dot-ok' : 'cc-dot'} />
            <strong>{s ? s.contactReady : '—'}</strong>
            <span>contact-ready records</span>
          </div>
          <div className="cc-live-foot">
            <ShieldCheck size={13} /> High-impact actions still wait for your approval.
          </div>
        </div>
      </section>

      <section className="cc-metrics">
        <Metric label="WORKFORCE" value={agents.length || '—'} note={`${tiers.length} tiers · delegated downward`} />
        <Metric label="CONTACT-READY" value={s ? s.contactReady : '—'} note={`${readyShare}% of ${inFlight} tracked records`} />
        <Metric label="COMPANIES" value={s ? s.uniqueCompanies : '—'} note={`${s?.uniqueDomains ?? 0} verified domains`} />
        <Metric
          label="VOICE LINE"
          value={policy?.rehearsalPhone ? 'READY' : 'NOT SET'}
          note={policy?.rehearsalPhone ? maskPhone(policy.rehearsalPhone) : 'Save a rehearsal number to be called'}
        />
      </section>

      <section className="cc-panel">
        <div className="cc-panel-head">
          <div>
            <span className="cc-eyebrow">LEAD ENGINE</span>
            <h3>Six automatic stages from a cold market to a drafted first touch.</h3>
          </div>
          <button className="cc-link" onClick={() => onNavigate('leads')}>
            Open prospects <ArrowRight size={14} />
          </button>
        </div>

        <ol className="cc-engine">
          {ENGINE_STAGES.map((stage, index) => (
            <li className="cc-engine-stage" key={stage.key}>
              <span className="cc-engine-count">{pipeline[stage.key] ?? 0}</span>
              <span className="cc-engine-label">{stage.label}</span>
              <span className="cc-engine-detail">{stage.detail}</span>
              {index < ENGINE_STAGES.length - 1 && <span className="cc-engine-arrow" aria-hidden="true">→</span>}
            </li>
          ))}
        </ol>

        <p className="cc-engine-note">
          A record only becomes contact-ready after the business is verified against its own website — a
          mismatch is rejected rather than passed along. {s ? s.rejected : '—'} rejected,{' '}
          {s?.pendingOrUnverified ?? 0} still being worked.
        </p>
      </section>

      <section className="cc-grid">
        <div className="cc-panel">
          <div className="cc-panel-head">
            <div>
              <span className="cc-eyebrow">CONTACT RECORD</span>
              <h3>What “complete” means here.</h3>
            </div>
          </div>
          <ul className="cc-check-list">
            <li>
              <BadgeCheck size={16} />
              <span><strong>Business verified</strong><small>{s?.uniqueDomains ?? 0} domains confirmed against the company&apos;s own site</small></span>
            </li>
            <li>
              <Users size={16} />
              <span><strong>Decision-maker named</strong><small>Found on a first-party team or contact page, with the source URL kept</small></span>
            </li>
            <li>
              <Building2 size={16} />
              <span><strong>Email or phone on file</strong><small>{s?.contactReady ?? 0} records hold at least one reachable channel</small></span>
            </li>
            <li>
              <Radio size={16} />
              <span><strong>Source attached</strong><small>Every contact keeps the URL it came from, so nothing is invented</small></span>
            </li>
          </ul>
          <div className="cc-split" aria-label="Record readiness">
            <div className="cc-split-bar">
              <span className="cc-split-ready" style={{ width: `${readyShare}%` }} />
            </div>
            <div className="cc-split-legend">
              <span><i className="cc-key cc-key-ready" />{s?.contactReady ?? 0} ready</span>
              <span><i className="cc-key cc-key-pending" />{s?.pendingOrUnverified ?? 0} in progress</span>
              <span><i className="cc-key cc-key-dead" />{s?.rejected ?? 0} rejected</span>
            </div>
          </div>
        </div>

        <div className="cc-panel">
          <div className="cc-panel-head">
            <div>
              <span className="cc-eyebrow">VOICE</span>
              <h3>Whether APEX can actually dial you.</h3>
            </div>
          </div>
          <ul className="cc-state-list">
            <li>
              <span className={phoneChannel?.configured ? 'cc-pill cc-pill-ok' : 'cc-pill cc-pill-warn'}>
                {phoneChannel?.configured ? 'CONNECTED' : 'NOT CONNECTED'}
              </span>
              <span><strong>Dialer provider</strong><small>{phoneChannel?.provider ?? 'Telnyx'} — outbound calls and SMS</small></span>
            </li>
            <li>
              <span className={policy?.rehearsalPhone ? 'cc-pill cc-pill-ok' : 'cc-pill cc-pill-warn'}>
                {policy?.rehearsalPhone ? 'SAVED' : 'MISSING'}
              </span>
              <span>
                <strong>Your rehearsal line</strong>
                <small>{policy?.rehearsalPhone ? maskPhone(policy.rehearsalPhone) : 'No number saved, so “Sell to me” cannot dial'}</small>
              </span>
            </li>
            <li>
              <span className={policy?.killSwitch ? 'cc-pill cc-pill-warn' : 'cc-pill'}>
                {policy?.killSwitch ? 'ON' : 'OFF'}
              </span>
              <span><strong>Outbound kill switch</strong><small>Mode: {policy?.mode ?? 'off'}</small></span>
            </li>
          </ul>
          <p className="cc-note">
            <CircleSlash2 size={14} />
            A call needs both a connected dialer provider and a saved rehearsal number. Without them the attempt
            is refused before anything is dialed — it is not a silent failure.
          </p>
          <button className="cc-link" onClick={() => onNavigate('sales-ops')}>
            <PhoneCall size={14} /> Open the sales floor <ArrowRight size={14} />
          </button>
        </div>
      </section>

      <section className="cc-grid">
        <div className="cc-panel">
          <div className="cc-panel-head">
            <div>
              <span className="cc-eyebrow">TIERED WORKFORCE</span>
              <h3>Work is delegated down, then checked back up.</h3>
            </div>
            <button className="cc-link" onClick={() => onNavigate('agents')}>
              Open network <ArrowRight size={14} />
            </button>
          </div>
          {tiers.length > 0 ? (
            <div className="cc-tiers">
              {tiers.map((tier) => {
                const members = agents.filter((a) => a.tier === tier);
                return (
                  <div className="cc-tier" key={tier}>
                    <span className="cc-tier-badge">TIER {tier}</span>
                    <div className="cc-tier-roles">
                      {members.map((agent) => {
                        const status = statusFor(agent, agentStatuses);
                        const qa = agent.role.includes('QA');
                        return (
                          <span className={`cc-role${qa ? ' cc-role-qa' : ''}`} key={agent.id} title={`${agent.name} — ${status}`}>
                            <i className={`cc-dot cc-dot-${isWorking(status) ? 'live' : 'idle'}`} />
                            {agent.role}
                            {qa && <em>QA</em>}
                          </span>
                        );
                      })}
                    </div>
                    <span className="cc-tier-count">
                      {members.filter((a) => isWorking(statusFor(a, agentStatuses))).length} working
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="cc-empty">The workforce roster is loading.</p>
          )}
        </div>

        <div className="cc-panel">
          <div className="cc-panel-head">
            <div>
              <span className="cc-eyebrow">NEWSROOM</span>
              <h3>One story, pushed out over every connected channel.</h3>
            </div>
            <button className="cc-link" onClick={() => onNavigate('newsroom')}>
              Open newsroom <ArrowRight size={14} />
            </button>
          </div>
          <div className="cc-channel-list">
            {channels.length > 0 ? channels.map((channel) => (
              <div className="cc-channel" key={channel.channel}>
                <span className={channel.configured ? 'cc-pill cc-pill-ok' : 'cc-pill'}>
                  {channel.configured ? 'CONNECTED' : 'OFF'}
                </span>
                <strong>{channel.channel}</strong>
                <small>{channel.provider}</small>
              </div>
            )) : <p className="cc-empty">Channel status is loading.</p>}
          </div>
          <p className="cc-note">
            <Newspaper size={14} />
            {stories} {stories === 1 ? 'story' : 'stories'} written, {sends}{' '}
            {sends === 1 ? 'dissemination' : 'disseminations'} staged.
            {connectedChannels === 0
              ? ' No channel is connected yet, so nothing leaves — every send is staged in Pending sends until a channel is connected and you release it.'
              : ` ${connectedChannels} of ${channels.length} channels connected; released sends still pass the send safeguard.`}
          </p>
        </div>
      </section>
    </div>
  );
}
