import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type NewsroomAudience,
  type NewsroomDissemination,
  type NewsroomStory,
  type NewsroomStagedResult,
} from '../lib/api.js';
import { NewsroomCallsPanel } from './NewsroomCallsPanel.js';
import { NewsroomHubPanel } from './NewsroomHubPanel.js';
import {
  AlertTriangle,
  Check,
  Copy,
  Newspaper,
  Pencil,
  Plus,
  Radio,
  Send,
  Trash2,
  Users,
  X,
} from 'lucide-react';

// ─── Newsroom ────────────────────────────────────────────────────────────────
// Mass news dissemination. A story is written and published once, then pushed
// out over email, SMS, phone, and social. Email/SMS/call rows are STAGED in the
// send safeguard — they only leave after the operator confirms twice in Pending
// sends (plus the four-digit code at 5+ in 24 hours). Social copy is prepared
// here because no social account is connected to APEX yet.

const CHANNEL_LABEL: Record<string, string> = {
  email: 'Email',
  sms: 'Text',
  phone: 'Calls',
  social: 'Social',
};

const STATUS_TONE: Record<string, string> = {
  draft: 'var(--color-apex-muted)',
  published: 'var(--color-apex-green)',
  archived: 'var(--color-apex-muted)',
  awaiting_clearance: 'var(--color-apex-orange)',
  ready: 'var(--color-apex-cyan)',
  blocked: 'var(--color-apex-red)',
  failed: 'var(--color-apex-red)',
  staged: 'var(--color-apex-muted)',
};

const URGENCY_TONE: Record<string, string> = {
  standard: 'var(--color-apex-muted)',
  developing: 'var(--color-apex-orange)',
  urgent: 'var(--color-apex-red)',
};

const SOCIAL_PLATFORMS = ['x', 'facebook', 'instagram', 'linkedin'] as const;
type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

const inputStyle: CSSProperties = {
  width: '100%',
  minWidth: 0,
  maxWidth: '100%',
  padding: '9px 11px',
  borderRadius: 6,
  background: 'var(--color-apex-card)',
  border: '1px solid var(--color-apex-line)',
  color: 'var(--color-apex-text)',
  fontFamily: 'var(--font-sans)',
  fontSize: 13,
  outline: 'none',
  boxSizing: 'border-box',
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

function field(label: string, control: ReactNode): ReactNode {
  return (
    <div style={{ minWidth: 0 }}>
      <span style={labelStyle}>{label}</span>
      {control}
    </div>
  );
}

function Badge({ text, tone }: { text: string; tone: string }) {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 7px',
        borderRadius: 4,
        fontSize: 10,
        fontWeight: 600,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        fontFamily: 'var(--font-mono)',
        color: tone,
        border: `1px solid ${tone}`,
        background: 'var(--color-apex-card)',
      }}
    >
      {text}
    </span>
  );
}

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

type StoryForm = {
  headline: string;
  summary: string;
  body: string;
  category: string;
  urgency: 'standard' | 'developing' | 'urgent';
};

const EMPTY_FORM: StoryForm = {
  headline: '',
  summary: '',
  body: '',
  category: 'general',
  urgency: 'standard',
};

type DisseminationForm = {
  channels: Record<'email' | 'sms' | 'phone' | 'social', boolean>;
  tag: string;
  emailSubject: string;
  emailHtml: string;
  smsText: string;
  callScript: string;
  callOpening: string;
  socialText: string;
  socialPlatforms: Record<SocialPlatform, boolean>;
};

function buildDisseminationForm(story: NewsroomStory): DisseminationForm {
  const summary = story.summary.trim();
  const body = story.body.trim();
  return {
    channels: { email: true, sms: true, phone: false, social: true },
    tag: '',
    emailSubject: story.headline,
    emailHtml: [summary, body].filter(Boolean).join('\n\n'),
    smsText: `${story.headline}${summary ? ` — ${summary}` : ''}`.slice(0, 320),
    callScript: [
      `Read the following news release, then offer the newsroom callback line for follow-up.`,
      '',
      story.headline,
      summary,
      body,
    ].filter((part) => part !== undefined).join('\n').trim(),
    callOpening: `Newsroom calling with a release: ${story.headline}`,
    socialText: [story.headline, summary].filter(Boolean).join('\n\n'),
    socialPlatforms: { x: true, facebook: true, instagram: false, linkedin: false },
  };
}

