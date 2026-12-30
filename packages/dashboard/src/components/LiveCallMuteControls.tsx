import { useEffect, useRef, useState } from 'react';
import { MicOff, Volume2, VolumeX } from 'lucide-react';
import { api } from '../lib/api.js';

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

function buttonStyle(active: boolean): React.CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    minHeight: 48,
    padding: '10px 18px',
    borderRadius: 8,
    border: active ? '2px solid #fecaca' : '2px solid #fbbf24',
    background: active ? '#b91c1c' : '#fbbf24',
    color: active ? '#ffffff' : '#111827',
    fontSize: 16,
    fontWeight: 700,
    cursor: 'pointer',
  };
}

export function LiveCallMuteControls({
  campaignId,
  callId,
  initialAgentMuted,
  onChanged,
}: {
  campaignId: string;
  callId: string;
  initialAgentMuted: boolean;
  onChanged: () => void;
}) {
  const ctx = useRef<AudioContext | null>(null);
  const gain = useRef<GainNode | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const sources = useRef(new Set<AudioBufferSourceNode>());
  const localMutedRef = useRef(false);
  const startingRef = useRef(false);
  const mounted = useRef(true);
  const pendingRef = useRef(false);
  const [focused, setFocused] = useState<string | null>(null);
  const [on, setOn] = useState(false);
  const [localMuted, setLocalMuted] = useState(false);
  const [agentMuted, setAgentMuted] = useState(initialAgentMuted);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setAgentMuted(initialAgentMuted);
  }, [initialAgentMuted]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (socket.current) {
        socket.current.onmessage = null;
        socket.current.close();
        socket.current = null;
      }
      for (const src of sources.current) {
        try {
          src.stop();
        } catch {
          /* already stopped */
        }
      }
      sources.current.clear();
      if (ctx.current) {
        void ctx.current.close().catch(() => undefined);
        ctx.current = null;
      }
      gain.current = null;
    };
  }, []);

  const start = async () => {
    if (startingRef.current || on) return;
    startingRef.current = true;
    setError(null);
    try {
      const { ticket } = await api.auth.websocketTicket();
      if (!mounted.current) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(
        `${proto}://${location.host}/api/outbound-campaigns/listen?callId=${encodeURIComponent(callId)}&ticket=${encodeURIComponent(ticket)}`,
      );
      socket.current = ws;
      const audio = new AudioContext({ sampleRate: 8000 });
      ctx.current = audio;
      const output = audio.createGain();
      output.gain.value = localMutedRef.current ? 0 : 1;
      output.connect(audio.destination);
      gain.current = output;
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            event?: string;
            media?: { payload?: string };
          };
          if (msg.event !== 'media' || !msg.media?.payload || localMutedRef.current) return;
          const samples = decodeMulaw(msg.media.payload);
          const buffer = audio.createBuffer(1, samples.length, 8000);
          buffer.copyToChannel(samples, 0);
          const src = audio.createBufferSource();
          src.buffer = buffer;
          src.connect(output);
          sources.current.add(src);
          src.onended = () => {
            sources.current.delete(src);
          };
          src.start();
        } catch {
          // Ignore malformed frames.
        }
      };
      ws.onerror = () => {
        if (mounted.current) setError('The browser listen-in connection failed.');
      };
      setOn(true);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : 'Could not start listening.');
    } finally {
      startingRef.current = false;
    }
  };

  const toggleLocal = () => {
    const next = !localMutedRef.current;
    localMutedRef.current = next;
    setLocalMuted(next);
    if (gain.current) gain.current.gain.value = next ? 0 : 1;
    if (next) {
      for (const src of sources.current) {
        try {
          src.stop();
        } catch {
          /* already stopped */
        }
      }
      sources.current.clear();
    }
  };

  const toggleAgent = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await api.outboundCampaigns.mute(campaignId, callId, !agentMuted);
      if (mounted.current) {
        setAgentMuted(result.muted);
        if (!result.audioStopConfirmed) {
          setError('Daniel is muted, but the phone provider did not confirm that the previous audio stopped.');
        }
      }
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : 'Could not change Daniel’s mute setting.');
    } finally {
      pendingRef.current = false;
      if (mounted.current) setPending(false);
      onChanged();
    }
  };

  const focus = (name: string): React.CSSProperties =>
    focused === name
      ? {
          outline: '3px solid #ffffff',
          outlineOffset: 3,
          boxShadow: '0 0 0 3px #2563eb',
        }
      : {};
  const focusProps = (name: string) => ({
    onFocus: () => setFocused(name),
    onBlur: () => setFocused(null),
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div
        role="group"
        aria-label="Call audio controls"
        style={{
          display: 'flex',
          gap: 12,
          flexWrap: 'wrap',
          alignItems: 'flex-start',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <button
            type="button"
            aria-pressed={localMuted}
            aria-describedby={`listen-mute-${callId}`}
            onClick={toggleLocal}
            style={{ ...buttonStyle(localMuted), ...focus('local') }}
            {...focusProps('local')}
          >
            {localMuted ? <VolumeX size={20} aria-hidden="true" /> : <Volume2 size={20} aria-hidden="true" />}
            {localMuted ? 'Unmute my audio' : 'Mute my audio'}
          </button>
          <span id={`listen-mute-${callId}`} style={{ fontSize: 12 }}>
            {localMuted ? 'Muted in your browser only' : 'Only affects your speakers'}
          </span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <button
            type="button"
            aria-pressed={agentMuted}
            aria-disabled={pending}
            aria-describedby={`agent-mute-${callId}`}
            onClick={() => void toggleAgent()}
            style={{
              ...buttonStyle(agentMuted),
              opacity: pending ? 0.7 : 1,
              ...focus('agent'),
            }}
            {...focusProps('agent')}
          >
            {agentMuted ? <Volume2 size={20} aria-hidden="true" /> : <MicOff size={20} aria-hidden="true" />}
            {pending ? 'Updating Daniel…' : agentMuted ? 'Unmute Daniel' : 'Mute Daniel'}
          </button>
          <span id={`agent-mute-${callId}`} style={{ fontSize: 12 }} aria-live="polite">
            {agentMuted ? 'Daniel is silent; transcript continues' : 'Stops Daniel speaking on this call'}
          </span>
        </div>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => void start()}
          disabled={on}
          style={{ minHeight: 48, ...focus('listen') }}
          {...focusProps('listen')}
        >
          <Volume2 size={14} aria-hidden="true" /> {on ? 'Listening in browser' : 'Listen in browser'}
        </button>
      </div>
      {error && (
        <div role="alert" style={{ color: 'var(--color-apex-red)', fontSize: 13 }}>
          {error}
        </div>
      )}
    </div>
  );
}
