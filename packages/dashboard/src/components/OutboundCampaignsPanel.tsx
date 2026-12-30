import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Headphones, Phone, PhoneOff, Play, Pause, ShieldAlert, Volume2 } from 'lucide-react';
import { api } from '../lib/api.js';
import { useIsMobile } from '../hooks/useIsMobile.js';

type Tab = 'live' | 'leads' | 'import' | 'agent' | 'cadence' | 'timeline';

const field: React.CSSProperties = {
  width: '100%',
  minWidth: 0,
  boxSizing: 'border-box',
  padding: '10px 12px',
  borderRadius: 8,
  border: '1px solid var(--color-apex-line)',
  background: 'var(--color-apex-card)',
  color: 'var(--color-apex-text)',
  fontSize: 14,
};

function decodeMulaw(payload: string): Float32Array<ArrayBuffer> {
  const binary = atob(payload);
  const out = new Float32Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    const mu = ~binary.charCodeAt(i) & 0xff;
    const sign = mu & 0x80;
    const exponent = (mu >> 4) & 0x07;
    const mantissa = mu & 0x0f;
    let sample = ((mantissa << 3) + 0x84) << exponent;
    sample -= 0x84;
    out[i] = (sign ? -sample : sample) / 32768;
  }
  return out;
}

export function OutboundCampaignsPanel() {
  const mobile = useIsMobile();
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('live');
  const list = useQuery({ queryKey: ['outbound-campaigns'], queryFn: () => api.outboundCampaigns.list() });
  const campaignId = selectedId ?? list.data?.campaigns[0]?.id ?? null;
  const detail = useQuery({
    queryKey: ['outbound-campaign', campaignId],
    queryFn: () => api.outboundCampaigns.get(campaignId!),
    enabled: Boolean(campaignId),
    refetchInterval: 2000,
  });

  const create = useMutation({
    mutationFn: () => api.outboundCampaigns.create('Web design outreach'),
    onSuccess: (result) => {
      setSelectedId(result.campaign.id);
      queryClient.invalidateQueries({ queryKey: ['outbound-campaigns'] });
    },
  });

  if (list.isLoading) return <div className="glass-card" style={{ padding: 20 }}>Loading campaigns…</div>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
      <div className="glass-card" style={{ padding: 16, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <div style={{ flex: 1, minWidth: 180 }}>
          <div className="apex-display" style={{ fontSize: 18 }}>Call campaigns</div>
          <div style={{ fontSize: 12, color: 'var(--color-apex-muted)', marginTop: 4 }}>
            Separate from CRM contacts. Draft until you press Start. Test calls use the live script and show on this monitor.
          </div>
        </div>
        <select style={{ ...field, width: mobile ? '100%' : 240 }} value={campaignId ?? ''} onChange={(e) => setSelectedId(e.target.value || null)}>
          {(list.data?.campaigns ?? []).map((campaign) => (
            <option key={campaign.id} value={campaign.id}>{campaign.name} · {campaign.status}</option>
          ))}
        </select>
        <button className="btn-secondary" onClick={() => create.mutate()} disabled={create.isPending}>New campaign</button>
      </div>

      {!campaignId && <div className="glass-card" style={{ padding: 20 }}>Create a campaign, import the CSV, place a test call, then press Start.</div>}
      {campaignId && detail.data && (
        <>
          <CampaignControls campaignId={campaignId} detail={detail.data} />
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {(['live', 'leads', 'import', 'agent', 'cadence', 'timeline'] as Tab[]).map((id) => (
              <button key={id} className={tab === id ? 'btn-primary' : 'btn-secondary'} onClick={() => setTab(id)} style={{ textTransform: 'capitalize' }}>{id}</button>
            ))}
          </div>
          {tab === 'live' && <LiveMonitor campaignId={campaignId} detail={detail.data} />}
          {tab === 'leads' && <LeadList leads={detail.data.leads} />}
          {tab === 'import' && <ImportPanel campaignId={campaignId} />}
          {tab === 'agent' && <AgentSettings campaignId={campaignId} config={detail.data.campaign.config} />}
          {tab === 'cadence' && <CadenceSettings campaignId={campaignId} config={detail.data.campaign.config} />}
          {tab === 'timeline' && <Timeline events={detail.data.events} />}
        </>
      )}
    </div>
  );
}

function CampaignControls({ campaignId, detail }: { campaignId: string; detail: Awaited<ReturnType<typeof api.outboundCampaigns.get>> }) {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['outbound-campaign', campaignId] });
  const start = useMutation({ mutationFn: () => api.outboundCampaigns.start(campaignId), onSuccess: refresh });
  const pause = useMutation({ mutationFn: () => api.outboundCampaigns.pause(campaignId), onSuccess: refresh });
  const resume = useMutation({ mutationFn: () => api.outboundCampaigns.resume(campaignId), onSuccess: refresh });
  const kill = useMutation({ mutationFn: (on: boolean) => api.outboundCampaigns.kill(campaignId, on), onSuccess: refresh });
  const [phone, setPhone] = useState('');
  const [leadId, setLeadId] = useState(detail.leads[0]?.id ?? '');
  const test = useMutation({ mutationFn: () => api.outboundCampaigns.testCall(campaignId, phone, leadId), onSuccess: refresh });
  const status = detail.campaign.status;
  const funnel = detail.funnel;

  return (
    <div className="glass-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {status === 'draft' || status === 'paused' ? (
          <button className="btn-primary" onClick={() => (status === 'paused' ? resume.mutate() : start.mutate())}><Play size={14} /> {status === 'paused' ? 'Resume' : 'Start'}</button>
        ) : (
          <button className="btn-secondary" onClick={() => pause.mutate()}><Pause size={14} /> Pause</button>
        )}
        <button className="btn-danger" onClick={() => kill.mutate(!detail.campaign.killSwitch)}>
          <ShieldAlert size={14} /> {detail.campaign.killSwitch ? 'Clear kill switch' : 'Kill switch'}
        </button>
        <div style={{ fontSize: 13, color: 'var(--color-apex-muted)', alignSelf: 'center' }}>
          Status: {status}{detail.campaign.killSwitch ? ' · kill switch on' : ''} · never auto-starts
          {' · '}{detail.campaign.config.agent.agentId} speaks as {detail.campaign.config.agent.spokenName}
        </div>
      </div>
      {(detail.agents ?? []).length > 0 && (
        <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>
          {(detail.agents ?? []).map((agent) => `${agent.agentId} as ${agent.spokenName}: ${agent.dialed} dialed, ${agent.answered} answered, ${agent.testCalls} test`).join(' · ')}
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8 }}>
        {[
          { label: 'Dialed', value: funnel.dialed, sub: funnel.rates.closeRate == null ? '—' : `${funnel.rates.closeRate}%` },
          { label: 'Answered', value: funnel.answered, sub: funnel.rates.answerRate == null ? 'human only' : `${funnel.rates.answerRate}% human` },
          { label: 'Voicemail', value: funnel.voicemail ?? 0, sub: `${funnel.voicemailLeft ?? 0} left · ${funnel.voicemailNoMessage ?? 0} no msg` },
          { label: 'Minutes today', value: (funnel.minutesToday ?? 0).toFixed(1), sub: 'since midnight CT' },
          { label: 'Decision maker', value: funnel.reachedDecisionMaker, sub: funnel.rates.decisionMakerRate == null ? '—' : `${funnel.rates.decisionMakerRate}%` },
          { label: 'Interested', value: funnel.interested, sub: funnel.rates.interestedRate == null ? '—' : `${funnel.rates.interestedRate}%` },
          { label: 'Quote sent', value: funnel.quoteSent, sub: funnel.rates.quoteRate == null ? '—' : `${funnel.rates.quoteRate}%` },
          { label: 'Closed', value: funnel.closed, sub: funnel.rates.closeRate == null ? '—' : `${funnel.rates.closeRate}%` },
        ].map(({ label, value, sub }) => (
          <div key={label} style={{ border: '1px solid var(--color-apex-line)', borderRadius: 8, padding: 10 }}>
            <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>{label}</div>
            <div style={{ fontSize: 20 }}>{value}</div>
            <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>{sub}</div>
          </div>
        ))}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 8 }}>
        <div style={{ fontSize: 13 }}>Test call — rings your phone with the live script, voice, and pickup timing.</div>
        <input style={field} placeholder="Your number" value={phone} onChange={(e) => setPhone(e.target.value)} />
        <select style={field} value={leadId} onChange={(e) => setLeadId(e.target.value)}>
          {detail.leads.map((lead) => <option key={lead.id} value={lead.id}>{lead.businessName}</option>)}
        </select>
        <button className="btn-secondary" onClick={() => test.mutate()} disabled={!phone || !leadId || test.isPending}>
          <Phone size={14} /> Place test call
        </button>
        {test.isError && <div style={{ color: 'var(--color-apex-red)', fontSize: 12 }}>{test.error instanceof Error ? test.error.message : 'Test call failed'}</div>}
      </div>
    </div>
  );
}

