import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ListPlus, Pause, Phone, PhoneOff, Play, Settings, Square } from 'lucide-react';
import {
  api,
  type NewsroomCall,
  type NewsroomCallCampaign,
  type NewsroomCallPitch,
  type NewsroomCallTypeId,
  type NewsroomCallerId,
  type NewsroomCallsOverview,
  type NewsroomListPerson,
} from '../lib/api.js';

// ─── Calls from the newsroom ─────────────────────────────────────────────────
// Marcus Cole or Hank Vance calls one person, or everyone on a list. Each person
// needs one tick that says they are OK to call. A list starts with the same two
// confirmations (and the four-digit code for five or more) as every other send.

const control: CSSProperties = {
  width: '100%', minWidth: 0, maxWidth: '100%', padding: '10px 11px', borderRadius: 6, boxSizing: 'border-box',
  background: 'var(--color-apex-card)', border: '1px solid var(--color-apex-line)', color: 'var(--color-apex-text)',
  fontFamily: 'var(--font-sans)', fontSize: 14,
};
const button: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 40, padding: '8px 14px',
  borderRadius: 6, border: '1px solid var(--color-apex-line)', background: 'var(--color-apex-card)',
  color: 'var(--color-apex-text)', fontSize: 13, cursor: 'pointer',
};
const primary: CSSProperties = { ...button, borderColor: 'var(--color-apex-orange)', color: 'var(--color-apex-orange)', fontWeight: 600 };
const danger: CSSProperties = { ...button, borderColor: 'var(--color-apex-red)', color: 'var(--color-apex-red)', fontWeight: 600 };
const muted: CSSProperties = { color: 'var(--color-apex-muted)', fontSize: 12.5, lineHeight: 1.5 };
const row: CSSProperties = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' };
const line: CSSProperties = { borderTop: '1px solid var(--color-apex-line)', paddingTop: 12, marginTop: 14 };

const STATUS: Record<NewsroomCall['status'], [label: string, tone: string]> = {
  queued: ['Waiting', 'var(--color-apex-muted)'],
  dialing: ['Ringing', 'var(--color-apex-orange)'],
  talking: ['Talking', 'var(--color-apex-green)'],
  done: ['Finished', 'var(--color-apex-cyan)'],
  no_answer: ['No answer', 'var(--color-apex-muted)'],
  machine: ['Voicemail', 'var(--color-apex-muted)'],
  failed: ['Failed', 'var(--color-apex-red)'],
  unknown: ['Not sure', 'var(--color-apex-red)'],
  blocked: ['Not allowed', 'var(--color-apex-red)'],
  cancelled: ['Not called', 'var(--color-apex-muted)'],
};
const CAMPAIGN_STATUS: Record<NewsroomCallCampaign['status'], [string, string]> = {
  ready: ['Not started', 'var(--color-apex-muted)'],
  running: ['Calling', 'var(--color-apex-green)'],
  paused: ['Paused', 'var(--color-apex-orange)'],
  stopped: ['Stopped', 'var(--color-apex-red)'],
  done: ['Finished', 'var(--color-apex-cyan)'],
};

const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : 'That did not work.');
const when = (iso: string): string => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const length = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

function Label({ text, children }: { text: string; children: ReactNode }) {
  return (
    <label style={{ display: 'block', minWidth: 0 }}>
      <span style={{ display: 'block', fontSize: 12.5, fontWeight: 600, marginBottom: 5 }}>{text}</span>
      {children}
    </label>
  );
}

