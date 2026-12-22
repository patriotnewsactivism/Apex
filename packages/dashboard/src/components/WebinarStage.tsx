import { useCallback, useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Play, Square, Volume2, X } from 'lucide-react';
import { connectStageAvatar, type StageAvatar } from '../lib/webinarAvatar.js';
import { api, type LeadRating, type WebinarChatTurn, type WebinarDraft, type WebinarLeadScore, type WebinarLeadSummary } from '../lib/api.js';

// Hands-free webinar stage: the AI presenter runs the whole deck on its own —
// presents each block, asks the audience questions, waits for an answer
// (microphone, typed, or a clearly-labeled simulated-audience script), responds,
// handles objections, then auto-advances. Lead interest is scored live after
// every attendee turn and summarized at the end.

type Caption = { who: string; text: string; kind: 'presenter' | 'audience' | 'simulated' | 'system' };
type SpeechRecognitionLike = {
  lang: string; interimResults: boolean; continuous: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
  onerror: (() => void) | null; onend: (() => void) | null; start: () => void; stop: () => void;
};

declare global {
  interface Window {
    __webinarAudioLog?: Array<{ t: number; text: string }>;
    __webinarDone?: boolean;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    SpeechRecognition?: new () => SpeechRecognitionLike;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ratingColor: Record<LeadRating, string> = { high: '#4fbf73', medium: '#e2b04a', low: '#8b8f98' };

/** "3|text" lines: answer to give at block 3 (1-based). Several lines per block = several Q&A rounds. */
export function parseAudienceScript(script: string): Map<number, string[]> {
  const map = new Map<number, string[]>();
  for (const line of script.split('\n')) {
    const m = line.match(/^\s*(\d+)\s*\|\s*(.+)$/);
    if (!m) continue;
    const idx = Number(m[1]) - 1;
    map.set(idx, [...(map.get(idx) ?? []), m[2]!.trim()]);
  }
  return map;
}

export function micSupported(): boolean {
  return typeof window !== 'undefined' && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
}

function listenOnce(timeoutMs: number): Promise<string | null> {
  const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Ctor) return Promise.resolve(null);
  return new Promise((resolve) => {
    const rec = new Ctor();
    rec.lang = 'en-US'; rec.interimResults = false; rec.continuous = false;
    let text = '';
    let done = false;
    const finish = () => { if (done) return; done = true; try { rec.stop(); } catch { /* noop */ } resolve(text.trim() || null); };
    rec.onresult = (e) => { for (let i = 0; i < e.results.length; i += 1) text += ' ' + (e.results[i]![0]?.transcript ?? ''); };
    rec.onerror = finish;
    rec.onend = finish;
    try { rec.start(); } catch { finish(); }
    setTimeout(finish, timeoutMs);
  });
}

export function WebinarStage({ draft, presenterName, avatarId, imageUrl, sessionId, onClose }: {
  draft: WebinarDraft; presenterName: string; avatarId: string; imageUrl?: string | null; sessionId?: string; onClose: () => void;
}) {
  const [voiceOn, setVoiceOn] = useState(true);
  const [micOn, setMicOn] = useState(micSupported());
  const [script, setScript] = useState('');
  const [running, setRunning] = useState(false);
  const [slideIndex, setSlideIndex] = useState(0);
  const [caption, setCaption] = useState<Caption | null>(null);
  const [status, setStatus] = useState('Ready');
  const [speaking, setSpeaking] = useState(false);
  const [lead, setLead] = useState<WebinarLeadScore | null>(null);
  const [turns, setTurns] = useState<WebinarChatTurn[]>([]);
  const [summary, setSummary] = useState<WebinarLeadSummary | null>(null);
  const [storage, setStorage] = useState('');
  const [typed, setTyped] = useState('');
  const turnsRef = useRef<WebinarChatTurn[]>([]);
  const scoreHistory = useRef<WebinarLeadSummary['history']>([]);
  const cancelled = useRef(false);
  const typedResolver = useRef<((v: string | null) => void) | null>(null);
  const logEnd = useRef<HTMLDivElement>(null);
  // Animated talking avatar (Anam). Opt-in per run so a session only starts when Matthew asks for it.
  const [avatarOn, setAvatarOn] = useState(false);
  const [avatarLive, setAvatarLive] = useState(false);
  const avatarRef = useRef<StageAvatar | null>(null);
  const avatarVideoId = useRef('webinar-stage-avatar-' + Math.random().toString(36).slice(2));

  useEffect(() => { logEnd.current?.scrollIntoView({ block: 'nearest' }); }, [turns]);
  useEffect(() => () => { cancelled.current = true; avatarRef.current?.stop(); avatarRef.current = null; }, []);

  const stopAvatar = () => { avatarRef.current?.stop(); avatarRef.current = null; setAvatarLive(false); };

  const pushTurn = (t: WebinarChatTurn) => { turnsRef.current = [...turnsRef.current, t]; setTurns(turnsRef.current); };

  const speak = useCallback(async (text: string) => {
    setCaption({ who: presenterName, text, kind: 'presenter' });
    setSpeaking(true);
    try {
      const avatar = avatarRef.current;
      if (avatar) {
        try {
          (window.__webinarAudioLog ??= []).push({ t: performance.now(), text });
          await avatar.speak(text);
          await sleep(350);
          return;
        } catch {
          // Avatar dropped mid-run: fall back to the still image + cached voice for the rest.
          avatar.stop(); avatarRef.current = null; setAvatarLive(false);
          setStatus('Animated avatar stopped; continuing with the still image and voice.');
        }
      }
      if (!voiceOn) { await sleep(Math.min(16000, 1500 + text.split(/\s+/).length * 330)); return; }
      const blob = await api.webinars.builderTts(text, avatarId);
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      await new Promise<void>((resolve) => {
        let done = false;
        const fin = () => { if (!done) { done = true; resolve(); } };
        audio.onended = fin;
        audio.onerror = fin;
        audio.onloadedmetadata = () => { setTimeout(fin, ((Number.isFinite(audio.duration) ? audio.duration : 30) * 1000) + 1200); };
        (window.__webinarAudioLog ??= []).push({ t: performance.now(), text });
        audio.play().catch(() => { setTimeout(fin, Math.min(30000, 1500 + text.split(/\s+/).length * 380)); });
      });
      await sleep(350);
      URL.revokeObjectURL(url);
    } catch (err) {
      setStatus('Voice unavailable, continuing with captions: ' + (err instanceof Error ? err.message : String(err)));
      await sleep(Math.min(16000, 1500 + text.split(/\s+/).length * 330));
    } finally { setSpeaking(false); }
  }, [avatarId, presenterName, voiceOn]);

  const scoreNow = useCallback(async () => {
    const r = await api.webinars.builderLeadSummary({ history: turnsRef.current, scoreHistory: scoreHistory.current });
    const point = { turn: turnsRef.current.length, score: r.summary.score, rating: r.summary.rating, reason: r.summary.reason };
    scoreHistory.current = [...scoreHistory.current, point];
    setLead(r.summary);
  }, []);

  const getAnswer = useCallback(async (queue: string[] | undefined, scripted: boolean): Promise<{ text: string; simulated: boolean } | null> => {
    const sim = queue?.shift();
    if (sim) {
      setStatus('Simulated audience is answering…');
      await sleep(1400);
      return { text: sim, simulated: true };
    }
    const windowMs = scripted ? 2500 : 12000;
    setStatus(micOn ? 'Listening — answer out loud (or type below)…' : 'Waiting for an answer (type below)…');
    const typedP = new Promise<string | null>((resolve) => { typedResolver.current = resolve; setTimeout(() => resolve(null), windowMs); });
    const heard = micOn && !scripted ? listenOnce(windowMs) : Promise.resolve(null);
    const first = await Promise.race([typedP, heard.then((h) => h ?? typedP)]);
    typedResolver.current = null;
    return first ? { text: first, simulated: false } : null;
  }, [micOn]);

  const run = useCallback(async () => {
    cancelled.current = false;
    window.__webinarDone = false;
    setRunning(true);
    stopAvatar();
    if (avatarOn) {
      setStatus('Connecting the animated avatar…');
      const av = await connectStageAvatar(avatarVideoId.current, avatarId, draft);
      if (cancelled.current) { av?.stop(); setRunning(false); window.__webinarDone = true; return; }
      if (av) { avatarRef.current = av; setAvatarLive(true); }
      else setStatus('Animated avatar unavailable; using the still image and voice.');
    }
    setSummary(null); setLead(null); setTurns([]); turnsRef.current = []; scoreHistory.current = [];
    const queues = parseAudienceScript(script);
    const scripted = queues.size > 0;
    const total = draft.slides.length;
    try {
      for (let i = 0; i < total && !cancelled.current; i += 1) {
        setSlideIndex(i);
        setStatus(presenterName + ' is preparing block ' + (i + 1) + '…');
        let r = await api.webinars.builderRehearse({ draft, slideIndex: i, history: turnsRef.current, brief: true, autoAdvance: true });
        pushTurn({ role: 'presenter', text: r.say });
        await speak(r.say);
        for (let round = 0; round < 3 && r.askedQuestion && !cancelled.current; round += 1) {
          const answer = await getAnswer(queues.get(i), scripted);
          if (!answer) {
            pushTurn({ role: 'viewer', text: '', ignored: true });
            setCaption({ who: 'Audience', text: '(no answer)', kind: 'system' });
            await scoreNow();
            break;
          }
          pushTurn({ role: 'viewer', text: answer.text, simulated: answer.simulated });
          setCaption({ who: answer.simulated ? 'SIMULATED AUDIENCE' : 'Audience', text: answer.text, kind: answer.simulated ? 'simulated' : 'audience' });
          await scoreNow();
          await sleep(900);
          setStatus(presenterName + ' is responding…');
          r = await api.webinars.builderRehearse({ draft, slideIndex: i, message: answer.text, history: turnsRef.current.slice(0, -1), brief: true, autoAdvance: true });
          pushTurn({ role: 'presenter', text: r.say });
          await speak(r.say);
          if (!(queues.get(i)?.length) && scripted) break;
        }
        setStatus(i < total - 1 ? 'Advancing to the next block…' : 'Wrapping up…');
        await sleep(700);
      }
      if (!cancelled.current) {
        const r = await api.webinars.builderLeadSummary({ history: turnsRef.current, scoreHistory: scoreHistory.current, sessionId });
        setSummary(r.summary);
        setLead(r.summary);
        setStorage(r.storage.stored ? 'Saved with session: ' + r.storage.where : r.storage.where);
        setStatus('Webinar complete');
        setCaption(null);
      }
    } catch (err) {
      setStatus('Stopped: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setRunning(false);
      window.__webinarDone = true;
    }
    stopAvatar();
  }, [avatarId, avatarOn, draft, getAnswer, presenterName, scoreNow, script, sessionId, speak]);

  const block = draft.slides[slideIndex];
  const badge = lead ? lead.rating : 'low';

  return (
    <div data-testid="webinar-stage" style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'radial-gradient(circle at 30% 20%, #1b1f27, #07080b 70%)', color: '#f4eee4', display: 'grid', gridTemplateRows: 'auto 1fr auto', fontFamily: 'inherit' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '14px 22px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 800, letterSpacing: '0.12em', color: running ? '#ff5a5a' : '#8b8f98' }}>
          <span style={{ width: 8, height: 8, borderRadius: 99, background: running ? '#ff5a5a' : '#555' }} /> {running ? 'LIVE' : summary ? 'ENDED' : 'READY'}
        </span>
        <div style={{ fontWeight: 800, fontSize: 18, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{draft.title || 'BuildMyBot webinar'}</div>
        <div style={{ fontSize: 12, color: '#9b9da4' }}>Block {Math.min(slideIndex + 1, draft.slides.length)} of {draft.slides.length} · auto-advance</div>
        <div data-testid="lead-badge" title={lead?.reason ?? ''} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', borderRadius: 999, border: '1px solid ' + ratingColor[badge], background: 'rgba(0,0,0,0.35)', maxWidth: 520 }}>
          <span style={{ fontSize: 10, letterSpacing: '0.1em', color: '#9b9da4' }}>LEAD INTEREST</span>
          <strong style={{ color: ratingColor[badge], fontSize: 14 }}>{badge.toUpperCase()}</strong>
          <span style={{ fontSize: 12, color: '#d8d2c6', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{lead ? lead.score + ' · ' + lead.reason.replace(/^\w+: /, '') : 'no engagement yet'}</span>
        </div>
        <button onClick={() => { cancelled.current = true; onClose(); }} aria-label="Close stage" style={{ background: 'transparent', border: 0, color: '#9b9da4', cursor: 'pointer' }}><X size={18} /></button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.7fr) minmax(320px, 1fr)', gap: 20, padding: 22, minHeight: 0 }}>
        <section style={{ borderRadius: 16, border: '1px solid rgba(201,166,107,0.25)', background: 'linear-gradient(160deg, #12151b, #0b0d11)', padding: '38px 44px', display: 'flex', flexDirection: 'column', justifyContent: 'center', minHeight: 0, position: 'relative' }}>
          {block ? (
            <>
              <div style={{ fontSize: 13, letterSpacing: '0.16em', textTransform: 'uppercase', color: '#c9a66b', marginBottom: 12 }}>{block.kicker || block.blockType || 'BuildMyBot'}</div>
              <h1 data-testid="stage-slide-title" style={{ margin: 0, fontSize: 44, lineHeight: 1.1 }}>{block.title}</h1>
              {block.bullets.length > 0 && (
                <ul style={{ marginTop: 26, paddingLeft: 26, fontSize: 24, lineHeight: 1.55, color: '#e7e1d6' }}>{block.bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>
              )}
              {block.blockType === 'media' && (
                block.mediaUrl
                  ? (block.mediaKind === 'image' ? <img src={block.mediaUrl} alt="" style={{ marginTop: 20, maxHeight: 300, borderRadius: 10 }} /> : <video src={block.mediaUrl} autoPlay muted loop style={{ marginTop: 20, maxHeight: 300, borderRadius: 10 }} />)
                  : <div style={{ marginTop: 24, padding: 30, border: '1px dashed rgba(255,255,255,0.2)', borderRadius: 12, color: '#9b9da4', fontSize: 16 }}>Demo video placeholder — add the video link in the builder</div>
              )}
              {(block.blockType === 'cta' || slideIndex === draft.slides.length - 1) && (
                <div style={{ marginTop: 30 }}><span style={{ display: 'inline-block', padding: '14px 26px', borderRadius: 10, background: '#c9a66b', color: '#14110c', fontWeight: 800, fontSize: 20 }}>{block.ctaLabel || draft.ctaLabel || 'Start free'} → {(block.ctaUrl || draft.ctaUrl || 'https://buildmybot.app').replace(/^https?:\/\//, '')}</span></div>
              )}
            </>
          ) : <div style={{ color: '#9b9da4' }}>Add blocks in the builder first.</div>}
          <div style={{ position: 'absolute', bottom: 14, right: 18, fontSize: 11, color: '#6f7279' }}>{(draft.ctaUrl || 'https://buildmybot.app').replace(/^https?:\/\//, '').split(/[\/#?]/)[0]}</div>
        </section>

        <aside style={{ display: 'grid', gridTemplateRows: 'auto 1fr', gap: 14, minHeight: 0 }}>
          <div style={{ borderRadius: 16, overflow: 'hidden', border: '2px solid ' + (speaking ? '#c9a66b' : 'rgba(255,255,255,0.1)'), background: '#0a0b0e', position: 'relative', aspectRatio: '4 / 3' }}>
            <video id={avatarVideoId.current} data-testid="presenter-avatar" autoPlay playsInline style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', visibility: avatarLive ? 'visible' : 'hidden', position: avatarLive ? 'static' : 'absolute', inset: 0, background: '#050609' }} />
            {avatarLive ? null : imageUrl ? <img data-testid="presenter-image" src={imageUrl} alt={presenterName} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
              : <div style={{ height: '100%', display: 'grid', placeItems: 'center', fontSize: 64, fontWeight: 800, color: '#c9a66b' }}>{presenterName.split(' ').map((p) => p[0]).join('')}</div>}
            <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, padding: '10px 14px', background: 'linear-gradient(transparent, rgba(0,0,0,0.85))', display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong>{presenterName}</strong><span style={{ fontSize: 11, color: '#c9a66b', border: '1px solid #c9a66b', borderRadius: 99, padding: '1px 7px' }}>AI presenter</span>
              {speaking && <Volume2 size={15} color="#c9a66b" style={{ marginLeft: 'auto' }} />}
            </div>
          </div>
          <div data-testid="stage-log" style={{ borderRadius: 12, border: '1px solid rgba(255,255,255,0.08)', background: 'rgba(0,0,0,0.3)', padding: 12, overflowY: 'auto', minHeight: 0, fontSize: 12.5, lineHeight: 1.45 }}>
            {!running && !summary && (
              <div style={{ display: 'grid', gap: 10 }}>
                <div style={{ fontWeight: 700 }}>Hands-free run</div>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" data-testid="stage-avatar" checked={avatarOn} onChange={(e) => setAvatarOn(e.target.checked)} /> Animated talking avatar (Anam, Marcus Cole webinar persona)</label>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" checked={voiceOn} onChange={(e) => setVoiceOn(e.target.checked)} /> Presenter voice (Cartesia, cached per line)</label>
                <label style={{ display: 'flex', gap: 8, alignItems: 'center', opacity: micSupported() ? 1 : 0.5 }}><input type="checkbox" checked={micOn} disabled={!micSupported()} onChange={(e) => setMicOn(e.target.checked)} /> {micOn ? <Mic size={13} /> : <MicOff size={13} />} Answer by microphone (browser speech-to-text){micSupported() ? '' : ' — not supported in this browser'}</label>
                <label style={{ fontSize: 11, color: '#9b9da4' }}>Optional simulated audience (for demos): one line per answer as "block|text". Shown on screen labeled SIMULATED AUDIENCE.</label>
                <textarea data-testid="stage-script" rows={5} value={script} onChange={(e) => setScript(e.target.value)} style={{ background: '#0d0f13', color: '#f4eee4', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 8, padding: 8, fontSize: 12 }} placeholder={'1|I run a plumbing company with two trucks\n6|What plan would you put me on?'} />
                <button data-testid="stage-start" onClick={() => void run()} disabled={draft.slides.length === 0} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, justifyContent: 'center', padding: '10px 14px', borderRadius: 9, border: 0, background: '#c9a66b', color: '#14110c', fontWeight: 800, cursor: 'pointer' }}><Play size={15} /> Start the webinar</button>
              </div>
            )}
            {turns.map((t, i) => (
              <div key={i} data-role={t.role} style={{ marginBottom: 8, color: t.role === 'presenter' ? '#f4eee4' : '#e2c48f' }}>
                <span style={{ fontSize: 10, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#8b8f98' }}>{t.role === 'presenter' ? presenterName : t.simulated ? 'Simulated audience' : 'Audience'}</span><br />
                {t.ignored ? <em style={{ color: '#8b8f98' }}>(no answer)</em> : t.text}
              </div>
            ))}
            <div ref={logEnd} />
          </div>
        </aside>
      </div>

      <div style={{ padding: '12px 22px 18px', borderTop: '1px solid rgba(255,255,255,0.08)', display: 'grid', gap: 8 }}>
        {caption && (
          <div data-testid="stage-caption" style={{ fontSize: caption.kind === 'presenter' ? 19 : 21, lineHeight: 1.45, maxHeight: 120, overflow: 'hidden', color: caption.kind === 'presenter' ? '#ffffff' : '#ffd88a' }}>
            <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: '0.12em', padding: '2px 8px', borderRadius: 4, marginRight: 10, background: caption.kind === 'simulated' ? '#7a4b00' : caption.kind === 'presenter' ? '#2a2f3a' : '#3a2f12', color: caption.kind === 'simulated' ? '#ffd88a' : '#c9a66b', verticalAlign: '3px' }}>
              {caption.kind === 'simulated' ? 'SIMULATED AUDIENCE RESPONSE' : caption.who.toUpperCase()}
            </span>
            {caption.text}
          </div>
        )}
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 12, color: '#9b9da4' }}>
          <span data-testid="stage-status" style={{ flex: 1 }}>{status}</span>
          {running && (
            <>
              <input data-testid="stage-typed" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Type an answer…"
                onKeyDown={(e) => { if (e.key === 'Enter' && typedResolver.current) { typedResolver.current(typed.trim() || null); setTyped(''); } }}
                style={{ width: 320, background: '#0d0f13', color: '#f4eee4', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 8, padding: '6px 9px' }} />
              <button onClick={() => { cancelled.current = true; }} style={{ display: 'inline-flex', gap: 5, alignItems: 'center', background: 'transparent', color: '#e58b92', border: '1px solid #e58b92', borderRadius: 8, padding: '5px 9px', cursor: 'pointer' }}><Square size={12} /> Stop</button>
            </>
          )}
        </div>
      </div>

      {summary && (
        <div data-testid="lead-summary" style={{ position: 'absolute', inset: '70px 22% 90px', borderRadius: 16, background: 'rgba(10,12,16,0.97)', border: '1px solid ' + ratingColor[summary.rating], padding: '26px 32px', overflowY: 'auto', boxShadow: '0 30px 80px rgba(0,0,0,0.6)' }}>
          <div style={{ fontSize: 12, letterSpacing: '0.14em', color: '#9b9da4' }}>LEAD SUMMARY</div>
          <div style={{ fontSize: 34, fontWeight: 800, color: ratingColor[summary.rating], margin: '6px 0' }}>{summary.rating.toUpperCase()} interest · {summary.score}/100</div>
          <div style={{ color: '#d8d2c6', marginBottom: 14 }}>{summary.reason}</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px 24px', fontSize: 15 }}>
            <div><b>Business:</b> {summary.facts.businessType ?? '—'}</div>
            <div><b>Size:</b> {summary.facts.teamSize ?? '—'}</div>
            <div><b>Missed calls:</b> {summary.facts.missedCalls ?? '—'}</div>
            <div><b>Questions:</b> asked {summary.facts.questionsAsked}, answered {summary.facts.questionsAnswered}, ignored {summary.facts.questionsIgnored}</div>
            <div style={{ gridColumn: '1 / -1' }}><b>Objections:</b> {summary.facts.objections.join(', ') || 'none'}</div>
            <div style={{ gridColumn: '1 / -1' }}><b>Buying signals:</b> {summary.facts.buyingSignals.join(', ') || 'none'}</div>
            <div style={{ gridColumn: '1 / -1' }}><b>Recommended plan:</b> {summary.recommendedPlan}</div>
            <div style={{ gridColumn: '1 / -1' }}><b>Next step:</b> {summary.nextStep}</div>
          </div>
          <div style={{ marginTop: 14, fontSize: 13, color: '#9b9da4' }}>Score history: {summary.history.map((h) => h.rating[0]!.toUpperCase() + h.score).join(' → ') || '—'}</div>
          <div style={{ marginTop: 6, fontSize: 12, color: '#6f7279' }}>{storage}</div>
        </div>
      )}
    </div>
  );
}