export function NewsroomPanel() {
  const queryClient = useQueryClient();
  const [composerOpen, setComposerOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<StoryForm>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [activeStoryId, setActiveStoryId] = useState<string | null>(null);
  const [dissemination, setDissemination] = useState<DisseminationForm | null>(null);
  const [disseminationError, setDisseminationError] = useState<string | null>(null);
  const [stagedResult, setStagedResult] = useState<NewsroomStagedResult[] | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const overview = useQuery({
    queryKey: ['newsroom'],
    queryFn: () => api.newsroom.overview(),
    refetchInterval: 15000,
  });
  const audience = useQuery<NewsroomAudience>({
    queryKey: ['newsroom', 'audience'],
    queryFn: () => api.newsroom.audience(),
    refetchInterval: 60000,
  });

  const stories = overview.data?.stories ?? [];
  const disseminations = overview.data?.disseminations ?? [];
  const channels = overview.data?.channels ?? [];
  const activeStory = stories.find((story) => story.id === activeStoryId) ?? null;

  const stats = useMemo(() => {
    const awaiting = disseminations.filter((row) => row.status === 'awaiting_clearance').length;
    const readySocial = disseminations.filter((row) => row.status === 'ready').length;
    return {
      published: stories.filter((story) => story.status === 'published').length,
      awaiting,
      readySocial,
      reachable: audience.data?.reach.total ?? 0,
    };
  }, [stories, disseminations, audience.data]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['newsroom'] });
  };

  const saveStory = useMutation({
    mutationFn: async () => {
      if (!form.headline.trim()) throw new Error('A headline is required.');
      if (editingId) {
        return api.newsroom.updateStory(editingId, {
          headline: form.headline.trim(),
          summary: form.summary,
          body: form.body,
          category: form.category.trim() || 'general',
          urgency: form.urgency,
        });
      }
      return api.newsroom.createStory({
        headline: form.headline.trim(),
        summary: form.summary,
        body: form.body,
        category: form.category.trim() || 'general',
        urgency: form.urgency,
      });
    },
    onSuccess: () => {
      setFormError(null);
      setComposerOpen(false);
      setEditingId(null);
      setForm(EMPTY_FORM);
      invalidate();
    },
    onError: (error: Error) => setFormError(error.message),
  });

  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: 'published' | 'archived' }) =>
      api.newsroom.updateStory(id, { status }),
    onSuccess: invalidate,
  });

  const removeStory = useMutation({
    mutationFn: (id: string) => api.newsroom.deleteStory(id),
    onSuccess: (_result, id) => {
      if (activeStoryId === id) {
        setActiveStoryId(null);
        setDissemination(null);
        setStagedResult(null);
      }
      invalidate();
    },
  });

  const stageDissemination = useMutation({
    mutationFn: async () => {
      if (!activeStory || !dissemination) throw new Error('Pick a published story first.');
      const chosen = (Object.keys(dissemination.channels) as Array<keyof DisseminationForm['channels']>)
        .filter((channel) => dissemination.channels[channel]);
      if (chosen.length === 0) throw new Error('Choose at least one channel.');
      const platforms = SOCIAL_PLATFORMS.filter((platform) => dissemination.socialPlatforms[platform]);
      return api.newsroom.disseminate(activeStory.id, {
        channels: chosen,
        audience: dissemination.tag ? { tag: dissemination.tag } : {},
        ...(dissemination.channels.email
          ? { email: { subject: dissemination.emailSubject.trim(), html: dissemination.emailHtml } }
          : {}),
        ...(dissemination.channels.sms ? { sms: { text: dissemination.smsText.trim() } } : {}),
        ...(dissemination.channels.phone
          ? {
              call: {
                script: dissemination.callScript.trim(),
                openingLine: dissemination.callOpening.trim() || undefined,
              },
            }
          : {}),
        ...(dissemination.channels.social
          ? { social: { platforms, text: dissemination.socialText.trim() } }
          : {}),
      });
    },
    onSuccess: (result) => {
      setDisseminationError(null);
      setStagedResult(result.staged);
      invalidate();
    },
    onError: (error: Error) => {
      setDisseminationError(error.message);
      setStagedResult(null);
    },
  });

  const startComposer = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setComposerOpen(true);
  };

  const startEdit = (story: NewsroomStory) => {
    setEditingId(story.id);
    setForm({
      headline: story.headline,
      summary: story.summary,
      body: story.body,
      category: story.category,
      urgency: story.urgency,
    });
    setFormError(null);
    setComposerOpen(true);
  };

  const openDissemination = (story: NewsroomStory) => {
    setActiveStoryId(story.id);
    setDissemination(buildDisseminationForm(story));
    setStagedResult(null);
    setDisseminationError(null);
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1500);
    } catch {
      setCopiedKey(null);
    }
  };

  const storyHeadline = (storyId: string) =>
    stories.find((story) => story.id === storyId)?.headline ?? 'Deleted story';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Stats */}
      <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
        {[
          { label: 'Published stories', value: stats.published, icon: <Newspaper size={15} /> },
          { label: 'Awaiting clearance', value: stats.awaiting, icon: <Send size={15} /> },
          { label: 'Social posts ready', value: stats.readySocial, icon: <Radio size={15} /> },
          { label: 'Reachable contacts', value: stats.reachable, icon: <Users size={15} /> },
        ].map((stat) => (
          <div key={stat.label} className="glass-card" style={{ padding: '13px 15px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: 'var(--color-apex-muted)' }}>
              {stat.icon}
              <span className="apex-eyebrow">{stat.label}</span>
            </div>
            <div
              className="apex-display"
              style={{ fontSize: 24, color: 'var(--color-apex-text)', marginTop: 6, fontWeight: 700 }}
            >
              {stat.value}
            </div>
          </div>
        ))}
      </div>

      {/* Channel readiness */}
      <div className="glass-card" style={{ padding: '13px 15px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <span className="apex-eyebrow">Distribution channels</span>
          <span style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>
            Every email, text, and call is held in Pending sends until you confirm it.
          </span>
        </div>
        <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', marginTop: 10 }}>
          {channels.map((channel) => (
            <div
              key={channel.channel}
              style={{
                border: '1px solid var(--color-apex-line)',
                borderRadius: 6,
                padding: '9px 11px',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                background: 'var(--color-apex-card)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <span
                  aria-hidden
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: channel.configured ? 'var(--color-apex-green)' : 'var(--color-apex-orange)',
                  }}
                />
                <span style={{ fontSize: 13, fontWeight: 600 }}>{CHANNEL_LABEL[channel.channel]}</span>
                <span style={{ fontSize: 10.5, color: 'var(--color-apex-muted)', marginLeft: 'auto', fontFamily: 'var(--font-mono)' }}>
                  {channel.configured ? 'ready' : 'not connected'}
                </span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>{channel.provider}</div>
              <div style={{ fontSize: 10.5, color: 'var(--color-apex-muted)' }}>{channel.note}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Stories */}
      <div className="glass-card" style={{ padding: '15px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div>
            <span className="apex-eyebrow">Newsroom</span>
            <div className="apex-display" style={{ fontSize: 17, fontWeight: 700, marginTop: 2 }}>
              Stories
            </div>
          </div>
          <button
            type="button"
            onClick={startComposer}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 12px',
              borderRadius: 6,
              border: '1px solid var(--color-apex-brass)',
              background: 'var(--color-apex-brass-soft)',
              color: 'var(--color-apex-brass-ink)',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            <Plus size={14} /> New story
          </button>
        </div>

        {composerOpen && (
          <div
            style={{
              marginTop: 14,
              padding: 14,
              borderRadius: 8,
              border: '1px solid var(--color-apex-border)',
              background: 'var(--color-apex-card)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            {field(
              'Headline',
              <input
                style={inputStyle}
                value={form.headline}
                onChange={(event) => setForm({ ...form, headline: event.target.value })}
                placeholder="Mena PD refused missing-child NCIC entry, records show"
              />,
            )}
            <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
              {field(
                'Category',
                <input
                  style={inputStyle}
                  value={form.category}
                  onChange={(event) => setForm({ ...form, category: event.target.value })}
                  placeholder="investigations"
                />,
              )}
              {field(
                'Urgency',
                <select
                  style={inputStyle}
                  value={form.urgency}
                  onChange={(event) => setForm({ ...form, urgency: event.target.value as StoryForm['urgency'] })}
                >
                  <option value="standard">Standard</option>
                  <option value="developing">Developing</option>
                  <option value="urgent">Urgent</option>
                </select>,
              )}
            </div>
            {field(
              'Summary',
              <textarea
                style={{ ...inputStyle, minHeight: 64, resize: 'vertical' }}
                value={form.summary}
                onChange={(event) => setForm({ ...form, summary: event.target.value })}
                placeholder="One or two sentences the desk can read on air."
              />,
            )}
            {field(
              'Body',
              <textarea
                style={{ ...inputStyle, minHeight: 140, resize: 'vertical' }}
                value={form.body}
                onChange={(event) => setForm({ ...form, body: event.target.value })}
                placeholder="Full release copy. Blank lines separate paragraphs."
              />,
            )}
            {formError && (
              <div style={{ fontSize: 12, color: 'var(--color-apex-red)', display: 'flex', gap: 6, alignItems: 'center' }}>
                <AlertTriangle size={13} /> {formError}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => {
                  setComposerOpen(false);
                  setEditingId(null);
                  setFormError(null);
                }}
                style={{
                  padding: '8px 12px',
                  borderRadius: 6,
                  border: '1px solid var(--color-apex-line)',
                  background: 'transparent',
                  color: 'var(--color-apex-muted)',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => saveStory.mutate()}
                disabled={saveStory.isPending}
                style={{
                  padding: '8px 14px',
                  borderRadius: 6,
                  border: '1px solid var(--color-apex-brass)',
                  background: 'var(--color-apex-brass)',
                  color: '#14120f',
                  fontSize: 12,
                  fontWeight: 700,
                  cursor: saveStory.isPending ? 'default' : 'pointer',
                  opacity: saveStory.isPending ? 0.7 : 1,
                }}
              >
                {saveStory.isPending ? 'Saving…' : editingId ? 'Save changes' : 'Create story'}
              </button>
            </div>
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 14 }}>
          {overview.isLoading && (
            <div style={{ fontSize: 12.5, color: 'var(--color-apex-muted)' }}>Loading the newsroom…</div>
          )}
          {!overview.isLoading && stories.length === 0 && (
            <div style={{ fontSize: 12.5, color: 'var(--color-apex-muted)' }}>
              No stories yet. Write the first release, publish it, then disseminate it everywhere.
            </div>
          )}
          {stories.map((story) => (
            <div
              key={story.id}
              style={{
                border: '1px solid var(--color-apex-line)',
                borderRadius: 8,
                padding: '12px 14px',
                background: activeStoryId === story.id ? 'rgba(184,149,108,0.06)' : '#ffffff',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 4 }}>
                    <Badge text={story.status} tone={STATUS_TONE[story.status] ?? 'var(--color-apex-muted)'} />
                    <Badge text={story.urgency} tone={URGENCY_TONE[story.urgency] ?? 'var(--color-apex-muted)'} />
                    <span style={{ fontSize: 10.5, color: 'var(--color-apex-muted)', fontFamily: 'var(--font-mono)' }}>
                      {story.category}
                    </span>
                  </div>
                  <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--color-apex-text)', overflowWrap: 'anywhere' }}>
                    {story.headline}
                  </div>
                  {story.summary && (
                    <div style={{ fontSize: 12.5, color: 'var(--color-apex-muted)', marginTop: 4, overflowWrap: 'anywhere' }}>
                      {story.summary}
                    </div>
                  )}
                  <div style={{ fontSize: 10.5, color: 'var(--color-apex-muted)', marginTop: 6, fontFamily: 'var(--font-mono)' }}>
                    {story.publishedAt ? `Published ${formatWhen(story.publishedAt)}` : `Created ${formatWhen(story.createdAt)}`}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {story.status === 'draft' && (
                    <button
                      type="button"
                      onClick={() => setStatus.mutate({ id: story.id, status: 'published' })}
                      style={{
                        padding: '6px 10px',
                        borderRadius: 5,
                        border: '1px solid var(--color-apex-green)',
                        background: 'transparent',
                        color: 'var(--color-apex-green)',
                        fontSize: 11.5,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      Publish
                    </button>
                  )}
                  {story.status === 'published' && (
                    <button
                      type="button"
                      onClick={() => openDissemination(story)}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '6px 10px',
                        borderRadius: 5,
                        border: '1px solid var(--color-apex-brass)',
                        background: 'var(--color-apex-brass-soft)',
                        color: 'var(--color-apex-brass-ink)',
                        fontSize: 11.5,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      <Send size={12} /> Disseminate
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => startEdit(story)}
                    aria-label={`Edit ${story.headline}`}
                    style={{
                      padding: '6px 8px',
                      borderRadius: 5,
                      border: '1px solid var(--color-apex-line)',
                      background: 'transparent',
                      color: 'var(--color-apex-muted)',
                      cursor: 'pointer',
                    }}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => removeStory.mutate(story.id)}
                    aria-label={`Delete ${story.headline}`}
                    style={{
                      padding: '6px 8px',
                      borderRadius: 5,
                      border: '1px solid var(--color-apex-line)',
                      background: 'transparent',
                      color: 'var(--color-apex-muted)',
                      cursor: 'pointer',
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>

      <NewsroomCallsPanel />

      {/* Dissemination */}
      {activeStory && dissemination && (
        <div className="glass-card" style={{ padding: '15px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ minWidth: 0 }}>
              <span className="apex-eyebrow">Disseminate</span>
              <div className="apex-display" style={{ fontSize: 16, fontWeight: 700, marginTop: 2, overflowWrap: 'anywhere' }}>
                {activeStory.headline}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setActiveStoryId(null);
                setDissemination(null);
                setStagedResult(null);
              }}
              aria-label="Close dissemination"
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--color-apex-muted)',
                cursor: 'pointer',
                padding: 4,
              }}
            >
              <X size={16} />
            </button>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            {(['email', 'sms', 'phone', 'social'] as const).map((channel) => {
              const readiness = channels.find((row) => row.channel === channel);
              const on = dissemination.channels[channel];
              return (
                <button
                  key={channel}
                  type="button"
                  onClick={() =>
                    setDissemination({
                      ...dissemination,
                      channels: { ...dissemination.channels, [channel]: !on },
                    })
                  }
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '7px 11px',
                    borderRadius: 6,
                    cursor: 'pointer',
                    border: `1px solid ${on ? 'var(--color-apex-brass)' : 'var(--color-apex-line)'}`,
                    background: on ? 'var(--color-apex-brass-soft)' : 'transparent',
                    color: on ? 'var(--color-apex-brass-ink)' : 'var(--color-apex-muted)',
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  <span
                    aria-hidden
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: readiness?.configured ? 'var(--color-apex-green)' : 'var(--color-apex-orange)',
                    }}
                  />
                  {CHANNEL_LABEL[channel]}
                </button>
              );
            })}
          </div>

          <div style={{ marginTop: 12 }}>
            {field(
              'Audience',
              <select
                style={inputStyle}
                value={dissemination.tag}
                onChange={(event) => setDissemination({ ...dissemination, tag: event.target.value })}
              >
                <option value="">
                  All contacts ({audience.data?.reach.total ?? 0} reachable · {audience.data?.reach.email ?? 0} email ·{' '}
                  {audience.data?.reach.phone ?? 0} phone)
                </option>
                {(audience.data?.tags ?? []).map((tag) => (
                  <option key={tag} value={tag}>
                    Tag: {tag}
                  </option>
                ))}
              </select>,
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
            {dissemination.channels.email && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {field(
                  'Email subject',
                  <input
                    style={inputStyle}
                    value={dissemination.emailSubject}
                    onChange={(event) => setDissemination({ ...dissemination, emailSubject: event.target.value })}
                  />,
                )}
                {field(
                  'Email copy',
                  <textarea
                    style={{ ...inputStyle, minHeight: 110, resize: 'vertical' }}
                    value={dissemination.emailHtml}
                    onChange={(event) => setDissemination({ ...dissemination, emailHtml: event.target.value })}
                  />,
                )}
              </div>
            )}
          </div>

          {dissemination.channels.sms &&
            field(
              'Text message',
              <textarea
                style={{ ...inputStyle, minHeight: 70, resize: 'vertical', marginTop: 10 }}
                value={dissemination.smsText}
                onChange={(event) => setDissemination({ ...dissemination, smsText: event.target.value })}
              />,
            )}

          {dissemination.channels.phone && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
              {field(
                'Call opening line',
                <input
                  style={inputStyle}
                  value={dissemination.callOpening}
                  onChange={(event) => setDissemination({ ...dissemination, callOpening: event.target.value })}
                />,
              )}
              {field(
                'Call script',
                <textarea
                  style={{ ...inputStyle, minHeight: 120, resize: 'vertical' }}
                  value={dissemination.callScript}
                  onChange={(event) => setDissemination({ ...dissemination, callScript: event.target.value })}
                />,
              )}
            </div>
          )}

          {dissemination.channels.social && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {SOCIAL_PLATFORMS.map((platform) => {
                  const on = dissemination.socialPlatforms[platform];
                  return (
                    <button
                      key={platform}
                      type="button"
                      onClick={() =>
                        setDissemination({
                          ...dissemination,
                          socialPlatforms: { ...dissemination.socialPlatforms, [platform]: !on },
                        })
                      }
                      style={{
                        padding: '5px 10px',
                        borderRadius: 5,
                        fontSize: 11.5,
                        fontWeight: 600,
                        cursor: 'pointer',
                        textTransform: 'capitalize',
                        border: `1px solid ${on ? 'var(--color-apex-cyan)' : 'var(--color-apex-line)'}`,
                        background: on ? 'rgba(90,158,174,0.12)' : 'transparent',
                        color: on ? 'var(--color-apex-cyan)' : 'var(--color-apex-muted)',
                      }}
                    >
                      {platform}
                    </button>
                  );
                })}
              </div>
              {field(
                'Social post',
                <textarea
                  style={{ ...inputStyle, minHeight: 90, resize: 'vertical' }}
                  value={dissemination.socialText}
                  onChange={(event) => setDissemination({ ...dissemination, socialText: event.target.value })}
                />,
              )}
              <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>
                No social account is connected yet, so these posts are prepared for you to publish by hand.
              </div>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginTop: 14 }}>
            <div style={{ fontSize: 11.5, color: 'var(--color-apex-muted)', maxWidth: 520 }}>
              Email, text, and calls are staged in Pending sends. Nothing leaves until you confirm twice there, plus
              the four-digit code once a story passes five sends in 24 hours.
            </div>
            <button
              type="button"
              onClick={() => stageDissemination.mutate()}
              disabled={stageDissemination.isPending}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '9px 16px',
                borderRadius: 6,
                border: '1px solid var(--color-apex-brass)',
                background: 'var(--color-apex-brass)',
                color: '#14120f',
                fontSize: 12.5,
                fontWeight: 700,
                cursor: stageDissemination.isPending ? 'default' : 'pointer',
                opacity: stageDissemination.isPending ? 0.7 : 1,
              }}
            >
              <Send size={13} /> {stageDissemination.isPending ? 'Staging…' : 'Stage dissemination'}
            </button>
          </div>

          {disseminationError && (
            <div style={{ marginTop: 10, fontSize: 12, color: 'var(--color-apex-red)', display: 'flex', gap: 6 }}>
              <AlertTriangle size={13} /> {disseminationError}
            </div>
          )}

          {stagedResult && (
            <div
              style={{
                marginTop: 12,
                border: '1px solid var(--color-apex-border)',
                borderRadius: 8,
                padding: '11px 13px',
                background: 'var(--color-apex-card)',
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 600 }}>
                <Check size={14} color="var(--color-apex-green)" /> Dissemination staged
              </div>
              {stagedResult.map((row) => (
                <div
                  key={`${row.channel}-${row.platform ?? 'none'}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, flexWrap: 'wrap' }}
                >
                  <Badge text={row.status.replace('_', ' ')} tone={STATUS_TONE[row.status] ?? 'var(--color-apex-muted)'} />
                  <span style={{ fontWeight: 600 }}>
                    {CHANNEL_LABEL[row.channel]}
                    {row.platform ? ` · ${row.platform}` : ''}
                  </span>
                  {row.recipientCount > 0 && (
                    <span style={{ color: 'var(--color-apex-muted)' }}>{row.recipientCount} recipients</span>
                  )}
                  {row.reason && <span style={{ color: 'var(--color-apex-red)' }}>{row.reason}</span>}
                  {row.platform && (
                    <button
                      type="button"
                      onClick={() => copyText(`${row.channel}-${row.platform}`, dissemination.socialText)}
                      style={{
                        marginLeft: 'auto',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '4px 8px',
                        borderRadius: 4,
                        border: '1px solid var(--color-apex-line)',
                        background: 'transparent',
                        color: 'var(--color-apex-muted)',
                        fontSize: 11,
                        cursor: 'pointer',
                      }}
                    >
                      {copiedKey === `${row.channel}-${row.platform}` ? <Check size={11} /> : <Copy size={11} />}
                      {copiedKey === `${row.channel}-${row.platform}` ? 'Copied' : 'Copy post'}
                    </button>
                  )}
                </div>
              ))}
              {stagedResult.some((row) => row.sendJobId) && (
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new CustomEvent('apex:navigate', { detail: { page: 'pending-sends' } }))}
                  style={{
                    alignSelf: 'flex-start',
                    padding: '6px 10px',
                    borderRadius: 5,
                    border: '1px solid var(--color-apex-brass)',
                    background: 'transparent',
                    color: 'var(--color-apex-brass-ink)',
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Review in Pending sends
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Distribution log */}
      <div className="glass-card" style={{ padding: '15px 16px' }}>
        <span className="apex-eyebrow">Distribution log</span>
        <div className="apex-display" style={{ fontSize: 16, fontWeight: 700, marginTop: 2, marginBottom: 10 }}>
          Recent dissemination
        </div>
        {disseminations.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--color-apex-muted)' }}>
            Nothing disseminated yet. Publish a story and stage it to email, text, calls, and social.
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 520 }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 2fr) 70px 90px 70px 130px',
                gap: 8,
                padding: '6px 8px',
                fontSize: 10,
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
                color: 'var(--color-apex-muted)',
                fontFamily: 'var(--font-mono)',
                borderBottom: '1px solid var(--color-apex-line)',
              }}
            >
              <span>Story</span>
              <span>Channel</span>
              <span>Status</span>
              <span>Reached</span>
              <span>When</span>
            </div>
            {disseminations.slice(0, 40).map((row: NewsroomDissemination) => (
              <div
                key={row.id}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 2fr) 70px 90px 70px 130px',
                  gap: 8,
                  padding: '7px 8px',
                  fontSize: 12,
                  alignItems: 'center',
                  borderBottom: '1px solid rgba(46,51,64,0.5)',
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={storyHeadline(row.storyId)}>
                  {storyHeadline(row.storyId)}
                </span>
                <span style={{ color: 'var(--color-apex-muted)' }}>
                  {CHANNEL_LABEL[row.channel]}
                  {row.platform ? ` · ${row.platform}` : ''}
                </span>
                <span>
                  <Badge text={row.status.replace('_', ' ')} tone={STATUS_TONE[row.status] ?? 'var(--color-apex-muted)'} />
                </span>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>{row.recipientCount}</span>
                <span style={{ color: 'var(--color-apex-muted)', fontSize: 11 }}>{formatWhen(row.createdAt)}</span>
              </div>
            ))}
          </div>
          </div>
        )}
      </div>
      <NewsroomHubPanel stories={stories} />
    </div>
  );
}
