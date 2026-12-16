import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Bot, ChevronRight, Mic, Play, Plus, Presentation, Save, Send, Sparkles, Trash2, UserRound } from 'lucide-react';
import {
  api,
  type WebinarAvatarOption,
  type WebinarBlock,
  type WebinarCatalogEntry,
  type WebinarChatTurn,
  type WebinarDraft,
} from '../lib/api.js';
import { useIsMobile } from '../hooks/useIsMobile.js';
import { WebinarStage } from './WebinarStage.js';

type BlockType = NonNullable<WebinarBlock['blockType']>;
const BLOCK_TYPES: Array<{ id: BlockType; label: string }> = [
  { id: 'slide', label: 'Slide' },
  { id: 'text', label: 'Text / story' },
  { id: 'media', label: 'Image or video' },
  { id: 'cta', label: 'Call to action' },
  { id: 'pricing', label: 'Pricing' },
];

const EMPTY_DRAFT: WebinarDraft = {
  title: '',
  description: '',
  hostAvatar: 'marcus-cole',
  hostName: '',
  ctaLabel: 'Start on the Free plan',
  ctaUrl: 'https://buildmybot.app',
  status: 'draft',
  slides: [],
};

function newBlock(type: BlockType, n: number): WebinarBlock {
  return {
    id: type + '-' + Date.now().toString(36) + '-' + n,
    title: BLOCK_TYPES.find((b) => b.id === type)?.label ?? 'Slide',
    kicker: '',
    durationSeconds: 60,
    bullets: [],
    narration: '',
    blockType: type,
    ...(type === 'cta' ? { ctaLabel: 'Start on the Free plan', ctaUrl: 'https://buildmybot.app' } : {}),
    ...(type === 'media' ? { mediaKind: 'video' as const } : {}),
  };
}

function fromCatalog(entry: WebinarCatalogEntry): WebinarDraft {
  return {
    title: entry.title,
    description: entry.description,
    topic: entry.topic,
    hostName: entry.host_name === 'Don' ? '' : entry.host_name,
    hostAvatar: entry.host_avatar || 'marcus-cole',
    ctaLabel: entry.cta_label,
    ctaUrl: entry.cta_url,
    status: (entry.status as WebinarDraft['status']) ?? 'draft',
    slides: (entry.slides ?? []) as unknown as WebinarBlock[],
  };
}

const card: React.CSSProperties = {
  background: 'var(--color-apex-surface)',
  border: '1px solid var(--color-apex-line)',
  borderRadius: 10,
  minWidth: 0,
};
const field: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  background: 'var(--color-apex-bg, #f4f2ec)',
  color: 'var(--color-apex-text, #1d1b18)',
  border: '1px solid var(--color-apex-line)',
  borderRadius: 8,
  padding: '8px 10px',
  fontSize: 13,
  fontFamily: 'inherit',
};
const label: React.CSSProperties = { fontSize: 11, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--color-apex-muted)', marginBottom: 4, display: 'block' };
const btn: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 11px', borderRadius: 8, cursor: 'pointer',
  border: '1px solid var(--color-apex-line)', background: 'transparent', color: 'var(--color-apex-text, #1d1b18)', fontSize: 12, fontWeight: 650,
};
const primary: React.CSSProperties = { ...btn, background: 'var(--color-apex-gold, #c9a66b)', color: '#14110c', border: '1px solid transparent' };

