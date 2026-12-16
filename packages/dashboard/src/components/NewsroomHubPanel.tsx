import { useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type NewsroomPreview, type NewsroomStory } from '../lib/api.js';
import { Check, Eye, Play, Rss, Send, Square, Users } from 'lucide-react';

// ─── Newsroom dissemination hub (overhaul Phase 3) ───────────────────────────
// Segments + drip sequences + personalized follow-up. Preview is a dry run
// showing the exact per-contact messages; enroll stages due steps into
// Pending Sends. Every action confirms on screen immediately — there is no
// ambiguous "pending" state in this UI, and nothing sends from here.

const inputStyle: CSSProperties = {
  width: '100%',
  minWidth: 0,
  padding: '8px 10px',
  borderRadius: 6,
  background: 'var(--color-apex-card)',
  border: '1px solid var(--color-apex-line)',
  color: 'var(--color-apex-text)',
  fontSize: 13,
  outline: 'none',
  boxSizing: 'border-box',
};

const buttonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  padding: '7px 12px',
  borderRadius: 6,
  border: '1px solid var(--color-apex-line)',
  background: 'var(--color-apex-card)',
  color: 'var(--color-apex-text)',
  fontSize: 12.5,
  cursor: 'pointer',
};

const labelStyle: CSSProperties = {
  display: 'block',
  fontSize: 10.5,
  letterSpacing: '0.08em',
  textTransform: 'uppercase',
  color: 'var(--color-apex-muted)',
  fontFamily: 'var(--font-mono)',
  marginBottom: 5,
};