function LiveMonitor({ campaignId, detail }: { campaignId: string; detail: Awaited<ReturnType<typeof api.outboundCampaigns.get>> }) {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['outbound-campaign', campaignId] });
  const join = useMutation({ mutationFn: (input: { id: string; role: 'monitor' | 'whisper' | 'barge' }) => api.outboundCampaigns.join(campaignId, input.id, input.role), onSuccess: refresh });
  const takeover = useMutation({ mutationFn: (id: string) => api.outboundCampaigns.takeover(campaignId, id), onSuccess: refresh });
  const live = detail.live;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {live.length === 0 && <div className="glass-card" style={{ padding: 16, color: 'var(--color-apex-muted)' }}>No live calls. Place a test call or press Start.</div>}
      {live.map((call) => (
        <div key={call.id} className="glass-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <strong>{call.testCall ? 'TEST · ' : ''}{call.agentId || 'RT01'} · {call.toNumber}</strong>
            <span>{call.status} · {call.stage} · {call.sentiment}</span>
          </div>
          {call.helloToFirstWordMs != null && <div style={{ fontSize: 12 }}>Hello → first word: {call.helloToFirstWordMs} ms</div>}
          {call.websiteContactName && <div style={{ fontSize: 12 }}>Website contact: {call.websiteContactName}{call.websiteContactRole ? ` (${call.websiteContactRole})` : ''}</div>}
          <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, margin: 0, maxHeight: 180, overflow: 'auto' }}>{call.transcript || 'Waiting for transcript…'}</pre>
          <ListenButton callId={call.id} />
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn-secondary" onClick={() => join.mutate({ id: call.id, role: 'monitor' })}><Headphones size={14} /> Listen on phone</button>
            <button className="btn-secondary" onClick={() => join.mutate({ id: call.id, role: 'whisper' })}>Whisper</button>
            <button className="btn-secondary" onClick={() => takeover.mutate(call.id)}><Phone size={14} /> Join / Take over</button>
          </div>
          {call.summary && <div style={{ fontSize: 12 }}>{call.summary}</div>}
          {call.recordingUrl && <audio controls src={call.recordingUrl} style={{ width: '100%' }} />}
        </div>
      ))}
      {detail.recent.filter((call) => call.status === 'ended').slice(0, 8).map((call) => (
        <div key={call.id} className="glass-card" style={{ padding: 12 }}>
          <div style={{ fontSize: 13 }}>{call.testCall ? 'TEST · ' : ''}{call.toNumber} · ended · {call.outcome || call.stage}</div>
          {call.helloToFirstWordMs != null && <div style={{ fontSize: 12 }}>Latency {call.helloToFirstWordMs} ms</div>}
          {call.summary && <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>{call.summary}</div>}
          {call.recordingUrl && <audio controls src={call.recordingUrl} style={{ width: '100%', marginTop: 8 }} />}
        </div>
      ))}
    </div>
  );
}