function Tag({ value: [text, tone] }: { value: [string, string] }) {
  return <span style={{ color: tone, border: `1px solid ${tone}`, borderRadius: 4, padding: '1px 7px', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}>{text}</span>;
}

function Notice({ error, children }: { error?: boolean; children: ReactNode }) {
  return (
    <div role={error ? 'alert' : 'status'} style={{ ...muted, color: error ? 'var(--color-apex-red)' : 'var(--color-apex-text)', overflowWrap: 'anywhere', marginTop: 8 }}>
      {children}
    </div>
  );
}

function Choice({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" aria-pressed={on} onClick={onClick} style={on ? primary : button}>{children}</button>;
}

function Recording({ conversationId }: { conversationId: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const load = useMutation({
    mutationFn: () => api.salesOps.recordingBlob(`telnyx-ai:${conversationId}`),
    onSuccess: (blob) => setSrc(URL.createObjectURL(blob)),
  });
  useEffect(() => () => { if (src) URL.revokeObjectURL(src); }, [src]);
  // eslint-disable-next-line jsx-a11y/media-has-caption
  if (src) return <audio controls autoPlay src={src} style={{ width: '100%', maxWidth: 420, height: 36 }} />;
  return (
    <>
      <button type="button" style={button} disabled={load.isPending} onClick={() => load.mutate()}><Play size={13} /> {load.isPending ? 'Loading' : 'Listen'}</button>
      {load.isError && <Notice error>{errorText(load.error)}</Notice>}
    </>
  );
}

function CallEntry({ call, callerName, refresh }: { call: NewsroomCall; callerName: string; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const detail = useQuery({ queryKey: ['newsroom-call', call.id], queryFn: () => api.newsroom.calls.one(call.id), enabled: open && Boolean(call.hasTranscript) });
  const act = useMutation({ mutationFn: (action: 'hang-up' | 'do-not-call') => api.newsroom.calls.act(call.id, action), onSettled: refresh });
  const live = call.status === 'dialing' || call.status === 'talking';
  return (
    <div style={{ borderTop: '1px solid var(--color-apex-line)', padding: '10px 0' }}>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <button
          type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          style={{ background: 'none', border: 0, padding: 0, color: 'inherit', textAlign: 'left', cursor: 'pointer', minWidth: 0, flex: '1 1 200px' }}
        >
          <span style={{ display: 'block', fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' }}>{call.personName || call.phoneE164}</span>
          <span style={muted}>
            {callerName}, {when(call.dialedAt ?? call.createdAt)}
            {call.seconds ? `, ${length(call.seconds)}, about ${dollars(call.costCents)}` : ''}
          </span>
        </button>
        <span style={row}>
          {call.optedOut && <Tag value={['Do not call', 'var(--color-apex-red)']} />}
          <Tag value={STATUS[call.status] ?? STATUS.unknown} />
          {live && <button type="button" style={danger} disabled={act.isPending} onClick={() => act.mutate('hang-up')}><PhoneOff size={13} /> Hang up</button>}
        </span>
      </div>
      {call.note && <Notice>{call.note}</Notice>}
      {act.isError && <Notice error>{errorText(act.error)}</Notice>}
      {open && (
        <div style={{ marginTop: 10, display: 'grid', gap: 10, minWidth: 0 }}>
          {call.summary && <div style={{ fontSize: 13, lineHeight: 1.5, overflowWrap: 'anywhere' }}>{call.summary}</div>}
          {call.hasTranscript ? (
            <div style={{ display: 'grid', gap: 6, fontSize: 13, lineHeight: 1.5, maxHeight: 360, overflowY: 'auto' }}>
              {detail.isLoading && <span style={muted}>Loading transcript</span>}
              {detail.isError && <Notice error>{errorText(detail.error)}</Notice>}
              {detail.data?.call.transcript?.map((entry, index) => (
                <div key={index} style={{ overflowWrap: 'anywhere' }}>
                  <strong>{entry.who === 'caller' ? callerName : call.personName || 'They'}:</strong> {entry.text}
                </div>
              ))}
            </div>
          ) : <span style={muted}>No transcript {live ? 'yet' : 'for this call'}.</span>}
          <div style={row}>
            {call.conversationId && !live && <Recording conversationId={call.conversationId} />}
            {!call.optedOut && <button type="button" style={button} disabled={act.isPending} onClick={() => act.mutate('do-not-call')}>Never call them again</button>}
          </div>
        </div>
      )}
    </div>
  );
}

function CampaignEntry({ campaign, callerName, refresh }: { campaign: NewsroomCallCampaign; callerName: string; refresh: () => void }) {
  const [ask, setAsk] = useState<'second_confirm' | 'code' | null>(null);
  const [code, setCode] = useState('');
  const start = useMutation({
    mutationFn: (body: { step?: 1 | 2; code?: string }) => api.newsroom.calls.startCampaign(campaign.id, body),
    onSuccess: (result) => setAsk(result.needs === 'code' || result.needs === 'second_confirm' ? result.needs : null),
    onSettled: () => { setCode(''); refresh(); },
  });
  const end = useMutation({ mutationFn: (action: 'pause' | 'stop') => api.newsroom.calls.endCampaign(campaign.id, action), onSettled: () => { setAsk(null); refresh(); } });
  const waiting = campaign.counts.queued ?? 0;
  const total = Object.values(campaign.counts).reduce((sum, value) => sum + (value ?? 0), 0);
  const open = ['ready', 'running', 'paused'].includes(campaign.status);
  const busy = start.isPending || end.isPending;
  return (
    <div style={{ borderTop: '1px solid var(--color-apex-line)', padding: '12px 0' }}>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <div style={{ minWidth: 0, flex: '1 1 200px' }}>
          <div style={{ fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' }}>{campaign.name}</div>
          <div style={muted}>{callerName}, {total - waiting} of {total} done, {dollars(campaign.spentCents)} of {dollars(campaign.capCents)}</div>
        </div>
        <Tag value={CAMPAIGN_STATUS[campaign.status] ?? CAMPAIGN_STATUS.stopped} />
      </div>
      {campaign.statusNote && <Notice>{campaign.statusNote}</Notice>}
      {open && (
        <div style={{ ...row, marginTop: 10 }}>
          {ask === null && campaign.status === 'ready' && <button type="button" style={primary} disabled={busy} onClick={() => start.mutate({ step: 1 })}><Play size={13} /> Start calling</button>}
          {ask === null && campaign.status === 'paused' && <button type="button" style={primary} disabled={busy} onClick={() => start.mutate({})}><Play size={13} /> Go on</button>}
          {ask === 'second_confirm' && (
            <button type="button" style={primary} disabled={busy} onClick={() => start.mutate({ step: 2 })}>
              Yes, call {waiting} {waiting === 1 ? 'person' : 'people'}, up to {dollars(campaign.capCents)}
            </button>
          )}
          {ask === 'code' && (
            <form style={row} onSubmit={(event) => { event.preventDefault(); start.mutate({ code }); }}>
              <input
                aria-label="Four-digit send code" inputMode="numeric" autoComplete="off" type="password" maxLength={4} placeholder="Send code"
                value={code} onChange={(event) => setCode(event.target.value)} style={{ ...control, width: 120 }}
              />
              <button type="submit" style={primary} disabled={busy || !/^\d{4}$/.test(code)}>Start</button>
            </form>
          )}
          {campaign.status === 'running' && <button type="button" style={button} disabled={busy} onClick={() => end.mutate('pause')}><Pause size={13} /> Pause</button>}
          <button type="button" style={danger} disabled={busy} onClick={() => end.mutate('stop')}><Square size={13} /> Stop</button>
        </div>
      )}
      {ask === 'code' && <div style={{ ...muted, marginTop: 6 }}>Five or more people need your four-digit send code.</div>}
      {(start.isError || end.isError) && <Notice error>{errorText(start.error ?? end.error)}</Notice>}
    </div>
  );
}

function Setup({ data, refresh }: { data: NewsroomCallsOverview; refresh: () => void }) {
  const [numbers, setNumbers] = useState<Partial<Record<NewsroomCallerId, string>>>({});
  const [atOnce, setAtOnce] = useState(data.limits.atOnce);
  const [day, setDay] = useState(data.limits.dayCents / 100);
  const setup = useMutation({ mutationFn: (id: NewsroomCallerId) => api.newsroom.calls.setup(id, numbers[id] ?? data.callers.find((caller) => caller.id === id)?.fromNumber ?? ''), onSuccess: refresh });
  const limits = useMutation({ mutationFn: () => api.newsroom.calls.limits({ atOnce, dayCents: Math.round(day * 100) }), onSuccess: refresh });
  return (
    <div style={{ ...line, display: 'grid', gap: 14 }}>
      <div style={muted}>
        Setup makes a separate calling copy of each anchor on your Telnyx account. It dials nobody, and it leaves the anchors who answer your phone lines as they are.
      </div>
      {data.callers.map((caller) => (
        <div key={caller.id} style={{ display: 'grid', gap: 6, minWidth: 0 }}>
          <Label text={`${caller.name} calls from`}>
            <input style={control} type="tel" placeholder="One of your Telnyx numbers" value={numbers[caller.id] ?? caller.fromNumber ?? ''} onChange={(event) => setNumbers({ ...numbers, [caller.id]: event.target.value })} />
          </Label>
          <div><button type="button" style={button} disabled={setup.isPending} onClick={() => setup.mutate(caller.id)}>{caller.fromNumber ? `Update ${caller.name}` : `Set up ${caller.name}`}</button></div>
        </div>
      ))}
      {setup.isError && <Notice error>{errorText(setup.error)}</Notice>}
      {setup.isSuccess && <Notice>Set up. Nobody was called.</Notice>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10 }}>
        <Label text="Calls at once, 1 to 5"><input style={control} type="number" min={1} max={5} value={atOnce} onChange={(event) => setAtOnce(Number(event.target.value))} /></Label>
        <Label text="Most to spend in 24 hours, $"><input style={control} type="number" min={1} max={100} value={day} onChange={(event) => setDay(Number(event.target.value))} /></Label>
      </div>
      <div><button type="button" style={button} disabled={limits.isPending} onClick={() => limits.mutate()}>Save limits</button></div>
      {limits.isError && <Notice error>{errorText(limits.error)}</Notice>}
    </div>
  );
}

export function NewsroomCallsPanel() {
  const client = useQueryClient();
  const refresh = (): void => { void client.invalidateQueries({ queryKey: ['newsroom-calls'] }); };
  const overview = useQuery({
    queryKey: ['newsroom-calls'],
    queryFn: () => api.newsroom.calls.overview(),
    refetchInterval: (query) => {
      const seen = query.state.data;
      return seen?.campaigns?.some((campaign) => campaign.status === 'running') || seen?.calls?.some((call) => call.status === 'dialing' || call.status === 'talking') ? 4_000 : 30_000;
    },
  });
  const data = overview.data?.callers ? overview.data : null;

  const [caller, setCaller] = useState<NewsroomCallerId>('marcus');
  const [callType, setCallType] = useState<NewsroomCallTypeId>('news_alert');
  const [opening, setOpening] = useState<string | null>(null);
  const [brief, setBrief] = useState<string | null>(null);
  const [who, setWho] = useState<'one' | 'list'>('one');
  const [maxMinutes, setMaxMinutes] = useState(5);
  const [showSetup, setShowSetup] = useState(false);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [ok, setOk] = useState(false);

  const [listText, setListText] = useState('');
  const [people, setPeople] = useState<NewsroomListPerson[]>([]);
  const [campaignName, setCampaignName] = useState('');
  const [atOnce, setAtOnce] = useState(2);
  const [cap, setCap] = useState(10);
  const file = useRef<HTMLInputElement>(null);

  const type = data?.callTypes.find((entry) => entry.id === callType);
  const pitch: NewsroomCallPitch = { caller, callType, opening: opening ?? type?.opening ?? '', brief: brief ?? type?.brief ?? '', maxMinutes };
  const chosen = data?.callers.find((entry) => entry.id === caller);
  const callerName = (id: NewsroomCallerId): string => data?.callers.find((entry) => entry.id === id)?.name ?? id;

  const place = useMutation({
    mutationFn: () => api.newsroom.calls.place({ ...pitch, phone, name: name.trim() || undefined, ok }),
    onSuccess: () => { setPhone(''); setName(''); },
    // One tick is for one person: it never carries over to the next number.
    onSettled: () => { setOk(false); refresh(); },
  });
  const readList = useMutation({ mutationFn: (text: string) => api.newsroom.calls.readList(text), onSuccess: (result) => setPeople(result.people) });
  const create = useMutation({
    mutationFn: () => api.newsroom.calls.createCampaign({
      ...pitch, name: campaignName, atOnce, capCents: Math.round(cap * 100),
      people: people.filter((person) => !person.problem).map((person) => ({ phone: person.phone, name: person.name, ok: person.ok })),
    }),
    onSuccess: () => { setPeople([]); setListText(''); setCampaignName(''); refresh(); },
  });

  const pickType = (next: NewsroomCallTypeId): void => {
    setCallType(next);
    setOpening(null);
    setBrief(null);
    // The tick says something different for each kind of call.
    setOk(false);
    setPeople((current) => current.map((person) => ({ ...person, ok: false })));
  };

  const marked = people.filter((person) => person.ok && !person.problem).length;
  const most = (count: number): number => count * maxMinutes * (data?.limits.centsPerMinute ?? 7);

  return (
    <section className="glass-card" aria-labelledby="newsroom-calls-title" style={{ padding: '15px 16px', minWidth: 0 }}>
      <div style={{ ...row, justifyContent: 'space-between', marginBottom: 12 }}>
        <div style={{ minWidth: 0 }}>
          <h2 id="newsroom-calls-title" className="apex-display" style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>Calls from the newsroom</h2>
          {data && <div style={muted}>{dollars(data.limits.spentCents)} of {dollars(data.limits.dayCents)} used in the last 24 hours</div>}
        </div>
        <button type="button" style={button} aria-expanded={showSetup} onClick={() => setShowSetup(!showSetup)}><Settings size={13} /> Caller setup</button>
      </div>

      {overview.isError && <Notice error>{errorText(overview.error)}</Notice>}
      {!data && !overview.isError && <span style={muted}>Loading</span>}
      {data && type && chosen && (
        <>
          {showSetup && <Setup data={data} refresh={refresh} />}

          <div style={{ display: 'grid', gap: 14, ...(showSetup ? line : {}) }}>
            <div role="group" aria-label="Who calls" style={row}>
              {data.callers.map((entry) => <Choice key={entry.id} on={caller === entry.id} onClick={() => setCaller(entry.id)}>{entry.name}</Choice>)}
            </div>
            <div role="group" aria-label="What the call is for" style={row}>
              {data.callTypes.map((entry) => <Choice key={entry.id} on={callType === entry.id} onClick={() => pickType(entry.id)}>{entry.label}</Choice>)}
            </div>
            <Label text="Opening line">
              <input style={control} maxLength={400} value={pitch.opening} onChange={(event) => setOpening(event.target.value)} />
            </Label>
            <div style={{ ...muted, marginTop: -8 }}>Said first, every time: &ldquo;{chosen.greeting}&rdquo;</div>
            <Label text={`What ${chosen.name} should do on the call`}>
              <textarea style={{ ...control, minHeight: 130, resize: 'vertical', lineHeight: 1.5 }} maxLength={6000} value={pitch.brief} onChange={(event) => setBrief(event.target.value)} />
            </Label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 220px))', gap: 10 }}>
              <Label text="Longest call, minutes">
                <input style={control} type="number" min={1} max={15} value={maxMinutes} onChange={(event) => setMaxMinutes(Math.min(15, Math.max(1, Number(event.target.value) || 1)))} />
              </Label>
            </div>
            <div role="group" aria-label="How many people" style={row}>
              <Choice on={who === 'one'} onClick={() => setWho('one')}><Phone size={13} /> One person</Choice>
              <Choice on={who === 'list'} onClick={() => setWho('list')}><ListPlus size={13} /> A list</Choice>
            </div>

            {who === 'one' ? (
              <form style={{ display: 'grid', gap: 12 }} onSubmit={(event) => { event.preventDefault(); place.mutate(); }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
                  <Label text="Name"><input style={control} value={name} onChange={(event) => { setName(event.target.value); setOk(false); }} /></Label>
                  <Label text="Phone number"><input style={control} type="tel" value={phone} onChange={(event) => { setPhone(event.target.value); setOk(false); }} /></Label>
                </div>
                <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13.5, lineHeight: 1.5 }}>
                  <input type="checkbox" checked={ok} onChange={(event) => setOk(event.target.checked)} style={{ width: 20, height: 20, flex: 'none', marginTop: 1 }} />
                  <span>{type.okText}</span>
                </label>
                <div style={row}>
                  <button type="submit" style={primary} disabled={place.isPending || !ok || !phone.trim() || !chosen.fromNumber}>
                    <Phone size={13} /> {place.isPending ? 'Calling' : `Have ${chosen.name} call now`}
                  </button>
                  <span style={muted}>About {data.limits.centsPerMinute}¢ a minute, {dollars(most(1))} at most</span>
                </div>
                {!chosen.fromNumber && <Notice>{chosen.name} is not set up to call yet. Open Caller setup.</Notice>}
                {place.isError && <Notice error>{errorText(place.error)}</Notice>}
                {place.isSuccess && <Notice>The call is going out. It shows below.</Notice>}
              </form>
            ) : (
              <div style={{ display: 'grid', gap: 12 }}>
                <Label text="Names and numbers, one person a line">
                  <textarea
                    style={{ ...control, minHeight: 110, resize: 'vertical', fontFamily: 'var(--font-mono)', fontSize: 12.5 }}
                    placeholder={'name, phone, ok\nPat Example, 555-555-0142, yes'} value={listText} onChange={(event) => setListText(event.target.value)}
                  />
                </Label>
                <div style={muted}>Put &ldquo;yes&rdquo; in an ok column for each person this is true of, or tick them after: {type.okText}</div>
                <div style={row}>
                  <button type="button" style={button} disabled={!listText.trim() || readList.isPending} onClick={() => readList.mutate(listText)}>Read the list</button>
                  <button type="button" style={button} onClick={() => file.current?.click()}>Open a CSV file</button>
                  <input
                    ref={file} type="file" accept=".csv,.txt,text/csv,text/plain" hidden aria-label="List file"
                    onChange={(event) => {
                      const picked = event.target.files?.[0];
                      event.target.value = '';
                      if (picked) void picked.text().then((text) => { setListText(text); readList.mutate(text); });
                    }}
                  />
                </div>
                {readList.isError && <Notice error>{errorText(readList.error)}</Notice>}
                {people.length > 0 && (
                  <>
                    <div style={{ maxHeight: 300, overflowY: 'auto', border: '1px solid var(--color-apex-line)', borderRadius: 6 }}>
                      {people.map((person, index) => (
                        <label key={person.line} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '8px 10px', borderBottom: '1px solid var(--color-apex-line)', fontSize: 13, minWidth: 0 }}>
                          <input
                            type="checkbox" checked={person.ok && !person.problem} disabled={Boolean(person.problem)} style={{ width: 20, height: 20, flex: 'none' }}
                            aria-label={`${person.name ?? person.phone} is OK to call`}
                            onChange={(event) => setPeople(people.map((entry, at) => (at === index ? { ...entry, ok: event.target.checked } : entry)))}
                          />
                          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                            {person.name ?? 'No name'} <span style={muted}>{person.phone}</span>
                            {person.problem && <span style={{ ...muted, color: 'var(--color-apex-red)' }}> {person.problem}</span>}
                          </span>
                        </label>
                      ))}
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
                      <Label text="Campaign name"><input style={control} value={campaignName} onChange={(event) => setCampaignName(event.target.value)} /></Label>
                      <Label text="Calls at once"><input style={control} type="number" min={1} max={5} value={atOnce} onChange={(event) => setAtOnce(Number(event.target.value))} /></Label>
                      <Label text="Most to spend, $"><input style={control} type="number" min={1} max={200} value={cap} onChange={(event) => setCap(Number(event.target.value))} /></Label>
                    </div>
                    <div style={row}>
                      <button type="button" style={primary} disabled={create.isPending || marked === 0 || campaignName.trim().length < 2 || !chosen.fromNumber} onClick={() => create.mutate()}>
                        Save campaign for {marked} {marked === 1 ? 'person' : 'people'}
                      </button>
                      <span style={muted}>Saving calls nobody. {dollars(most(marked))} if every call runs its longest.</span>
                    </div>
                  </>
                )}
                {!chosen.fromNumber && <Notice>{chosen.name} is not set up to call yet. Open Caller setup.</Notice>}
                {create.isError && <Notice error>{errorText(create.error)}</Notice>}
                {create.data && (
                  <Notice>
                    Saved with {create.data.people} {create.data.people === 1 ? 'person' : 'people'}. Press Start calling below when you are ready.
                    {create.data.skipped.map((entry) => <span key={entry.phone} style={{ display: 'block' }}>Left out {entry.name ?? entry.phone}: {entry.why}</span>)}
                  </Notice>
                )}
              </div>
            )}
          </div>

          {data.campaigns.length > 0 && (
            <div style={line}>
              <h3 style={{ fontSize: 14, margin: '0 0 8px' }}>Campaigns</h3>
              {data.campaigns.map((campaign) => <CampaignEntry key={campaign.id} campaign={campaign} callerName={callerName(campaign.caller)} refresh={refresh} />)}
            </div>
          )}

          <div style={line}>
            <h3 style={{ fontSize: 14, margin: '0 0 8px' }}>Call log</h3>
            {data.calls.length === 0
              ? <span style={muted}>No newsroom calls yet.</span>
              : data.calls.map((call) => <CallEntry key={call.id} call={call} callerName={callerName(call.caller)} refresh={refresh} />)}
          </div>
        </>
      )}
    </section>
  );
}
