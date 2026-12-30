import { useState, type ReactNode, useEffect, useMemo, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useQuery } from '@tanstack/react-query';
import { api } from './lib/api.js';
import { WebSocketProvider, useWebSocket } from './hooks/useWebSocket.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MissionControl } from './components/MissionControl.js';
import { MissionsDashboard } from './components/MissionsDashboard.js';
import { AgentNetwork } from './components/AgentNetwork.js';
import { TaskBoard } from './components/TaskBoard.js';
import { LogStream } from './components/LogStream.js';
import { ApprovalQueue } from './components/ApprovalQueue.js';
import { QuickChat } from './components/QuickChat.js';
import { FloatingChat } from './components/FloatingChat.js';
import { Settings } from './components/Settings.js';
import { HealthPanel } from './components/HealthPanel.js';
import { PanelErrorBoundary } from './components/PanelErrorBoundary.js';
import { LearningPanel } from './components/LearningPanel.js';
import { PipelinePanel } from './components/PipelinePanel.js';
import { MultiAppPanel } from './components/MultiAppPanel.js';
import { LeadsPanel } from './components/LeadsPanel.js';
import { AtlasCrmPanel } from './components/AtlasCrmPanel.js';
import { ContactsPanel } from './components/ContactsPanel.js';
import { CompaniesPanel, DealsPipelinePanel } from './components/CrmPipelinePanels.js';
import { CrmReportingPanel } from './components/CrmReportingPanel.js';
import { ReportingIntegrationsPanel } from './components/ReportingIntegrationsPanel.js';
import { CrmIntegrationsPanel } from './components/CrmIntegrationsPanel.js';
import { SalesOperationsPanel } from './components/SalesOperationsPanel.js';
import { TerritoryAvailabilityPanel } from './components/TerritoryAvailabilityPanel.js';
import { ControlRoom } from './components/ControlRoom.js';
import { SuggestionsPanel } from './components/SuggestionsPanel.js';
import { ArtifactsPanel } from './components/ArtifactsPanel.js';
import { ScheduledJobsPanel } from './components/ScheduledJobsPanel.js';
import { SpendBurnPanel } from './components/SpendBurnPanel.js';
import { CommandCenter } from './components/CommandCenter.js';
import { BriefingStrip } from './components/BriefingStrip.js';
import { LoginScreen } from './components/LoginScreen.js';
import { PublicLanding } from './components/PublicLanding.js';
import { WebinarDirector } from './components/WebinarDirector.js';
import { WebinarBuilder } from './components/WebinarBuilder.js';
import { WebinarRoom } from './components/WebinarRoom.js';
import { VerifyScalePanel } from './components/VerifyScalePanel.js';
import { PendingSendsPanel } from './components/PendingSendsPanel.js';
import { AiCallConsentPanel } from './components/AiCallConsentPanel.js';
import { PilotApplicationsPanel } from './components/PilotApplicationsPanel.js';
import { NewsroomPanel } from './components/NewsroomPanel.js';
import { OutboundCampaignsPanel } from './components/OutboundCampaignsPanel.js';
import {
  Target,
  Rocket,
  Network,
  Kanban,
  Building2,
  Terminal,
  ShieldCheck,
  Wifi,
  WifiOff,
  LogOut,
  MessageSquare,
  Settings as SettingsIcon,
  Activity,
  GitBranch,
  Menu,
  X,
  Search,
  SlidersHorizontal,
  Brain,
  Package,
  CalendarClock,
  CircleDollarSign,
  ChevronDown,
  MapPinned,
  Presentation,
  Sparkles,
  Scale,
  BookUser,
  Send,
  PhoneCall,
  BarChart3,
  Plug,
  Newspaper,
  Inbox,
} from 'lucide-react';
import { useIsMobile } from './hooks/useIsMobile.js';
import {
  COPILOT_PANEL_EVENT,
  copilotActionTarget,
  describeCopilotAction,
  type CopilotAction,
  type CopilotUiController,
} from './copilot/actions.js';
import { CopilotOverlay, type CopilotOverlayState } from './copilot/CopilotOverlay.js';
import { isCopilotClientFeatureEnabled } from './copilot/feature-flag.js';
import { resolveCopilotAvailability, COPILOT_OPERATOR_SESSION_REQUIRED } from './copilot/availability.js';
import { ApiError } from './lib/api.js';

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000, retry: 2 } },
});

const COPILOT_CLIENT_FLAG_ENABLED = isCopilotClientFeatureEnabled(import.meta.env.VITE_FEATURE_COPILOT);

function waitForCopilotPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function copilotActionPage(action: CopilotAction): string {
  if (action.type === 'openRecord') return 'contacts';
  return action.page;
}

function waitForCopilotPage(page: string, timeoutMs = 1200): Promise<boolean> {
  const startedAt = performance.now();
  return new Promise((resolve) => {
    const check = () => {
      if (document.querySelector(`[data-copilot-page="${CSS.escape(page)}"]`)) {
        resolve(true);
        return;
      }
      if (performance.now() - startedAt >= timeoutMs) {
        resolve(false);
        return;
      }
      requestAnimationFrame(check);
    };
    check();
  });
}