function ListenButton({ callId }: { callId: string }) {
  const ctx = useRef<AudioContext | null>(null);
  const [on, setOn] = useState(false);
  const start = async () => {
    const { ticket } = await api.auth.websocketTicket();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/outbound-campaigns/listen?callId=${encodeURIComponent(callId)}&ticket=${encodeURIComponent(ticket)}`);
    const audio = new AudioContext({ sampleRate: 8000 });
    ctx.current = audio;
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as { event?: string; media?: { payload?: string } };
        if (msg.event !== 'media' || !msg.media?.payload) return;
        const samples = decodeMulaw(msg.media.payload);
        const buffer = audio.createBuffer(1, samples.length, 8000);
        buffer.copyToChannel(samples, 0);
        const src = audio.createBufferSource();
        src.buffer = buffer;
        src.connect(audio.destination);
        src.start();
      } catch {
        // Ignore malformed frames.
      }
    };
    setOn(true);
  };
  return (
    <button className="btn-secondary" onClick={() => void start()} disabled={on}>
      <Volume2 size={14} /> {on ? 'Listening in browser' : 'Listen in browser'}
    </button>
  );
}

function LeadList({ leads }: { leads: Array<Record<string, unknown>> }) {
  return (
    <div className="glass-card" style={{ padding: 12, overflowX: 'auto' }}>
      {leads.map((lead) => (
        <div key={String(lead.id)} style={{ borderTop: '1px solid var(--color-apex-line)', padding: '10px 0' }}>
          <div style={{ fontSize: 14 }}>{String(lead.businessName)} · {String(lead.city || '')} {String(lead.state || '')}</div>
          <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>
            {String(lead.decisionMakerName || 'No decision maker')} · {String(lead.phoneE164 || lead.mainPhone || '')} · {String(lead.callStatus)} · attempts {String(lead.attempts)}
            {lead.skipReason ? ` · ${String(lead.skipReason)}` : ''}
          </div>
          <div style={{ fontSize: 12 }}>{String(lead.websiteProblem || '')}</div>
          {lead.websiteContactName ? <div style={{ fontSize: 12 }}>Website contact: {String(lead.websiteContactName)}{lead.websiteContactRole ? ` (${String(lead.websiteContactRole)})` : ''}</div> : null}
        </div>
      ))}
    </div>
  );
}

function ImportPanel({ campaignId }: { campaignId: string }) {
  const queryClient = useQueryClient();
  const [csv, setCsv] = useState('');
  const [mapping, setMapping] = useState<Record<string, string | null>>({});
  const preview = useMutation({
    mutationFn: () => api.outboundCampaigns.previewImport(campaignId, csv, mapping),
    onSuccess: (result) => setMapping(result.mapping),
  });
  const run = useMutation({
    mutationFn: () => api.outboundCampaigns.importCsv(campaignId, csv, mapping),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['outbound-campaign', campaignId] }),
  });
  return (
    <div className="glass-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div>Paste the CSV or load the sample header file from the repo: <code>data/web-design-campaign-sample.csv</code></div>
      <textarea style={{ ...field, minHeight: 160 }} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder="business_name,industry,..." />
      <button className="btn-secondary" onClick={() => preview.mutate()}>Preview mapping</button>
      {preview.data && (
        <div style={{ display: 'grid', gap: 6 }}>
          {Object.entries(preview.data.mapping).map(([fieldName, header]) => (
            <label key={fieldName} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, fontSize: 12 }}>
              <span>{fieldName}</span>
              <select style={field} value={header ?? ''} onChange={(e) => setMapping({ ...mapping, [fieldName]: e.target.value || null })}>
                <option value="">—</option>
                {preview.data.headers.map((h) => <option key={h} value={h}>{h}</option>)}
              </select>
            </label>
          ))}
        </div>
      )}
      <button className="btn-primary" onClick={() => run.mutate()} disabled={!csv || run.isPending}>Import and dedupe by phone</button>
      {run.data && <div style={{ fontSize: 12 }}>Imported {run.data.imported}, duplicates {run.data.duplicates}, invalid {run.data.invalid}, flagged {run.data.flagged}</div>}
    </div>
  );
}

function AgentSettings({ campaignId, config }: { campaignId: string; config: any }) {
  const queryClient = useQueryClient();
  const voices = useQuery({ queryKey: ['outbound-voices'], queryFn: () => api.outboundCampaigns.voices() });
  const [draft, setDraft] = useState(config.agent);
  useEffect(() => setDraft(config.agent), [config.agent]);
  const save = useMutation({
    mutationFn: () => api.outboundCampaigns.patch(campaignId, { config: { agent: draft } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['outbound-campaign', campaignId] }),
  });
  const preview = async () => {
    const blob = await api.outboundCampaigns.previewVoice({
      voiceId: draft.voiceId,
      text: `Hey, this is ${draft.callerName} with ${draft.sellerName}.`,
      speed: draft.speakingRate,
      emotion: draft.emotion,
      volume: draft.volume,
    });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    await audio.play();
  };
  return (
    <div className="glass-card" style={{ padding: 16, display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {[
          ['Daniel', '47c38ca4-5f35-497b-b1a3-415245fb35e1'],
          ['Archie', 'ef191366-f52f-447a-a398-ed8c0f2943a1'],
          ['Parker', '30894953-bcce-41fe-892c-15ce19c843ff'],
          ['Jameson', 'a5136bf9-224c-4d76-b823-52bd5efcffcc'],
          ['Corey', '630ed21c-2c5c-41cf-9d82-10a7fd668370'],
        ].map(([name, id]) => (
          <button key={id} className={draft.voiceId === id ? 'btn-primary' : 'btn-secondary'} onClick={() => setDraft({ ...draft, voiceId: id, voiceName: name, voiceProvider: 'cartesia' })}>{name}</button>
        ))}
      </div>
      <label>Voice
        <select style={field} value={draft.voiceId} onChange={(e) => {
          const voice = voices.data?.voices.find((row) => row.id === e.target.value);
          setDraft({ ...draft, voiceId: e.target.value, voiceName: voice?.name ?? draft.voiceName, voiceProvider: voice?.provider ?? 'cartesia' });
        }}>
          {(voices.data?.voices ?? []).map((voice) => <option key={voice.id} value={voice.id}>{voice.name}</option>)}
        </select>
      </label>
      <button className="btn-secondary" onClick={() => void preview()}>Preview voice</button>
      <label>Internal agent ID<input style={field} value={draft.agentId ?? 'RT01'} onChange={(e) => setDraft({ ...draft, agentId: e.target.value.toUpperCase() })} /></label>
      <label>Spoken name on the call<input style={field} value={draft.spokenName ?? draft.callerName} onChange={(e) => setDraft({ ...draft, spokenName: e.target.value, callerName: e.target.value })} /></label>
      <button className="btn-secondary" onClick={() => {
        const nextId = `RT${String((draft.reps?.length ?? 1) + 1).padStart(2, '0')}`;
        const reps = [...(draft.reps ?? []), { id: nextId, spokenName: 'Daniel', voiceProvider: 'cartesia', voiceId: draft.voiceId, voiceName: draft.voiceName }];
        setDraft({ ...draft, reps });
      }}>Add another rep</button>
      {(draft.reps ?? []).map((rep: { id: string; spokenName: string; voiceName: string; voiceId: string; voiceProvider: string }) => (
        <button key={rep.id} className={draft.agentId === rep.id ? 'btn-primary' : 'btn-secondary'} onClick={() => setDraft({ ...draft, agentId: rep.id, spokenName: rep.spokenName, callerName: rep.spokenName, voiceId: rep.voiceId, voiceName: rep.voiceName, voiceProvider: rep.voiceProvider })}>
          {rep.id} · {rep.spokenName} · {rep.voiceName}
        </button>
      ))}
      <label>Business name<input style={field} value={draft.sellerName} onChange={(e) => setDraft({ ...draft, sellerName: e.target.value })} /></label>
      <label>Caller ID (from-number)<input style={field} value={draft.fromNumber ?? '+18323071234'} onChange={(e) => setDraft({ ...draft, fromNumber: e.target.value })} /></label>
      <label>Callback number<input style={field} value={draft.callbackNumber ?? '(832) 307-1234'} onChange={(e) => setDraft({ ...draft, callbackNumber: e.target.value })} /></label>
      <label>Voicemail<textarea style={{ ...field, minHeight: 90 }} value={draft.voicemailTemplate ?? ''} onChange={(e) => setDraft({ ...draft, voicemailTemplate: e.target.value })} /></label>
      <label>Speed {draft.speakingRate}<input type="range" min={0.6} max={1.5} step={0.05} value={draft.speakingRate} onChange={(e) => setDraft({ ...draft, speakingRate: Number(e.target.value) })} /></label>
      <label>Emotion
        <select style={field} value={draft.emotion} onChange={(e) => setDraft({ ...draft, emotion: e.target.value })}>
          {['neutral', 'calm', 'content', 'happy', 'confident', 'curious', 'sympathetic', 'grateful'].map((emotion) => <option key={emotion}>{emotion}</option>)}
        </select>
      </label>
      <label>Pause after hello (ms)<input style={field} type="number" value={draft.pauseMs} onChange={(e) => setDraft({ ...draft, pauseMs: Number(e.target.value) })} /></label>
      <label>Hello timeout (ms)<input style={field} type="number" value={draft.helloTimeoutMs} onChange={(e) => setDraft({ ...draft, helloTimeoutMs: Number(e.target.value) })} /></label>
      <label>Silence endpointing (ms)<input style={field} type="number" value={draft.silenceEndpointMs} onChange={(e) => setDraft({ ...draft, silenceEndpointMs: Number(e.target.value) })} /></label>
      <label>Barge-in sensitivity<input style={field} type="number" min={0.1} max={1} step={0.1} value={draft.bargeInSensitivity} onChange={(e) => setDraft({ ...draft, bargeInSensitivity: Number(e.target.value) })} /></label>
      <label style={{ display: 'flex', gap: 8 }}><input type="checkbox" checked={draft.waitForHello} onChange={(e) => setDraft({ ...draft, waitForHello: e.target.checked })} /> Wait for them to say hello first</label>
      <label style={{ display: 'flex', gap: 8 }}><input type="checkbox" checked={draft.interruptionHandling === 'barge_in'} onChange={(e) => setDraft({ ...draft, interruptionHandling: e.target.checked ? 'barge_in' : 'wait' })} /> Stop talking immediately when interrupted</label>
      <label>Script<textarea style={{ ...field, minHeight: 120 }} value={draft.scriptTemplate} onChange={(e) => setDraft({ ...draft, scriptTemplate: e.target.value })} /></label>
      <OfferSettings campaignId={campaignId} offer={config.offer} />
      <FollowUpSettings campaignId={campaignId} followUp={config.followUp} lead={null} />
      <button className="btn-primary" onClick={() => save.mutate()}>Save agent settings</button>
    </div>
  );
}

function FollowUpSettings({ campaignId, followUp }: { campaignId: string; followUp: any; lead: null }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(followUp ?? { enabled: true, postalAddress: '', signaturePhone: '(832) 307-1234' });
  useEffect(() => setDraft(followUp ?? { enabled: true, postalAddress: '', signaturePhone: '(832) 307-1234' }), [followUp]);
  const save = useMutation({
    mutationFn: () => api.outboundCampaigns.patch(campaignId, { config: { followUp: draft } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['outbound-campaign', campaignId] }),
  });
  const preview = [
    'Hey Maria,',
    '',
    'Thanks for taking a minute to talk with me today. Like I mentioned, when someone pulls up acme.test right now 404 homepage, so folks searching for you are hitting a dead end.',
    '',
    "That's an easy fix for us. Here's some of our work so you can see what I mean: https://donmatthews.live",
    '',
    'If you want to get it handled, just reply here.',
    '',
    'Thanks,',
    'Daniel',
    draft.signaturePhone ? draft.signaturePhone : '',
    draft.postalAddress ? draft.postalAddress : '',
    '',
    "If you'd rather not hear from me again, just reply and let me know.",
  ].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n');
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <label style={{ display: 'flex', gap: 8 }}><input type="checkbox" checked={draft.enabled !== false} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} /> Send follow-up email</label>
      <label>Follow-up postal address<input style={field} value={draft.postalAddress ?? ''} onChange={(e) => setDraft({ ...draft, postalAddress: e.target.value })} placeholder="Leave empty to omit the address line" /></label>
      <label>Follow-up signature phone<input style={field} value={draft.signaturePhone ?? ''} onChange={(e) => setDraft({ ...draft, signaturePhone: e.target.value })} placeholder="(832) 307-1234" /></label>
      <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>From Daniel &lt;daniel@donmatthews.live&gt;. Plain text. Subject: Following up on our call.</div>
      <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, margin: 0 }}>{preview}</pre>
      <button className="btn-secondary" onClick={() => save.mutate()}>Save follow-up email</button>
    </div>
  );
}

function OfferSettings({ campaignId, offer }: { campaignId: string; offer: any }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(offer ?? { text: '', expiresAt: '', depositUsd: 250, callbackWith: 'Don' });
  useEffect(() => setDraft(offer ?? draft), [offer]);
  const save = useMutation({
    mutationFn: () => api.outboundCampaigns.patch(campaignId, { config: { offer: draft } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['outbound-campaign', campaignId] }),
  });
  const expired = draft.expiresAt ? Date.parse(draft.expiresAt) < Date.now() : false;
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <label>Offer<textarea style={{ ...field, minHeight: 90 }} value={draft.text ?? ''} onChange={(e) => setDraft({ ...draft, text: e.target.value })} /></label>
      <label>Offer expires<input style={field} value={draft.expiresAt ?? ''} onChange={(e) => setDraft({ ...draft, expiresAt: e.target.value })} /></label>
      <label>Voicemail callback number<input style={field} value={draft.voicemailCallbackNumber ?? '(832) 307-1234'} onChange={(e) => setDraft({ ...draft, voicemailCallbackNumber: e.target.value })} /></label>
      <label>Voicemail email<input style={field} value={draft.voicemailEmail ?? 'daniel@donmatthews.live'} onChange={(e) => setDraft({ ...draft, voicemailEmail: e.target.value })} /></label>
      <div style={{ fontSize: 12, color: 'var(--color-apex-muted)' }}>{expired ? 'This offer has expired and will not be mentioned on calls.' : 'The agent mentions this offer only until the expiry time.'}</div>
      <button className="btn-secondary" onClick={() => save.mutate()}>Save offer</button>
    </div>
  );
}

function CadenceSettings({ campaignId, config }: { campaignId: string; config: any }) {
  const queryClient = useQueryClient();
  const meta = useQuery({ queryKey: ['outbound-meta'], queryFn: () => api.outboundCampaigns.meta() });
  const [cadence, setCadence] = useState(config.cadence);
  const [compliance, setCompliance] = useState(config.compliance);
  useEffect(() => { setCadence(config.cadence); setCompliance(config.compliance); }, [config]);
  const save = useMutation({
    mutationFn: () => api.outboundCampaigns.patch(campaignId, { config: { cadence, compliance } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['outbound-campaign', campaignId] }),
  });
  const allowed = useMemo(() => new Set(compliance.allowedStates as string[]), [compliance.allowedStates]);
  return (
    <div className="glass-card" style={{ padding: 16, display: 'grid', gap: 10 }}>
      <label>Concurrency<input style={field} type="number" value={cadence.concurrency} onChange={(e) => setCadence({ ...cadence, concurrency: Number(e.target.value) })} /></label>
      <label>Calls per hour<input style={field} type="number" value={cadence.callsPerHour} onChange={(e) => setCadence({ ...cadence, callsPerHour: Number(e.target.value) })} /></label>
      <label>Max attempts<input style={field} type="number" value={cadence.maxAttempts} onChange={(e) => setCadence({ ...cadence, maxAttempts: Number(e.target.value) })} /></label>
      <label>Window start hour<input style={field} type="number" value={cadence.windowStartHour} onChange={(e) => setCadence({ ...cadence, windowStartHour: Number(e.target.value) })} /></label>
      <label>Window end hour<input style={field} type="number" value={cadence.windowEndHour} onChange={(e) => setCadence({ ...cadence, windowEndHour: Number(e.target.value) })} /></label>
      <label>Ring timeout (seconds)<input style={field} type="number" value={cadence.ringTimeoutSecs ?? 40} onChange={(e) => setCadence({ ...cadence, ringTimeoutSecs: Number(e.target.value) })} /></label>
      <label>Max call length (seconds)<input style={field} type="number" value={cadence.maxCallSeconds ?? 240} onChange={(e) => setCadence({ ...cadence, maxCallSeconds: Number(e.target.value) })} /></label>
      <label>End-of-speech wait (ms)<input style={field} type="number" value={cadence.endpointSilenceMs ?? 800} onChange={(e) => setCadence({ ...cadence, endpointSilenceMs: Number(e.target.value) })} /></label>
      <label>Reply delay (ms)<input style={field} type="number" value={cadence.replyDelayMs ?? 400} onChange={(e) => setCadence({ ...cadence, replyDelayMs: Number(e.target.value) })} /></label>
      <label>Minimum silence (ms)<input style={field} type="number" value={cadence.minSilenceMs ?? 2000} onChange={(e) => setCadence({ ...cadence, minSilenceMs: Number(e.target.value) })} /></label>
      <label>Speaking rate<input style={field} type="number" step="0.1" value={cadence.speakingRate ?? 0.9} onChange={(e) => setCadence({ ...cadence, speakingRate: Number(e.target.value) })} /></label>
      <label style={{ display: 'flex', gap: 8 }}><input type="checkbox" checked={compliance.recordingDisclosure} onChange={(e) => setCompliance({ ...compliance, recordingDisclosure: e.target.checked })} /> Recording announcement (off by default)</label>
      <label style={{ display: 'flex', gap: 8 }}><input type="checkbox" checked={compliance.landlineOnlyUnlessConsent} onChange={(e) => setCompliance({ ...compliance, landlineOnlyUnlessConsent: e.target.checked })} /> Landline only unless consent recorded</label>
      <div style={{ fontSize: 13 }}>Allowed states (all-party consent states, Maine, and Colorado start unchecked)</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {(meta.data?.states ?? []).map((state) => (
          <label key={state} style={{ fontSize: 12, border: '1px solid var(--color-apex-line)', borderRadius: 6, padding: '4px 6px' }}>
            <input
              type="checkbox"
              checked={allowed.has(state)}
              onChange={(e) => {
                const next = new Set(allowed);
                if (e.target.checked) next.add(state); else next.delete(state);
                setCompliance({ ...compliance, allowedStates: [...next] });
              }}
            /> {state}
          </label>
        ))}
      </div>
      <div style={{ fontSize: 13 }}>Daniel does not volunteer that he is an AI. Maine and Colorado are skipped by default. If someone asks, he answers truthfully and keeps going.</div>
      <button className="btn-primary" onClick={() => save.mutate()}>Save cadence and compliance</button>
    </div>
  );
}

function Timeline({ events }: { events: Array<{ id: string; kind: string; message: string; createdAt: string }> }) {
  return (
    <div className="glass-card" style={{ padding: 12 }}>
      {events.map((event) => (
        <div key={event.id} style={{ borderTop: '1px solid var(--color-apex-line)', padding: '8px 0', fontSize: 13 }}>
          <div>{event.message}</div>
          <div style={{ fontSize: 11, color: 'var(--color-apex-muted)' }}>{event.kind} · {new Date(event.createdAt).toLocaleString()}</div>
        </div>
      ))}
    </div>
  );
}