export function NewsroomHubPanel({ stories }: { stories: NewsroomStory[] }) {
  const queryClient = useQueryClient();
  const [feedUrl, setFeedUrl] = useState('');
  const [segmentName, setSegmentName] = useState('');
  const [segmentTag, setSegmentTag] = useState('');
  const [sequenceName, setSequenceName] = useState('');
  const [storyId, setStoryId] = useState('');
  const [segmentId, setSegmentId] = useState('');
  const [sequenceId, setSequenceId] = useState('');
  const [preview, setPreview] = useState<NewsroomPreview | null>(null);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const hub = useQuery({
    queryKey: ['newsroom', 'hub'],
    queryFn: () => api.newsroom.hub(),
    refetchInterval: 20000,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['newsroom'] });
  };
  const done = (message: string) => {
    setConfirmation(message);
    setError(null);
    invalidate();
  };
  const failed = (err: Error) => {
    setError(err.message);
    setConfirmation(null);
  };

  const importFeed = useMutation({
    mutationFn: () => api.newsroom.importFeed(feedUrl.trim()),
    onSuccess: (result) => done(result.confirmation),
    onError: failed,
  });
  const createSegment = useMutation({
    mutationFn: () =>
      api.newsroom.createSegment({
        name: segmentName.trim(),
        criteria: segmentTag.trim() ? { tags: [segmentTag.trim()] } : {},
      }),
    onSuccess: (result) => {
      setSegmentName('');
      setSegmentTag('');
      done(result.confirmation);
    },
    onError: failed,
  });
  const createSequence = useMutation({
    mutationFn: () => api.newsroom.createSequence({ name: sequenceName.trim() }),
    onSuccess: (result) => {
      setSequenceName('');
      done(result.confirmation);
    },
    onError: failed,
  });
  const planBody = () => ({
    ...(segmentId ? { segmentId } : {}),
    ...(sequenceId ? { sequenceId } : {}),
  });
  const runPreview = useMutation({
    mutationFn: () => api.newsroom.preview(storyId, planBody()),
    onSuccess: (result) => {
      setPreview(result);
      done(result.confirmation);
    },
    onError: failed,
  });
  const enroll = useMutation({
    mutationFn: () => api.newsroom.enroll(storyId, planBody()),
    onSuccess: (result) => done(result.confirmation),
    onError: failed,
  });
  const processDue = useMutation({
    mutationFn: () => api.newsroom.processDue(),
    onSuccess: (result) => done(result.confirmation),
    onError: failed,
  });
  const stopEnrollment = useMutation({
    mutationFn: (id: string) => api.newsroom.stopEnrollment(id),
    onSuccess: (result) => done(result.confirmation),
    onError: failed,
  });

  const published = stories.filter((story) => story.status === 'published');
  const segments = (hub.data?.segments ?? []).filter((row) => row.status === 'active');
  const sequences = (hub.data?.sequences ?? []).filter((row) => row.status === 'active');
  const enrollments = hub.data?.enrollments ?? [];
  const outbound = hub.data?.logs.outbound ?? [];
  const received = hub.data?.logs.received ?? [];

  return (
    <div className="glass-card" style={{ padding: '15px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div>
          <span className="apex-eyebrow">Dissemination hub</span>
          <div className="apex-display" style={{ fontSize: 17, fontWeight: 700, marginTop: 2 }}>
            Personalized follow-up &amp; drip
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--color-apex-muted)', marginTop: 3 }}>
            Segments honor consent and suppressions. Messages reference each contact&apos;s last
            discussion. Due steps wait in Pending Sends for your approval — nothing sends from here.
          </div>
        </div>
        <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>
          Pending approvals: <strong style={{ color: 'var(--color-apex-text)' }}>{hub.data?.pendingApprovals ?? 0}</strong>
        </div>
      </div>

      {confirmation && (
        <div role="status" style={{ display: 'flex', gap: 7, alignItems: 'center', fontSize: 12.5, color: 'var(--color-apex-green)' }}>
          <Check size={14} /> {confirmation}
        </div>
      )}
      {error && (
        <div role="alert" style={{ fontSize: 12.5, color: 'var(--color-apex-red)' }}>
          {error}
        </div>
      )}

      {/* Article intake */}
      <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
        <div>
          <span style={labelStyle}>Import articles from feed (RSS/Atom)</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              style={inputStyle}
              placeholder="https://wtpnews.org/feed"
              value={feedUrl}
              onChange={(event) => setFeedUrl(event.target.value)}
            />
            <button
              type="button"
              style={buttonStyle}
              disabled={!feedUrl.trim() || importFeed.isPending}
              onClick={() => importFeed.mutate()}
            >
              <Rss size={13} /> Import
            </button>
          </div>
          <div style={{ fontSize: 10.5, color: 'var(--color-apex-muted)', marginTop: 4 }}>
            Lands as drafts. Manual entry above still works; you publish.
          </div>
        </div>
        <div>
          <span style={labelStyle}>New audience segment</span>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input style={{ ...inputStyle, flex: '1 1 120px' }} placeholder="Segment name" value={segmentName} onChange={(e) => setSegmentName(e.target.value)} />
            <input style={{ ...inputStyle, flex: '1 1 100px' }} placeholder="Tag (optional)" value={segmentTag} onChange={(e) => setSegmentTag(e.target.value)} />
            <button type="button" style={buttonStyle} disabled={!segmentName.trim() || createSegment.isPending} onClick={() => createSegment.mutate()}>
              <Users size={13} /> Save
            </button>
          </div>
        </div>
        <div>
          <span style={labelStyle}>New drip sequence (text → email → call)</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input style={inputStyle} placeholder="Sequence name" value={sequenceName} onChange={(e) => setSequenceName(e.target.value)} />
            <button type="button" style={buttonStyle} disabled={!sequenceName.trim() || createSequence.isPending} onClick={() => createSequence.mutate()}>
              <Send size={13} /> Save
            </button>
          </div>
        </div>
      </div>

      {/* Preview / enroll */}
      <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', alignItems: 'end' }}>
        <div>
          <span style={labelStyle}>Published story</span>
          <select style={inputStyle} value={storyId} onChange={(e) => setStoryId(e.target.value)}>
            <option value="">Choose a story…</option>
            {published.map((story) => (
              <option key={story.id} value={story.id}>{story.headline}</option>
            ))}
          </select>
        </div>
        <div>
          <span style={labelStyle}>Segment</span>
          <select style={inputStyle} value={segmentId} onChange={(e) => setSegmentId(e.target.value)}>
            <option value="">All reachable contacts</option>
            {segments.map((segment) => (
              <option key={segment.id} value={segment.id}>{segment.name}</option>
            ))}
          </select>
        </div>
        <div>
          <span style={labelStyle}>Sequence</span>
          <select style={inputStyle} value={sequenceId} onChange={(e) => setSequenceId(e.target.value)}>
            <option value="">Default drip</option>
            {sequences.map((sequence) => (
              <option key={sequence.id} value={sequence.id}>
                {sequence.name} ({sequence.steps.map((step) => `${step.channel} +${step.delayDays}d`).join(', ')})
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" style={buttonStyle} disabled={!storyId || runPreview.isPending} onClick={() => runPreview.mutate()}>
            <Eye size={13} /> Dry-run preview
          </button>
          <button type="button" style={buttonStyle} disabled={!storyId || enroll.isPending} onClick={() => enroll.mutate()}>
            <Play size={13} /> Enroll drip
          </button>
          <button type="button" style={buttonStyle} disabled={processDue.isPending} onClick={() => processDue.mutate()}>
            Process due steps
          </button>
        </div>
      </div>

      {preview && (
        <div style={{ border: '1px solid var(--color-apex-line)', borderRadius: 6, padding: '10px 12px', maxHeight: 320, overflowY: 'auto' }}>
          <div style={{ fontSize: 12, marginBottom: 8 }}>
            {preview.includedContacts} contact(s), {preview.messages.length} message(s). Excluded:{' '}
            {Object.entries(preview.excludedCounts).map(([reason, count]) => `${reason} ${count}`).join(', ') || 'none'}
          </div>
          {preview.messages.slice(0, 30).map((message, index) => (
            <div key={index} style={{ fontSize: 12, padding: '7px 0', borderTop: '1px solid rgba(46,51,64,0.5)' }}>
              <strong>{message.contactName ?? message.destination}</strong>{' '}
              <span style={{ color: 'var(--color-apex-muted)' }}>
                step {message.stepIndex + 1} · {message.channel} · {new Date(message.scheduledAt).toLocaleString()}
              </span>
              <div style={{ whiteSpace: 'pre-wrap', marginTop: 3 }}>{message.body}</div>
            </div>
          ))}
        </div>
      )}

      {/* Enrollments */}
      <div>
        <span style={labelStyle}>Enrollments</span>
        {enrollments.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>No drip enrollments yet.</div>
        ) : (
          enrollments.slice(0, 20).map((row) => (
            <div key={row.id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, padding: '5px 0', flexWrap: 'wrap' }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{row.contactId.slice(0, 8)}</span>
              <span>{row.status.replace(/_/g, ' ')}</span>
              <span style={{ color: 'var(--color-apex-muted)' }}>
                step {row.stepIndex + 1}
                {row.nextAt ? ` · next ${new Date(row.nextAt).toLocaleString()}` : ''}
                {row.stopReason ? ` · ${row.stopReason}` : ''}
              </span>
              {!row.status.startsWith('stopped') && row.status !== 'completed' && (
                <button type="button" style={{ ...buttonStyle, padding: '3px 8px' }} onClick={() => stopEnrollment.mutate(row.id)}>
                  <Square size={11} /> Stop
                </button>
              )}
            </div>
          ))
        )}
      </div>

      {/* Separated logs */}
      <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
        <div>
          <span style={labelStyle}>Outbound (staged / planned)</span>
          {outbound.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>No hub messages yet.</div>
          ) : (
            outbound.slice(0, 15).map((row) => (
              <div key={row.id} style={{ fontSize: 12, padding: '5px 0', borderTop: '1px solid rgba(46,51,64,0.5)' }}>
                {row.channel} → {row.destination} · {row.status.replace(/_/g, ' ')}
                <div style={{ color: 'var(--color-apex-muted)', whiteSpace: 'pre-wrap' }}>{row.body.slice(0, 180)}</div>
              </div>
            ))
          )}
        </div>
        <div>
          <span style={labelStyle}>Received</span>
          {received.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>No inbound replies on record.</div>
          ) : (
            received.slice(0, 15).map((row) => (
              <div key={row.id} style={{ fontSize: 12, padding: '5px 0', borderTop: '1px solid rgba(46,51,64,0.5)' }}>
                {row.channel} · {new Date(row.occurredAt).toLocaleString()}
                <div style={{ color: 'var(--color-apex-muted)', whiteSpace: 'pre-wrap' }}>
                  {(row.subject ?? row.bodyText ?? '').slice(0, 180)}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
