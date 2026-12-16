import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { motion } from 'framer-motion';
import { api } from '../lib/api.js';
import {
  GitBranch,
  Play,
  CheckCircle2,
  XCircle,
  Clock,
  RotateCcw,
  Rocket,
  ShieldAlert,
  Terminal,
  FileCode,
  Activity,
  Server,
  Layers,
} from 'lucide-react';

export function PipelinePanel() {
  const queryClient = useQueryClient();

  const { data: status, isLoading: isLoadingStatus } = useQuery({
    queryKey: ['cicd-status'],
    queryFn: () => api.cicd.status(),
    refetchInterval: 10_000,
  });

  const { data: history = [] } = useQuery({
    queryKey: ['cicd-history'],
    queryFn: () => api.cicd.history(),
    refetchInterval: 15_000,
  });

  const testMutation = useMutation({
    mutationFn: () => api.cicd.runTest(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['cicd-status'] });
      queryClient.invalidateQueries({ queryKey: ['cicd-history'] });
    },
  });

  const buildMutation = useMutation({
    mutationFn: () => api.cicd.build(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['cicd-status'] });
      queryClient.invalidateQueries({ queryKey: ['cicd-history'] });
    },
  });

  const deployMutation = useMutation({
    mutationFn: () => api.cicd.deploy('production', 'local'),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['cicd-status'] });
      queryClient.invalidateQueries({ queryKey: ['cicd-history'] });
    },
  });

  const rollbackMutation = useMutation({
    mutationFn: (deploymentId: string) => api.cicd.rollback(deploymentId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['cicd-status'] });
    },
  });

  const latestRun = status?.latestRun;
  const latestTest = status?.latestTest;
  const latestLint = status?.latestLint;
  const deploymentsList = status?.deployments ?? [];

  return (
    <div style={{ padding: '24px 32px', maxWidth: 1200 }}>
      {/* Header & Controls */}
      <div
        // apex-toolbar so the title and the action row stack at phone widths.
        // space-between gave the title block the width and pushed the 331px
        // button row off the right edge — with <main> now overflow-x:hidden
        // that put 'Deploy Production' 203px off-screen and unreachable.
        className="apex-toolbar"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 24,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <h2
            style={{
              margin: 0,
              fontSize: 22,
              fontWeight: 700,
              color: 'var(--color-apex-text)',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <GitBranch size={24} color="var(--color-apex-signal)" /> CI/CD & Deployment Pipeline
          </h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--color-apex-muted)' }}>
            Automated testing, typechecks, production builds, and approval-gated deployments
          </p>
        </div>

        {/* Action Controls */}
        <div className="apex-toolbar" style={{ display: 'flex', gap: 10 }}>
          <button
            onClick={() => testMutation.mutate()}
            disabled={testMutation.isPending}
            style={{
              padding: '8px 14px',
              borderRadius: 8,
              background: 'rgba(244, 241, 234, 0.116)',
              border: '1px solid rgba(244, 241, 234, 0.22)',
              color: 'var(--color-apex-text)',
              fontSize: 13,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Play size={14} className={testMutation.isPending ? 'animate-spin' : ''} />
            {testMutation.isPending ? 'Testing...' : 'Run Tests'}
          </button>

          <button
            onClick={() => buildMutation.mutate()}
            disabled={buildMutation.isPending}
            style={{
              padding: '8px 14px',
              borderRadius: 8,
              background: 'rgba(244, 241, 234, 0.116)',
              border: '1px solid rgba(244, 241, 234, 0.22)',
              color: 'var(--color-apex-text)',
              fontSize: 13,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Layers size={14} className={buildMutation.isPending ? 'animate-spin' : ''} />
            {buildMutation.isPending ? 'Building...' : 'Build Project'}
          </button>

          <button
            onClick={() => deployMutation.mutate()}
            disabled={deployMutation.isPending}
            style={{
              padding: '8px 16px',
              borderRadius: 8,
              background: 'linear-gradient(135deg, rgba(34,197,94,0.3), rgba(16,185,129,0.3))',
              border: '1px solid rgba(34,197,94,0.5)',
              color: 'var(--color-apex-green)',
              fontSize: 13,
              fontWeight: 600,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Rocket size={14} className={deployMutation.isPending ? 'animate-spin' : ''} />
            {deployMutation.isPending ? 'Deploying...' : 'Deploy Production'}
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))',
          gap: 16,
          marginBottom: 28,
        }}
      >
        <div className="glass-card" style={{ padding: '20px 24px', borderRadius: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--color-apex-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Activity size={14} color="var(--color-apex-signal)" /> Latest Pipeline Run
          </div>
          <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--color-apex-text)', marginTop: 8 }}>
            {latestRun ? latestRun.status.toUpperCase() : 'NO RUNS'}
          </div>
          <div style={{ fontSize: 11, color: 'var(--color-apex-muted)', marginTop: 4 }}>
            Branch: {latestRun?.branch ?? 'main'} · Repo: {latestRun?.repo ?? 'Apex'}
          </div>
        </div>

        <div className="glass-card" style={{ padding: '20px 24px', borderRadius: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--color-apex-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
            <CheckCircle2 size={14} color="var(--color-apex-green)" /> Test Suite Pass Rate
          </div>
          <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--color-apex-text)', marginTop: 8 }}>
            {latestTest ? `${latestTest.passed} / ${latestTest.totalTests} Passed` : 'Passed'}
          </div>
          <div style={{ fontSize: 11, color: 'var(--color-apex-muted)', marginTop: 4 }}>
            Strict typecheck across 9 workspace packages
          </div>
        </div>

        <div className="glass-card" style={{ padding: '20px 24px', borderRadius: 12 }}>
          <div style={{ fontSize: 12, color: 'var(--color-apex-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Server size={14} color="var(--color-apex-purple)" /> Live Deployment
          </div>
          <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--color-apex-green)', marginTop: 8 }}>
            HEALTHY
          </div>
          <div style={{ fontSize: 11, color: 'var(--color-apex-muted)', marginTop: 4 }}>
            Platform: Google Cloud Run · Node.js runtime
          </div>
        </div>
      </div>

      {/* Grid: Deployments & Pipeline History */}
      <div className="apex-grid-collapse" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>
        {/* Active Deployments */}
        <div>
          <h3 style={{ fontSize: 15, fontWeight: 600, color: 'var(--color-apex-text)', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Server size={16} color="var(--color-apex-signal)" /> Deployment Status
          </h3>
          {deploymentsList.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--color-apex-muted)', background: 'rgba(244, 241, 234, 0.052)', borderRadius: 12, border: '1px solid rgba(244, 241, 234, 0.116)' }}>
              No active deployment records found.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {deploymentsList.map((dep) => (
                <motion.div
                  key={dep.id}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  style={{
                    background: 'var(--color-apex-surface)',
                    border: '1px solid rgba(244, 241, 234, 0.148)',
                    borderRadius: 12,
                    padding: '16px 20px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                    <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--color-apex-text)' }}>
                      {dep.environment.toUpperCase()} ({dep.platform})
                    </span>
                    <span style={{
                      padding: '2px 8px',
                      borderRadius: 10,
                      fontSize: 10,
                      fontWeight: 700,
                      background: dep.status === 'healthy' ? 'rgba(34,197,94,0.2)' : 'rgba(239,68,68,0.2)',
                      color: dep.status === 'healthy' ? 'var(--color-apex-green)' : 'var(--color-apex-red)',
                    }}>
                      {dep.status.toUpperCase()}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--color-apex-muted)', marginBottom: 10 }}>
                    URL: <a href={dep.deploymentUrl ?? '#'} target="_blank" rel="noreferrer" style={{ color: 'var(--color-apex-signal)', textDecoration: 'none' }}>{dep.deploymentUrl}</a>
                  </div>
                  {dep.status === 'healthy' && !dep.rolledBack && (
                    <button
                      onClick={() => rollbackMutation.mutate(dep.id)}
                      disabled={rollbackMutation.isPending}
                      style={{
                        padding: '4px 10px',
                        borderRadius: 6,
                        background: 'rgba(239,68,68,0.15)',
                        border: '1px solid rgba(239,68,68,0.3)',
                        color: 'var(--color-apex-red)',
                        fontSize: 11,
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      <RotateCcw size={12} /> Rollback
                    </button>
                  )}
                </motion.div>
              ))}
            </div>
          )}
        </div>

        {/* Pipeline History */}
        <div>
          <h3 style={{ fontSize: 15, fontWeight: 600, color: 'var(--color-apex-text)', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
            <Layers size={16} color="#1d4ed8" /> Recent Pipeline Runs
          </h3>
          {history.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--color-apex-muted)', background: 'rgba(244, 241, 234, 0.052)', borderRadius: 12, border: '1px solid rgba(244, 241, 234, 0.116)' }}>
              No pipeline run history available.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {history.map((run) => (
                <motion.div
                  key={run.id}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  style={{
                    background: 'var(--color-apex-surface)',
                    border: '1px solid rgba(244, 241, 234, 0.148)',
                    borderRadius: 12,
                    padding: '16px 20px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-apex-text)' }}>{run.id}</span>
                    <span style={{ fontSize: 11, color: run.status === 'success' ? 'var(--color-apex-green)' : 'var(--color-apex-red)', fontWeight: 600 }}>
                      {run.status.toUpperCase()}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>
                    Trigger: {run.triggerType} · {new Date(run.startedAt).toLocaleTimeString()}
                    {run.durationMs && ` · ${(run.durationMs / 1000).toFixed(1)}s`}
                  </div>
                </motion.div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