function dispatchCopilotPanelAction(action: Exclude<CopilotAction, { type: 'navigate' }>): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = window.setTimeout(() => {
      if (!settled) reject(new Error(`The ${copilotActionPage(action)} panel did not accept the action.`));
    }, 800);
    window.dispatchEvent(new CustomEvent(COPILOT_PANEL_EVENT, {
      detail: {
        action,
        acknowledge: (result: { ok: boolean; reason?: string }) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timeout);
          if (result.ok) resolve();
          else reject(new Error(result.reason ?? 'The dashboard action was refused.'));
        },
      },
    }));
  });
}

// ─── Mobile detection ─────────────────────────────────────────────────────────

// ─── Status helpers ───────────────────────────────────────────────────────────

const STATUS_DOT: Record<string, string> = {
  idle: 'var(--color-apex-muted)',
  thinking: 'var(--color-apex-signal)',
  acting: 'var(--color-apex-purple)',
  blocked: 'var(--color-apex-orange)',
  error: 'var(--color-apex-red)',
  done: 'var(--color-apex-green)',
};

function liveColor(status: string | undefined): string {
  return STATUS_DOT[status ?? 'idle'] ?? STATUS_DOT.idle;
}

// ─── Signature: live hierarchy spine ──────────────────────────────────────────
// Encodes the real org chart (CEO → CTO/COO), not decorative numbering.

function HierarchySpine({
  agents,
  agentStatuses,
}: {
  agents: { id: string; role: string; name: string; tier: number }[];
  agentStatuses: Record<string, string>;
}) {
  const byRole = useMemo(() => {
    const map: Record<string, { id: string; name: string; status: string }> = {};
    for (const a of agents) {
      const status = agentStatuses[a.id] ?? 'idle';
      map[a.role] = { id: a.id, name: a.name, status };
    }
    return map;
  }, [agents, agentStatuses]);

  const ceo = byRole['CEO'];
  const cto = byRole['CTO'];
  const coo = byRole['COO'];

  const Node = ({
    label,
    status,
    accent,
  }: {
    label: string;
    status?: string;
    accent?: boolean;
  }) => {
    const color = liveColor(status);
    const active = status === 'thinking' || status === 'acting';
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minWidth: 0,
        }}
        title={status ? `${label}: ${status}` : label}
      >
        <span
          style={{
            width: accent ? 9 : 7,
            height: accent ? 9 : 7,
            borderRadius: '50%',
            background: color,
            flexShrink: 0,
            boxShadow: active ? `0 0 0 3px ${color}33` : 'none',
            animation: active ? 'pulse-live 1.8s ease-in-out infinite' : 'none',
          }}
        />
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 10,
            letterSpacing: '0.06em',
            color: accent ? 'var(--color-apex-brass-ink)' : 'var(--color-apex-muted)',
            fontWeight: accent ? 600 : 500,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {label}
        </span>
      </div>
    );
  };

  return (
    <div
      style={{
        marginTop: 14,
        padding: '10px 12px',
        borderRadius: 6,
        background: 'var(--color-apex-card)',
        border: '1px solid var(--color-apex-line)',
      }}
    >
      <div className="apex-eyebrow" style={{ marginBottom: 10 }}>
        Org spine
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Node label="CEO" status={ceo?.status} accent />
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 8,
            paddingLeft: 4,
            borderLeft: '1px solid var(--color-apex-line)',
            marginLeft: 3,
          }}
        >
          <Node label="CTO" status={cto?.status} />
          <Node label="COO" status={coo?.status} />
        </div>
        <div
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 9,
            color: 'var(--color-apex-muted)',
            paddingLeft: 12,
            marginTop: 2,
          }}
        >
          {agents.length > 0 ? `${agents.length} agents seated` : 'Waiting for roster'}
        </div>
      </div>
    </div>
  );
}

// ─── Nav ──────────────────────────────────────────────────────────────────────

type NavItem = {
  id: string;
  label: string;
  icon: ReactNode;
};

type NavGroup = {
  label: string;
  items: NavItem[];
};