function Bubble({ turn, presenterName }: { turn: WebinarChatTurn; presenterName: string }) {
  const mine = turn.role === 'user' || turn.role === 'viewer';
  const who = turn.role === 'user' ? 'You' : turn.role === 'viewer' ? 'You (as prospect)' : turn.role === 'presenter' ? presenterName : 'Producer AI';
  return (
    <div data-role={turn.role} style={{ display: 'flex', justifyContent: mine ? 'flex-end' : 'flex-start' }}>
      <div style={{ maxWidth: '88%', padding: '8px 11px', borderRadius: 10, fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap',
        background: mine ? 'rgba(201,166,107,0.16)' : 'rgba(244, 241, 234,0.05)', border: '1px solid var(--color-apex-line)' }}>
        <div style={{ fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--color-apex-muted)', marginBottom: 3 }}>{who}</div>
        {turn.text}
      </div>
    </div>
  );
}

export function WebinarBuilder() {
  const isMobile = useIsMobile();
  const [catalog, setCatalog] = useState<WebinarCatalogEntry[]>([]);
  const [catalogId, setCatalogId] = useState('');
  const [draft, setDraft] = useState<WebinarDraft>(EMPTY_DRAFT);
  const [avatars, setAvatars] = useState<WebinarAvatarOption[]>([]);
  const [customAvatarId, setCustomAvatarId] = useState('');
  const [assistantTurns, setAssistantTurns] = useState<WebinarChatTurn[]>([
    { role: 'assistant', text: 'Tell me what you want in your own words — like "make me a webinar that sells the AI receptionist to plumbers and ends with a free signup" — and I\'ll build or change the title, slides and script for you.' },
  ]);
  const [assistantInput, setAssistantInput] = useState('');
  const [rehearsalTurns, setRehearsalTurns] = useState<WebinarChatTurn[]>([]);
  const [rehearsalInput, setRehearsalInput] = useState('');
  const [slideIndex, setSlideIndex] = useState(0);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [model, setModel] = useState('');
  const [stageOpen, setStageOpen] = useState(false);
  const [stageSessionId, setStageSessionId] = useState<string | undefined>(undefined);
  const assistantEnd = useRef<HTMLDivElement>(null);
  const rehearsalEnd = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api.webinars.catalog().then(setCatalog).catch(() => {});
    void api.webinars.builderAvatars().then((r) => setAvatars(r.avatars)).catch(() => {});
  }, []);
  useEffect(() => { assistantEnd.current?.scrollIntoView({ block: 'nearest' }); }, [assistantTurns]);
  useEffect(() => { rehearsalEnd.current?.scrollIntoView({ block: 'nearest' }); }, [rehearsalTurns]);

  const avatarChoice = draft.hostAvatar?.startsWith('anam:') ? 'custom' : (draft.hostAvatar || 'marcus-cole');
  const selectedAvatar = avatars.find((a) => a.id === avatarChoice);
  const presenterName = draft.hostName || selectedAvatar?.hostName || 'Marcus Cole';

  const patch = (next: Partial<WebinarDraft>) => setDraft((d) => ({ ...d, ...next }));
  const patchBlock = (i: number, next: Partial<WebinarBlock>) =>
    setDraft((d) => ({ ...d, slides: d.slides.map((s, j) => (j === i ? { ...s, ...next } : s)) }));
  const moveBlock = (i: number, dir: -1 | 1) => setDraft((d) => {
    const j = i + dir;
    if (j < 0 || j >= d.slides.length) return d;
    const slides = [...d.slides];
    [slides[i], slides[j]] = [slides[j]!, slides[i]!];
    return { ...d, slides };
  });
  const removeBlock = (i: number) => setDraft((d) => ({ ...d, slides: d.slides.filter((_, j) => j !== i) }));
  const addBlock = (type: BlockType) => setDraft((d) => ({ ...d, slides: [...d.slides, newBlock(type, d.slides.length + 1)] }));

  const loadCatalog = (id: string) => {
    setCatalogId(id);
    const entry = catalog.find((c) => c.id === id);
    setDraft(entry ? fromCatalog(entry) : EMPTY_DRAFT);
    if (entry?.host_avatar?.startsWith('anam:')) setCustomAvatarId(entry.host_avatar.slice(5));
    setRehearsalTurns([]);
    setSlideIndex(0);
  };

  const save = async () => {
    setError(''); setNotice('');
    if (draft.title.trim().length < 3) { setError('Give the webinar a title first (3+ characters).'); return; }
    setBusy('save');
    try {
      const saved = await api.webinars.saveCatalog(draft, catalogId || undefined);
      setCatalogId(saved.id);
      setCatalog((c) => [saved, ...c.filter((x) => x.id !== saved.id)]);
      setNotice('Saved as ' + (draft.status ?? 'draft') + '. Nothing is published until you start a session in Webinar Director.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(''); }
  };

  const askAssistant = useCallback(async () => {
    const message = assistantInput.trim();
    if (!message) return;
    setAssistantInput(''); setError('');
    const history = assistantTurns.slice(1);
    setAssistantTurns((t) => [...t, { role: 'user', text: message }]);
    setBusy('assist');
    try {
      const r = await api.webinars.builderAssist({ draft, message, history });
      setDraft(r.draft);
      if (r.model) setModel(r.model);
      const changes = r.applied.length ? '\n\nChanges: ' + r.applied.join('; ') : '';
      const skipped = r.rejected.length ? '\nSkipped: ' + r.rejected.join('; ') : '';
      setAssistantTurns((t) => [...t, { role: 'assistant', text: r.reply + changes + skipped }]);
    } catch (err) {
      setAssistantTurns((t) => [...t, { role: 'assistant', text: 'I hit an error: ' + (err instanceof Error ? err.message : String(err)) }]);
    } finally { setBusy(''); }
  }, [assistantInput, assistantTurns, draft]);

  const rehearse = useCallback(async (opts: { index?: number; message?: string }) => {
    const index = opts.index ?? slideIndex;
    const message = opts.message?.trim();
    setError('');
    if (message) setRehearsalTurns((t) => [...t, { role: 'viewer', text: message }]);
    setSlideIndex(index);
    setBusy('rehearse');
    try {
      const r = await api.webinars.builderRehearse({ draft, slideIndex: index, message, history: rehearsalTurns });
      if (r.model) setModel(r.model);
      setRehearsalTurns((t) => [...t, { role: 'presenter', text: r.say }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(''); }
  }, [draft, rehearsalTurns, slideIndex]);

  const current = draft.slides[slideIndex];

  return (
    <div className="webinar-builder" style={{ display: 'grid', gap: isMobile ? 12 : 18, minWidth: 0 }}>
      <div style={{ ...card, padding: isMobile ? 14 : 18, display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
        <div>
          <div className="apex-eyebrow" style={{ marginBottom: 6 }}>Revenue · Interactive AI webinar</div>
          <h2 className="apex-display" style={{ margin: 0, fontSize: isMobile ? 18 : 24 }}>Webinar Builder</h2>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <select aria-label="Open webinar" value={catalogId} onChange={(e) => loadCatalog(e.target.value)} style={{ ...field, width: 240 }}>
            <option value="">+ New webinar</option>
            {catalog.map((c) => <option key={c.id} value={c.id}>{c.title} ({c.status})</option>)}
          </select>
          <button onClick={() => void save()} disabled={busy === 'save'} style={primary} data-testid="save-webinar">
            <Save size={14} /> {busy === 'save' ? 'Saving…' : catalogId ? 'Save changes' : 'Save draft'}
          </button>
        </div>
      </div>
      {(error || notice) && <div style={{ ...card, padding: 12, color: error ? 'var(--color-apex-red)' : 'var(--color-apex-green, #3d7550)', fontSize: 13 }}>{error || notice}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : 'minmax(0, 1.25fr) minmax(0, 1fr)', gap: isMobile ? 12 : 18, alignItems: 'start' }}>
        {/* ── Editor ── */}
        <div style={{ display: 'grid', gap: 12, minWidth: 0 }}>
          <section style={{ ...card, padding: 16, display: 'grid', gap: 12 }}>
            <div>
              <label style={label} htmlFor="wb-title">Webinar title</label>
              <input id="wb-title" data-testid="webinar-title" value={draft.title} onChange={(e) => patch({ title: e.target.value })} placeholder="e.g. Never Miss Another Customer Call" style={{ ...field, fontSize: 16, fontWeight: 700 }} />
            </div>
            <div>
              <label style={label} htmlFor="wb-desc">Description</label>
              <textarea id="wb-desc" rows={2} value={draft.description ?? ''} onChange={(e) => patch({ description: e.target.value })} style={field} />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 12 }}>
              <div>
                <label style={label} htmlFor="wb-avatar"><UserRound size={11} style={{ verticalAlign: '-1px' }} /> Presenter avatar</label>
                <select id="wb-avatar" data-testid="avatar-select" value={avatarChoice} style={field}
                  onChange={(e) => patch({ hostAvatar: e.target.value === 'custom' ? 'anam:' + customAvatarId : e.target.value, hostName: '' })}>
                  {(avatars.length ? avatars : [{ id: 'marcus-cole', label: 'Marcus Cole (default)', configured: true } as WebinarAvatarOption]).map((a) => (
                    <option key={a.id} value={a.id}>{a.label}{a.configured ? '' : ' — not configured'}</option>
                  ))}
                </select>
                {avatarChoice === 'custom' && (
                  <input aria-label="Anam avatar ID" placeholder="Paste Anam avatar ID" value={customAvatarId} style={{ ...field, marginTop: 6 }}
                    onChange={(e) => { setCustomAvatarId(e.target.value); patch({ hostAvatar: 'anam:' + e.target.value.trim() }); }} />
                )}
                {selectedAvatar && <div style={{ fontSize: 11, color: 'var(--color-apex-muted)', marginTop: 5 }}>{selectedAvatar.description}{selectedAvatar.brandVoice ? ' Voice: ' + (selectedAvatar.brandVoice.provider === 'cartesia' ? 'Cartesia ' : 'ElevenLabs ') + selectedAvatar.brandVoice.voiceId + ' (natural pitch/speed).' : ''}</div>}
              </div>
              <div>
                <label style={label} htmlFor="wb-host">Presenter display name</label>
                <input id="wb-host" value={draft.hostName ?? ''} placeholder={selectedAvatar?.hostName ?? 'Marcus Cole'} onChange={(e) => patch({ hostName: e.target.value })} style={field} />
              </div>
              <div>
                <label style={label} htmlFor="wb-cta">Main button label</label>
                <input id="wb-cta" value={draft.ctaLabel ?? ''} onChange={(e) => patch({ ctaLabel: e.target.value })} style={field} />
              </div>
              <div>
                <label style={label} htmlFor="wb-cta-url">Main button link</label>
                <input id="wb-cta-url" value={draft.ctaUrl ?? ''} onChange={(e) => patch({ ctaUrl: e.target.value })} style={field} />
              </div>
            </div>
          </section>

          <section style={{ ...card, padding: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
              <strong style={{ fontSize: 14 }}><Presentation size={14} style={{ verticalAlign: '-2px' }} /> Slides & content blocks ({draft.slides.length})</strong>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {BLOCK_TYPES.map((b) => (
                  <button key={b.id} style={btn} onClick={() => addBlock(b.id)} data-testid={'add-' + b.id}><Plus size={12} /> {b.label}</button>
                ))}
              </div>
            </div>
            {draft.slides.length === 0 && <div style={{ color: 'var(--color-apex-muted)', fontSize: 13, padding: '14px 0' }}>No blocks yet. Add one above, or ask the Producer AI to build the whole webinar for you.</div>}
            <div style={{ display: 'grid', gap: 10 }}>
              {draft.slides.map((s, i) => (
                <div key={s.id + i} data-testid="webinar-block" style={{ border: '1px solid var(--color-apex-line)', borderRadius: 9, padding: 12, background: i === slideIndex ? 'rgba(201,166,107,0.07)' : 'transparent' }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--color-apex-muted)' }}>#{i + 1}</span>
                    <select aria-label="Block type" value={s.blockType ?? 'slide'} onChange={(e) => patchBlock(i, { blockType: e.target.value as BlockType })} style={{ ...field, width: 150, padding: '5px 8px' }}>
                      {BLOCK_TYPES.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}
                    </select>
                    <input aria-label="Block title" value={s.title} onChange={(e) => patchBlock(i, { title: e.target.value })} style={{ ...field, flex: 1, minWidth: 140, fontWeight: 650 }} />
                    <button title="Move up" style={btn} onClick={() => moveBlock(i, -1)} disabled={i === 0}><ArrowUp size={12} /></button>
                    <button title="Move down" style={btn} onClick={() => moveBlock(i, 1)} disabled={i === draft.slides.length - 1}><ArrowDown size={12} /></button>
                    <button title="Remove" style={btn} onClick={() => removeBlock(i)}><Trash2 size={12} /></button>
                  </div>
                  <textarea aria-label="Bullets" rows={2} placeholder="On-screen bullets, one per line" value={s.bullets.join('\n')}
                    onChange={(e) => patchBlock(i, { bullets: e.target.value.split('\n').slice(0, 8) })} style={{ ...field, marginBottom: 6 }} />
                  <textarea aria-label="Presenter script" rows={3} placeholder="What the presenter says on this block" value={s.narration}
                    onChange={(e) => patchBlock(i, { narration: e.target.value })} style={field} />
                  {s.blockType === 'media' && (
                    <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                      <select aria-label="Media kind" value={s.mediaKind ?? 'video'} onChange={(e) => patchBlock(i, { mediaKind: e.target.value as 'image' | 'video' })} style={{ ...field, width: 110 }}>
                        <option value="video">Video</option><option value="image">Image</option>
                      </select>
                      <input aria-label="Media URL" placeholder="https://… (image or video URL)" value={s.mediaUrl ?? ''} onChange={(e) => patchBlock(i, { mediaUrl: e.target.value })} style={field} />
                    </div>
                  )}
                  {s.blockType === 'cta' && (
                    <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                      <input aria-label="Button label" placeholder="Button label" value={s.ctaLabel ?? ''} onChange={(e) => patchBlock(i, { ctaLabel: e.target.value })} style={{ ...field, width: 160 }} />
                      <input aria-label="Button link" placeholder="https://buildmybot.app" value={s.ctaUrl ?? ''} onChange={(e) => patchBlock(i, { ctaUrl: e.target.value })} style={field} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
        </div>

        {/* ── AI panels ── */}
        <div style={{ display: 'grid', gap: 12, minWidth: 0 }}>
          <section style={{ ...card, padding: 14, display: 'grid', gap: 10 }} aria-label="AI walkthrough assistant">
            <strong style={{ fontSize: 14 }}><Sparkles size={14} style={{ verticalAlign: '-2px' }} color="#7d5f36" /> Producer AI — build it by talking</strong>
            <div data-testid="assistant-log" style={{ display: 'grid', gap: 8, maxHeight: 340, overflowY: 'auto', paddingRight: 4 }}>
              {assistantTurns.map((t, i) => <Bubble key={i} turn={t} presenterName={presenterName} />)}
              {busy === 'assist' && <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>Working on it…</div>}
              <div ref={assistantEnd} />
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <textarea data-testid="assistant-input" rows={2} value={assistantInput} placeholder="Say it however you like…" style={field}
                onChange={(e) => setAssistantInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void askAssistant(); } }} />
              <button style={primary} onClick={() => void askAssistant()} disabled={busy === 'assist'} data-testid="assistant-send"><Send size={14} /></button>
            </div>
          </section>

          <section style={{ ...card, padding: 14, display: 'grid', gap: 10 }} aria-label="Presenter run-through">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 14 }}><Bot size={14} style={{ verticalAlign: '-2px' }} color="#7d5f36" /> Run-through with {presenterName}</strong>
              <div style={{ display: 'flex', gap: 6 }}>
                <button style={primary} data-testid="handsfree-open" disabled={draft.slides.length === 0} onClick={() => {
                  setStageOpen(true);
                  // Tie the lead summary to the newest live session of this webinar, when one exists.
                  void api.webinars.list().then((s) => setStageSessionId(s.find((x) => catalogId && x.webinar_id === catalogId)?.id)).catch(() => {});
                }}><Play size={12} /> Hands-free run</button>
                <button style={btn} onClick={() => { setRehearsalTurns([]); void rehearse({ index: 0 }); }} disabled={busy === 'rehearse' || draft.slides.length === 0} data-testid="rehearse-start"><Mic size={12} /> Start</button>
                <button style={btn} onClick={() => void rehearse({ index: Math.min(slideIndex + 1, draft.slides.length - 1) })} disabled={busy === 'rehearse' || slideIndex >= draft.slides.length - 1} data-testid="rehearse-next">Next block <ChevronRight size={12} /></button>
              </div>
            </div>
            {current && (
              <div style={{ border: '1px solid var(--color-apex-line)', borderRadius: 9, padding: 12, background: '#090b0f' }}>
                <div style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#c9a66b' }}>Block {slideIndex + 1} of {draft.slides.length} · {current.blockType ?? 'slide'}</div>
                <div style={{ fontWeight: 750, fontSize: 16, margin: '4px 0' }}>{current.title}</div>
                {current.bullets.length > 0 && <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--color-apex-muted)' }}>{current.bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>}
                {current.blockType === 'cta' && current.ctaLabel && <div style={{ marginTop: 8 }}><span style={{ ...primary, cursor: 'default' }}>{current.ctaLabel}</span></div>}
              </div>
            )}
            <div data-testid="rehearsal-log" style={{ display: 'grid', gap: 8, maxHeight: 380, overflowY: 'auto', paddingRight: 4 }}>
              {rehearsalTurns.length === 0 && <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>Press Start: the AI presenter pitches block by block and you play the prospect — ask questions, push back on price, see how it sells.</div>}
              {rehearsalTurns.map((t, i) => <Bubble key={i} turn={t} presenterName={presenterName} />)}
              {busy === 'rehearse' && <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>{presenterName} is talking…</div>}
              <div ref={rehearsalEnd} />
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <input data-testid="rehearsal-input" value={rehearsalInput} placeholder={'Reply to ' + presenterName + ' as a prospect…'} style={field}
                onChange={(e) => setRehearsalInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { const m = rehearsalInput; setRehearsalInput(''); void rehearse({ message: m }); } }} />
              <button style={primary} disabled={busy === 'rehearse' || !rehearsalInput.trim()} onClick={() => { const m = rehearsalInput; setRehearsalInput(''); void rehearse({ message: m }); }} data-testid="rehearsal-send"><Send size={14} /></button>
            </div>
            <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>
              Text run-through uses APEX's SALES model route{model ? ' (last reply: ' + model + ')' : ''}. The live room streams the selected Anam avatar with this same sales prompt.
            </div>
          </section>
        </div>
      </div>
      {stageOpen && (
        <WebinarStage
          draft={draft}
          presenterName={presenterName}
          avatarId={avatarChoice === 'custom' ? (draft.hostAvatar ?? 'custom') : avatarChoice}
          imageUrl={selectedAvatar?.imageUrl ?? null}
          sessionId={stageSessionId}
          onClose={() => setStageOpen(false)}
        />
      )}
    </div>
  );
}
