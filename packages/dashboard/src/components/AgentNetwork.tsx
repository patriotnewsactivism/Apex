import { motion } from 'framer-motion';
import type { Agent } from '../lib/api.js';
import { useWebSocket } from '../hooks/useWebSocket.js';
import { WorkforcePanel } from './WorkforcePanel.js';

type RoutedAgent = Agent & { routeLabel?: string };

/* Hierarchy ink: brass for authority, signal for eng live, green for ops */
const ROLE_COLORS: Record<string, string> = {
  CEO: '#7d5f36',
  CTO: '#2f6f7f',
  COO: '#3d7550',
  LEAD_DEV: '#5f529e',
  FRONTEND: '#2f6f7f',
  BACKEND: '#2f6f7f',
  DEVOPS: '#2f6f7f',
  QA: '#7d6218',
  RESEARCH: '#3d7550',
  DOCS: '#3d7550',
  OPS: '#3d7550',
  SALES: '#7d5f36',
  MARKETING: '#7d5f36',
  CUSTOMER_SUCCESS: '#3d7550',
  QA_DIRECTOR: '#7d6218',
};

const STATUS_COLORS: Record<string, string> = {
  idle: '#8a909c',
  thinking: '#2f6f7f',
  acting: '#5f529e',
  blocked: '#8f5a22',
  error: '#a23b4a',
  done: '#3d7550',
};

function StatusDot({ status }: { status: string }) {
  const color = STATUS_COLORS[status] ?? 'var(--color-apex-muted)';
  const isPulsing = status === 'thinking' || status === 'acting';
  return (
    <span
      style={{
        display: 'inline-block',
        width: 8,
        height: 8,
        borderRadius: '50%',
        backgroundColor: color,
        boxShadow: `0 0 8px ${color}`,
        animation: isPulsing ? 'pulse-cyan 1.5s ease-in-out infinite' : 'none',
        flexShrink: 0,
      }}
    />
  );
}

function AgentCard({ agent }: { agent: RoutedAgent }) {
  const { agentStatuses } = useWebSocket();
  const liveStatus = agentStatuses[agent.id] ?? agent.liveStatus ?? agent.status;
  const roleColor = ROLE_COLORS[agent.role] ?? '#5f6672';

  return (
    <motion.div
      className="glass-card"
      style={{ padding: '14px 16px' }}
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.3 }}
      whileHover={{ scale: 1.02 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        <StatusDot status={liveStatus} />
        <span
          style={{
            fontSize: 11,
            fontWeight: 700,
            letterSpacing: '0.08em',
            color: roleColor,
            fontFamily: 'var(--font-mono)',
          }}
        >
          {agent.role}
        </span>
        <span
          style={{
            marginLeft: 'auto',
            fontSize: 10,
            color: STATUS_COLORS[liveStatus] ?? 'var(--color-apex-muted)',
            fontFamily: 'var(--font-mono)',
            textTransform: 'uppercase',
          }}
        >
          {liveStatus}
        </span>
      </div>
      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--color-apex-text)' }}>
        {agent.name}
      </div>
      <div style={{ fontSize: 11, color: 'var(--color-apex-muted)', marginTop: 4, fontFamily: 'var(--font-mono)' }}>
        {agent.model} · {agent.provider}
      </div>
      {agent.routeLabel && (
        <div
          title={agent.routeLabel}
          style={{
            fontSize: 9,
            lineHeight: 1.45,
            color: 'var(--color-apex-muted)',
            opacity: 0.8,
            marginTop: 5,
            fontFamily: 'var(--font-mono)',
            overflowWrap: 'anywhere',
          }}
        >
          {agent.routeLabel}
        </div>
      )}
    </motion.div>
  );
}

interface AgentNetworkProps {
  agents: RoutedAgent[];
}

export function AgentNetwork({ agents }: AgentNetworkProps) {
  const tiers: Record<number, RoutedAgent[]> = {};
  for (const a of agents) {
    if (!tiers[a.tier]) tiers[a.tier] = [];
    tiers[a.tier].push(a);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {[0, 1, 2, 3].map((tier) => {
        const tierAgents = tiers[tier] ?? [];
        if (tierAgents.length === 0) return null;
        const tierLabel = ['Tier 0 · Executive', 'Tier 1 · C-Suite', 'Tier 2 · Leads', 'Tier 3 · Specialists'][tier];
        return (
          <div key={tier}>
            <div
              className="apex-eyebrow"
              style={{
                marginBottom: 10,
                paddingLeft: `${tier * 16}px`,
                display: 'flex',
                alignItems: 'center',
                gap: 10,
              }}
            >
              <span
                style={{
                  flex: 1,
                  height: 1,
                  background: 'var(--color-apex-line)',
                  maxWidth: tier === 0 ? 0 : 24,
                }}
              />
              {tierLabel}
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, 200px), 1fr))`,
                gap: 10,
                paddingLeft: `${tier * 20}px`,
              }}
            >
              {tierAgents.map((a) => (
                <AgentCard key={a.id} agent={a} />
              ))}
            </div>
          </div>
        );
      })}
      <WorkforcePanel />
    </div>
  );
}