function Sidebar({
  active,
  onNavigate,
  onLogout,
  mobileOpen,
  onMobileClose,
  agents,
}: {
  active: string;
  onNavigate: (id: string) => void;
  onLogout: () => void;
  mobileOpen: boolean;
  onMobileClose: () => void;
  agents: { id: string; role: string; name: string; tier: number }[];
}) {
  const { connected, agentStatuses } = useWebSocket();
  const isMobile = useIsMobile();

  // Desk alert: pilot applications nobody has opened yet. Same query (and
  // cache) as the Pilot applications panel, so triaging one clears the badge.
  const pilotApplications = useQuery({
    queryKey: ['pilot-applications'],
    queryFn: () => api.pilot.applications(),
    refetchInterval: 60_000,
    retry: false,
  });
  const pilotNew = (pilotApplications.data?.applications ?? []).filter((row) => row.status === 'new').length;

  // Groups mirror real org concerns — not a flat icon dump
  const [showMore, setShowMore] = useState(false);

  const groups: NavGroup[] = [
    {
      label: 'Command',
      items: [
        { id: 'command', label: 'Command Center', icon: <Target size={16} /> },
        { id: 'chat', label: 'Talk to APEX', icon: <MessageSquare size={16} /> },
        { id: 'approvals', label: 'Approvals', icon: <ShieldCheck size={16} /> },
        { id: 'pending-sends', label: 'Pending sends', icon: <Send size={16} /> },
        { id: 'ai-call-consents', label: 'AI-call consents', icon: <PhoneCall size={16} /> },
        { id: 'verify-scale', label: 'Verify & Scale', icon: <Scale size={16} /> },
      ],
    },
    {
      label: 'Newsroom',
      items: [
        { id: 'newsroom', label: 'Newsroom', icon: <Newspaper size={16} /> },
      ],
    },
    {
      label: 'Revenue',
      items: [
        { id: 'sales-ops', label: 'Revenue Operations', icon: <Rocket size={16} /> },
        { id: 'pilot-applications', label: 'Pilot applications', icon: <Inbox size={16} /> },
        { id: 'leads', label: 'Prospects', icon: <Search size={16} /> },
        { id: 'webinars', label: 'Webinar Director', icon: <Presentation size={16} /> },
        { id: 'webinar-builder', label: 'Webinar Builder', icon: <Sparkles size={16} /> },
        { id: 'reporting', label: 'Reporting', icon: <BarChart3 size={16} /> },
        { id: 'integrations', label: 'Integrations', icon: <Plug size={16} /> },
      ],
    },
    {
      label: 'CRM',
      items: [
        { id: 'atlas-crm', label: 'Atlas CRM', icon: <BookUser size={16} /> },
        { id: 'call-campaigns', label: 'Campaigns', icon: <PhoneCall size={16} /> },
        { id: 'deals', label: 'Pipeline', icon: <CircleDollarSign size={16} /> },
        { id: 'contacts', label: 'Contacts', icon: <BookUser size={16} /> },
        { id: 'companies', label: 'Companies', icon: <Building2 size={16} /> },
        { id: 'territories', label: 'Territories', icon: <MapPinned size={16} /> },
      ],
    },
    {
      label: 'Workforce',
      items: [
        { id: 'agents', label: 'Agent Network', icon: <Network size={16} /> },
        { id: 'tasks', label: 'Work Queue', icon: <Kanban size={16} /> },
        { id: 'logs', label: 'Activity Log', icon: <Terminal size={16} /> },
      ],
    },
  ];

  const moreGroups: NavGroup[] = [
    {
      label: 'Additional workspace',
      items: [
        { id: 'mission', label: 'Mission Control', icon: <Target size={16} /> },
        { id: 'suggestions', label: 'Suggestions', icon: <MessageSquare size={16} /> },
        { id: 'multiapp', label: 'Portfolio', icon: <Package size={16} /> },
      ],
    },
    {
      label: 'Systems & tools',
      items: [
        { id: 'control', label: 'Control Room', icon: <SlidersHorizontal size={16} /> },
        { id: 'artifacts', label: 'Artifacts', icon: <Package size={16} /> },
        { id: 'scheduled', label: 'Calendar / Scheduler', icon: <CalendarClock size={16} /> },
        { id: 'spend', label: 'Spend / Burn', icon: <CircleDollarSign size={16} /> },
        { id: 'health', label: 'Health', icon: <Activity size={16} /> },
        { id: 'learning', label: 'Intelligence', icon: <Brain size={16} /> },
        { id: 'pipeline', label: 'CI/CD', icon: <GitBranch size={16} /> },
        { id: 'settings', label: 'Settings', icon: <SettingsIcon size={16} /> },
      ],
    },
  ];

  const handleNav = (id: string) => {
    onNavigate(id);
    if (isMobile) onMobileClose();
  };

  if (isMobile && !mobileOpen) return null;

  return (
    <>
      {isMobile && mobileOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onMobileClose}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(29, 27, 24, 0.38)',
            zIndex: 40,
          }}
        />
      )}

      <aside
        style={{
          width: isMobile ? 272 : 236,
          flexShrink: 0,
          background: 'var(--color-apex-surface)',
          borderRight: '1px solid var(--color-apex-line)',
          display: 'flex',
          flexDirection: 'column',
          height: '100vh',
          position: isMobile ? 'fixed' : 'sticky',
          top: 0,
          left: 0,
          zIndex: isMobile ? 50 : 'auto',
          ...(isMobile ? { boxShadow: '8px 0 40px rgba(0,0,0,0.45)' } : {}),
        }}
      >
        {/* Brand */}
        <div
          style={{
            padding: '18px 16px 14px',
            borderBottom: '1px solid var(--color-apex-line)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {/* Brand mark — the public page's brass diamond */}
              <span
                aria-hidden="true"
                style={{
                  width: 10,
                  height: 10,
                  border: '1px solid var(--color-apex-brass)',
                  transform: 'rotate(45deg)',
                  position: 'relative',
                  flex: 'none',
                  marginLeft: 4,
                }}
              >
                <span
                  style={{
                    position: 'absolute',
                    inset: 2,
                    display: 'block',
                    background: 'var(--color-apex-brass)',
                  }}
                />
              </span>
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 13,
                    color: 'var(--color-apex-text)',
                    fontFamily: 'var(--font-sans)',
                    fontWeight: 600,
                    letterSpacing: '0.3em',
                    lineHeight: 1.1,
                  }}
                >
                  APEX
                </div>
                <div
                  style={{
                    fontSize: 10,
                    color: 'var(--color-apex-muted)',
                    fontFamily: 'var(--font-mono)',
                    marginTop: 1,
                  }}
                >
                  Autonomous workforce
                </div>
              </div>
            </div>
            {isMobile && (
              <button
                onClick={onMobileClose}
                aria-label="Close menu"
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: 'var(--color-apex-muted)',
                  cursor: 'pointer',
                  padding: 4,
                }}
              >
                <X size={20} />
              </button>
            )}
          </div>

          {/* Link status */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              marginTop: 12,
              padding: '5px 10px',
              borderRadius: 4,
              background: connected ? 'rgba(106,159,120,0.1)' : 'rgba(196,92,102,0.1)',
              border: `1px solid ${connected ? 'rgba(106,159,120,0.28)' : 'rgba(196,92,102,0.28)'}`,
            }}
          >
            {connected ? (
              <Wifi size={12} color="var(--color-apex-green)" />
            ) : (
              <WifiOff size={12} color="var(--color-apex-red)" />
            )}
            <span
              style={{
                fontSize: 10,
                fontWeight: 600,
                fontFamily: 'var(--font-mono)',
                letterSpacing: '0.08em',
                color: connected ? 'var(--color-apex-green)' : 'var(--color-apex-red)',
              }}
            >
              {connected ? 'LIVE' : 'RECONNECTING'}
            </span>
          </div>

          {/* Signature element */}
          <HierarchySpine agents={agents} agentStatuses={agentStatuses} />
        </div>

        {/* Grouped nav */}
        <nav
          style={{
            flex: 1,
            padding: '10px 8px 16px',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          {groups.map((group) => (
            <div key={group.label}>
              <div
                className="apex-eyebrow"
                style={{ padding: '0 10px 6px' }}
              >
                {group.label}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {group.items.map((item) => {
                  const isActive = active === item.id;
                  return (
                    <button
                      key={item.id}
                      id={`nav-${item.id}`}
                      onClick={() => handleNav(item.id)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        padding: isMobile ? '11px 12px' : '8px 12px',
                        borderRadius: 5,
                        border: 'none',
                        cursor: 'pointer',
                        background: isActive ? 'var(--color-apex-brass-soft)' : 'transparent',
                        color: isActive ? 'var(--color-apex-brass-ink)' : 'var(--color-apex-muted)',
                        fontFamily: 'var(--font-sans)',
                        fontSize: isMobile ? 14 : 13,
                        fontWeight: isActive ? 600 : 450,
                        transition: 'background 0.12s, color 0.12s',
                        width: '100%',
                        textAlign: 'left',
                        borderLeft: isActive
                          ? '2px solid var(--color-apex-brass)'
                          : '2px solid transparent',
                      }}
                      onMouseEnter={(e) => {
                        if (!isActive) {
                          e.currentTarget.style.background = 'rgba(244, 241, 234, 0.068)';
                          e.currentTarget.style.color = 'var(--color-apex-text)';
                        }
                      }}
                      onMouseLeave={(e) => {
                        if (!isActive) {
                          e.currentTarget.style.background = 'transparent';
                          e.currentTarget.style.color = 'var(--color-apex-muted)';
                        }
                      }}
                    >
                      {item.icon}
                      {item.label}
                      {item.id === 'pilot-applications' && pilotNew > 0 && (
                        <span
                          aria-hidden="true"
                          title={`${pilotNew} new`}
                          style={{
                            marginLeft: 'auto',
                            minWidth: 18,
                            padding: '1px 6px',
                            borderRadius: 9,
                            background: 'var(--color-apex-brass)',
                            color: 'var(--color-apex-surface)',
                            fontFamily: 'var(--font-mono)',
                            fontSize: 10,
                            fontWeight: 600,
                            lineHeight: '16px',
                            textAlign: 'center',
                          }}
                        >
                          {pilotNew > 99 ? '99+' : pilotNew}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          <button
            onClick={() => setShowMore((open) => !open)}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              margin: '2px 10px 0',
              padding: '8px 0',
              color: 'var(--color-apex-muted)',
              border: 0,
              borderTop: '1px solid var(--color-apex-line)',
              background: 'transparent',
              fontFamily: 'var(--font-mono)',
              fontSize: 9,
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              cursor: 'pointer',
            }}
          >
            More systems
            <ChevronDown size={14} style={{ transform: showMore ? 'rotate(180deg)' : 'none' }} />
          </button>
          {showMore && moreGroups.map((group) => (
            <div key={group.label}>
              <div className="apex-eyebrow" style={{ padding: '0 10px 6px' }}>{group.label}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {group.items.map((item) => {
                  const isActive = active === item.id;
                  return (
                    <button
                      key={item.id}
                      id={`nav-${item.id}`}
                      onClick={() => handleNav(item.id)}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 10,
                        padding: isMobile ? '11px 12px' : '8px 12px',
                        borderRadius: 5, border: 'none', cursor: 'pointer',
                        background: isActive ? 'var(--color-apex-brass-soft)' : 'transparent',
                        color: isActive ? 'var(--color-apex-brass-ink)' : 'var(--color-apex-muted)',
                        fontFamily: 'var(--font-sans)', fontSize: isMobile ? 14 : 13,
                        fontWeight: isActive ? 600 : 450, width: '100%', textAlign: 'left',
                        borderLeft: isActive ? '2px solid var(--color-apex-brass)' : '2px solid transparent',
                      }}
                    >
                      {item.icon}{item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* Footer */}
        <div
          style={{
            padding: '12px 14px',
            borderTop: '1px solid var(--color-apex-line)',
            fontSize: 10,
            color: 'var(--color-apex-muted)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <div style={{ fontFamily: 'var(--font-mono)' }}>v1.0 · desk</div>
          <button
            onClick={onLogout}
            title="Log out"
            aria-label="Log out"
            style={{
              background: 'transparent',
              border: 'none',
              cursor: 'pointer',
              color: 'var(--color-apex-muted)',
              padding: 6,
              borderRadius: 5,
              display: 'flex',
              alignItems: 'center',
              transition: 'all 0.15s',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'rgba(196,92,102,0.12)';
              e.currentTarget.style.color = 'var(--color-apex-red)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'transparent';
              e.currentTarget.style.color = 'var(--color-apex-muted)';
            }}
          >
            <LogOut size={15} />
          </button>
        </div>
      </aside>
    </>
  );
}

// ─── Mobile bottom bar ────────────────────────────────────────────────────────

function MobileBottomBar({
  active,
  onNavigate,
}: {
  active: string;
  onNavigate: (id: string) => void;
}) {
  const quickNav = [
    { id: 'command', icon: <Target size={20} />, label: 'Command' },
    { id: 'sales-ops', icon: <Rocket size={20} />, label: 'Revenue' },
    { id: 'call-campaigns', icon: <PhoneCall size={20} />, label: 'Campaigns' },
    { id: 'approvals', icon: <ShieldCheck size={20} />, label: 'Approvals' },
    { id: 'agents', icon: <Network size={20} />, label: 'Workforce' },
    { id: 'settings', icon: <SettingsIcon size={20} />, label: 'Settings' },
  ];

  return (
    <div
      style={{
        position: 'fixed',
        bottom: 0,
        left: 0,
        right: 0,
        background: 'rgba(8, 9, 11, 0.9)',
        backdropFilter: 'blur(16px)',
        borderTop: '1px solid var(--color-apex-line)',
        boxShadow: 'inset 0 1px 0 rgba(201, 162, 106, 0.32)',
        display: 'flex',
        justifyContent: 'space-around',
        padding: '6px 0 max(6px, env(safe-area-inset-bottom))',
        zIndex: 30,
      }}
    >
      {quickNav.map((item) => {
        const isActive = active === item.id;
        return (
          <button
            key={item.id}
            onClick={() => onNavigate(item.id)}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 2,
              padding: '6px 12px',
              background: 'transparent',
              border: 'none',
              cursor: 'pointer',
              color: isActive ? 'var(--color-apex-brass-ink)' : 'var(--color-apex-muted)',
              fontFamily: 'var(--font-sans)',
              fontSize: 9,
              fontWeight: isActive ? 600 : 400,
              transition: 'color 0.15s',
              minWidth: 48,
            }}
          >
            {item.icon}
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

// ─── Main app ─────────────────────────────────────────────────────────────────

/** Compose the authenticated dashboard shell and its navigable panels. */
function AppContent({ onLogout }: { onLogout: () => void }) {
  const [activePage, applyActivePage] = useState('command');
  const [crmRecord, setCrmRecord] = useState<{ page: 'contacts' | 'companies'; id: string } | null>(null);
  const setActivePage = useCallback((page: string) => {
    setCrmRecord(null);
    applyActivePage(page);
  }, []);
  const openCrmRecord = (page: 'contacts' | 'companies', id: string) => {
    setCrmRecord({ page, id });
    applyActivePage(page);
  };
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [copilotActive, setCopilotActive] = useState(false);
  const [copilotBusy, setCopilotBusy] = useState(false);
  const [copilotOverlay, setCopilotOverlay] = useState<CopilotOverlayState | null>(null);
  const copilotSessionRef = useRef(crypto.randomUUID());
  const copilotRunRef = useRef(0);
  const copilotActiveRef = useRef(false);
  const isMobile = useIsMobile();
  const copilotStatus = useQuery({
    queryKey: ['copilot-status'],
    queryFn: () => api.chat.copilotStatus(),
    enabled: COPILOT_CLIENT_FLAG_ENABLED,
    staleTime: 60_000,
    // A 403 here is a settled answer — this device holds no operator session —
    // and retrying it only delays the "sign in again" control behind two
    // pointless round trips. Anything else still gets the default retries.
    retry: (attempt, error) =>
      !(error instanceof ApiError && error.status === COPILOT_OPERATOR_SESSION_REQUIRED) && attempt < 2,
  });
  const copilotAvailability = resolveCopilotAvailability({
    clientFlagEnabled: COPILOT_CLIENT_FLAG_ENABLED,
    status: copilotStatus.data,
    errorStatus: copilotStatus.error instanceof ApiError ? copilotStatus.error.status : null,
  });
  const copilotAvailable = copilotAvailability === 'ready';
  // Enabled, but this browser has no operator session: the operator can fix
  // that with a sign-in, so the chat offers exactly that instead of silently
  // rendering no Copilot control at all.
  const copilotNeedsSignIn = copilotAvailability === 'needs-sign-in';

  const stopCopilot = useCallback((reason?: string) => {
    copilotRunRef.current += 1;
    if (copilotActiveRef.current) {
      copilotActiveRef.current = false;
      void api.chat.auditCopilotSession(
        copilotSessionRef.current, 'stopped', reason,
      ).catch(() => undefined);
    }
    setCopilotActive(false);
    setCopilotBusy(false);
    setCopilotOverlay(null);
  }, []);

  const startCopilot = useCallback(() => {
    if (!copilotAvailable) return;
    copilotSessionRef.current = crypto.randomUUID();
    copilotRunRef.current += 1;
    copilotActiveRef.current = true;
    void api.chat.auditCopilotSession(
      copilotSessionRef.current, 'started',
    ).catch(() => undefined);
    setCopilotActive(true);
  }, [copilotAvailable]);

  const executeCopilotActions = useCallback(
    async (actions: CopilotAction[], narrate: (message: string) => void) => {
      if (!copilotActive || !copilotAvailable || actions.length === 0) return;
      const run = ++copilotRunRef.current;
      setCopilotBusy(true);
      for (const action of actions) {
        if (copilotRunRef.current !== run) break;
        const description = describeCopilotAction(action);
        narrate(`Apex Copilot · ${description}…`);
        try {
          const initialTarget = copilotActionTarget(action);
          if (action.type === 'navigate') {
            setCopilotOverlay({ selector: initialTarget, label: description, sequence: Date.now() });
          }
          const actionPage = copilotActionPage(action);
          setActivePage(actionPage);
          setMobileMenuOpen(false);
          await waitForCopilotPaint();
          const pageReady = await waitForCopilotPage(actionPage);
          if (!pageReady) throw new Error(`The ${actionPage} panel did not become ready.`);
          if (copilotRunRef.current !== run) break;

          if (action.type !== 'navigate') {
            await dispatchCopilotPanelAction(action);
            await waitForCopilotPaint();
            setCopilotOverlay({
              selector: copilotActionTarget(action),
              label: description,
              sequence: Date.now(),
            });
          }
          await new Promise((resolve) => window.setTimeout(resolve, 650));
          if (copilotRunRef.current !== run) break;
          await api.chat.auditCopilotAction(copilotSessionRef.current, action, 'executed');
          narrate(`Apex Copilot · Done: ${description.toLowerCase()}.`);
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'Action failed';
          await api.chat.auditCopilotAction(
            copilotSessionRef.current, action, 'failed', reason,
          ).catch(() => undefined);
          narrate(`Apex Copilot · Could not complete that step: ${reason}`);
          break;
        } finally {
          if (copilotRunRef.current === run) setCopilotOverlay(null);
        }
      }
      if (copilotRunRef.current === run) setCopilotBusy(false);
    },
    [copilotActive, copilotAvailable, setActivePage],
  );

  useEffect(() => {
    if (!copilotAvailable && copilotActive) stopCopilot('Feature became unavailable');
  }, [copilotActive, copilotAvailable, stopCopilot]);

  useEffect(() => {
    if (!copilotActive) return;
    const stopForManualInput = (event: Event) => {
      if (!event.isTrusted) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[data-copilot-control]')) return;
      stopCopilot('Paused because Matthew took manual control');
    };
    window.addEventListener('pointerdown', stopForManualInput, true);
    window.addEventListener('keydown', stopForManualInput, true);
    return () => {
      window.removeEventListener('pointerdown', stopForManualInput, true);
      window.removeEventListener('keydown', stopForManualInput, true);
    };
  }, [copilotActive, stopCopilot]);

  const copilotController = useMemo<CopilotUiController>(() => ({
    available: copilotAvailable,
    active: copilotActive,
    busy: copilotBusy,
    sessionId: copilotSessionRef.current,
    start: startCopilot,
    stop: stopCopilot,
    execute: executeCopilotActions,
  }), [
    copilotActive, copilotAvailable, copilotBusy, executeCopilotActions, startCopilot, stopCopilot,
  ]);

  const { data: agents = [] } = useQuery({
    queryKey: ['agents'],
    queryFn: () => api.agents.list(),
    refetchInterval: 15000,
  });

  const pages: Record<string, ReactNode> = {
    command: (
      <>
        <BriefingStrip />
        <CommandCenter agents={agents} onNavigate={setActivePage} />
      </>
    ),
    chat: <QuickChat />,
    mission: <MissionsDashboard />,
    agents: <AgentNetwork agents={agents} />,
    tasks: <TaskBoard />,
    newsroom: <NewsroomPanel />,
    'sales-ops': <SalesOperationsPanel />,
    leads: <LeadsPanel />,
    'atlas-crm': <AtlasCrmPanel onNavigate={setActivePage} onOpenContact={(id) => openCrmRecord('contacts', id)} />,
    'call-campaigns': <OutboundCampaignsPanel />,
    contacts: <ContactsPanel initialContactId={crmRecord?.page === 'contacts' ? crmRecord.id : undefined} />,
    deals: <DealsPipelinePanel onOpenCompany={(id) => openCrmRecord('companies', id)} />,
    companies: <CompaniesPanel initialCompanyId={crmRecord?.page === 'companies' ? crmRecord.id : undefined} />,
    territories: <TerritoryAvailabilityPanel />,
    webinars: <WebinarDirector />,
    'webinar-builder': <WebinarBuilder />,
    reporting: (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 24, minWidth: 0 }}>
        <CrmReportingPanel />
        <ReportingIntegrationsPanel />
      </div>
    ),
    integrations: <CrmIntegrationsPanel />,
    control: <ControlRoom />,
    artifacts: <ArtifactsPanel />,
    scheduled: <ScheduledJobsPanel />,
    spend: <SpendBurnPanel />,
    suggestions: <SuggestionsPanel />,
    logs: (
      <div
        className="glass-card"
        style={{
          height: isMobile ? 'calc(100vh - 160px)' : 'calc(100vh - 120px)',
          overflow: 'hidden',
        }}
      >
        <LogStream />
      </div>
    ),
    approvals: <ApprovalQueue />,
    'pending-sends': <PendingSendsPanel />,
    'ai-call-consents': <AiCallConsentPanel />,
    'pilot-applications': <PilotApplicationsPanel />,
    'verify-scale': <VerifyScalePanel />,
    health: <HealthPanel />,
    learning: <LearningPanel />,
    pipeline: <PipelinePanel />,
    multiapp: <MultiAppPanel />,
    settings: <Settings />,
  };

  // Plain titles — no emoji decoration
  const pageTitles: Record<string, { title: string; kicker: string }> = {
    command: { title: 'Command Center', kicker: 'APEX' },
    chat: { title: 'Talk to APEX', kicker: 'Command' },
    mission: { title: 'Mission Control', kicker: 'Command' },
    agents: { title: 'Agent Network', kicker: 'Workforce' },
    tasks: { title: 'Task Board', kicker: 'Workforce' },
    newsroom: { title: 'Newsroom', kicker: 'Newsroom' },
    'sales-ops': { title: 'Revenue Operations', kicker: 'Revenue' },
    leads: { title: 'Prospects', kicker: 'Revenue' },
    'atlas-crm': { title: 'Atlas CRM', kicker: 'CRM' },
    'call-campaigns': { title: 'Campaigns', kicker: 'CRM' },
    contacts: { title: 'Contacts', kicker: 'Revenue' },
    deals: { title: 'Pipeline', kicker: 'Revenue' },
    companies: { title: 'Companies', kicker: 'Revenue' },
    territories: { title: 'Territory Availability', kicker: 'Revenue' },
    webinars: { title: 'Webinar Director', kicker: 'Revenue' },
    'webinar-builder': { title: 'Webinar Builder', kicker: 'Revenue' },
    reporting: { title: 'Reporting', kicker: 'Revenue' },
    integrations: { title: 'Marketing Integrations', kicker: 'Revenue' },
    control: { title: 'Control Room', kicker: 'Systems' },
    artifacts: { title: 'Artifacts', kicker: 'Systems' },
    scheduled: { title: 'Calendar / Scheduler', kicker: 'Systems' },
    spend: { title: 'Spend / Burn Rate', kicker: 'Systems' },
    suggestions: { title: 'Suggestions', kicker: 'Systems & tools' },
    logs: { title: 'Log Stream', kicker: 'Workforce' },
    approvals: { title: 'Approval Queue', kicker: 'Command' },
    'pending-sends': { title: 'Pending sends', kicker: 'Command' },
    'ai-call-consents': { title: 'AI-call consents', kicker: 'Command' },
    'pilot-applications': { title: 'Pilot applications', kicker: 'Revenue' },
    'verify-scale': { title: 'Verify & Scale', kicker: 'Growth control' },
    health: { title: 'System Health', kicker: 'Systems' },
    learning: { title: 'Intelligence', kicker: 'Systems' },
    pipeline: { title: 'CI/CD Pipeline', kicker: 'Systems' },
    multiapp: { title: 'Portfolio', kicker: 'Systems & tools' },
    settings: { title: 'Settings', kicker: 'Systems' },
  };

  useEffect(() => {
    const onNavigate = (event: Event) => {
      const page = (event as CustomEvent<{ page?: string }>).detail?.page;
      if (page === 'pending-sends') setActivePage(page);
    };
    window.addEventListener('apex:navigate', onNavigate);
    return () => window.removeEventListener('apex:navigate', onNavigate);
  }, []);

  const meta = pageTitles[activePage] ?? { title: activePage, kicker: '' };

  return (
    <div
      className="apex-app-ground"
      style={{
        display: 'flex',
        minHeight: '100vh',
      }}
    >
      <AnimatePresence>
        <Sidebar
          active={activePage}
          onNavigate={setActivePage}
          onLogout={onLogout}
          mobileOpen={mobileMenuOpen}
          onMobileClose={() => setMobileMenuOpen(false)}
          agents={agents}
        />
      </AnimatePresence>

      <main
        style={{
          flex: 1,
          // Without an explicit min-width a flex item defaults to min-width:auto,
          // so wide chat content pushes <main> past the viewport on mobile.
          minWidth: 0,
          maxWidth: '100%',
          // overflowY only: `overflow: auto` also enabled a horizontal swipe
          // inside <main> whenever any content ran wide, which read as the
          // page "running off the side" of the phone. Vertical scrolling still
          // works; stray wide content is clipped instead of swipeable.
          overflowY: 'auto',
          overflowX: 'hidden',
          paddingBottom: isMobile ? 72 : 0,
        }}
      >
        <header
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 10,
            padding: isMobile ? '12px 16px' : '14px 28px',
            background: 'rgba(8, 9, 11, 0.82)',
            backdropFilter: 'blur(16px) saturate(1.1)',
            borderBottom: '1px solid var(--color-apex-line)',
            boxShadow: 'inset 0 1px 0 rgba(201, 162, 106, 0.5)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          {isMobile && (
            <button
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open menu"
              style={{
                background: 'transparent',
                border: '1px solid var(--color-apex-line)',
                borderRadius: 6,
                padding: 8,
                cursor: 'pointer',
                color: 'var(--color-apex-text)',
                display: 'flex',
                alignItems: 'center',
                flexShrink: 0,
              }}
            >
              <Menu size={18} />
            </button>
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            {!isMobile && meta.kicker && (
              <div className="apex-eyebrow" style={{ marginBottom: 2 }}>
                {meta.kicker}
              </div>
            )}
            <h1
              className="apex-display"
              style={{
                margin: 0,
                fontSize: isMobile ? 18 : 22,
                color: 'var(--color-apex-text)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontWeight: 500,
              }}
            >
              {meta.title}
            </h1>
          </div>
          <div
            style={{
              fontSize: 11,
              color: 'var(--color-apex-muted)',
              fontFamily: 'var(--font-mono)',
              flexShrink: 0,
              display: isMobile ? 'none' : 'block',
            }}
          >
            {new Date().toLocaleDateString('en-US', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
            })}
          </div>
        </header>

        <div style={{ padding: isMobile ? '16px' : '24px 28px' }}>
          <AnimatePresence mode="wait">
            <motion.div
              key={activePage}
              data-copilot-page={activePage}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.18 }}
            >
              {/* Keyed on the page so navigating away clears a crash rather than
                  stranding the operator on an error they cannot leave. Without
                  a boundary here React unmounts the whole tree on any panel
                  throw, and the dashboard goes white with the reason only in
                  the console. */}
              <PanelErrorBoundary key={activePage} name={meta.title}>
                {pages[activePage]}
              </PanelErrorBoundary>
            </motion.div>
          </AnimatePresence>
        </div>
      </main>

      {isMobile && (
        <MobileBottomBar active={activePage} onNavigate={setActivePage} />
      )}

      {/* The chat floats ABOVE the page swap and is mounted ONCE — it never
          unmounts when activePage changes, so the conversation and any live
          voice call survive navigation. It receives the page Don is viewing
          so the agent knows what's on his screen. */}
      <FloatingChat
        pageId={activePage}
        pageTitle={meta.title}
        copilot={copilotController}
        copilotNeedsSignIn={copilotNeedsSignIn}
        onCopilotSignIn={onLogout}
      />
      <CopilotOverlay state={copilotOverlay} />
    </div>
  );
}

export default function App() {
  const publicWebinarMatch = window.location.pathname.match(/^\/webinar\/([^/?#]+)/);
  const publicWebinarSlug = publicWebinarMatch?.[1] ? decodeURIComponent(publicWebinarMatch[1]) : null;
  const [authed, setAuthed] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [showLogin, setShowLogin] = useState<boolean>(false);

  useEffect(() => {
    const token = localStorage.getItem('apex_token');
    if (!token) {
      setLoading(false);
      return;
    }

    // A stored token is not a session. APEX_ADMIN_TOKEN is a long-lived
    // deployment secret, so a token minted under a previous value survives in
    // localStorage and used to satisfy this check on its own — the dashboard
    // rendered in full and then every data call came back 401, which looks
    // like "loaded but empty" rather than "logged out".
    let cancelled = false;
    fetch('/api/auth/verify', {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (cancelled) return;
        if (res.ok) {
          setAuthed(true);
        } else if (res.status === 401) {
          localStorage.removeItem('apex_token');
          localStorage.removeItem('apex_operator_session');
        } else {
          // Server trouble that is not a rejection — keep the session and let
          // the panels surface the real error.
          setAuthed(true);
        }
      })
      .catch(() => {
        // Offline or a transient network fault should not sign anyone out.
        if (!cancelled) setAuthed(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Any API call that comes back 401 clears the token and reports it here, so a
  // token invalidated while the tab is open returns to the login screen instead
  // of leaving empty panels behind.
  useEffect(() => {
    const onUnauthorized = () => {
      setAuthed(false);
      setShowLogin(true);
    };
    window.addEventListener('apex:unauthorized', onUnauthorized);
    return () => window.removeEventListener('apex:unauthorized', onUnauthorized);
  }, []);

  const handleLogout = () => {
    localStorage.removeItem('apex_token');
    localStorage.removeItem('apex_operator_session');
    setAuthed(false);
    setShowLogin(true);
  };

  if (publicWebinarSlug) {
    return <WebinarRoom slug={publicWebinarSlug} />;
  }

  if (loading) {
    return (
      <div
        style={{
          minHeight: '100vh',
          background: 'var(--color-apex-bg)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <div
          style={{
            color: 'var(--color-apex-brass-ink)',
            fontFamily: 'var(--font-mono)',
            fontSize: 13,
            letterSpacing: '0.08em',
          }}
        >
          Opening desk…
        </div>
      </div>
    );
  }

  if (!authed) {
    if (showLogin) {
      return (
        <LoginScreen
          onLogin={() => {
            setAuthed(true);
            setShowLogin(false);
          }}
          onBack={() => setShowLogin(false)}
        />
      );
    }

    return <PublicLanding onOperatorLogin={() => setShowLogin(true)} />;
  }

  return (
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider>
        <AppContent onLogout={handleLogout} />
      </WebSocketProvider>
    </QueryClientProvider>
  );
}
