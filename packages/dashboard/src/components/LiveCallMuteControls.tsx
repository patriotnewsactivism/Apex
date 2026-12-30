import { useEffect, useRef, useState } from 'react';
import { MicOff, Volume2, VolumeX } from 'lucide-react';
import { api } from '../lib/api.js';
import { createListenAudioPlayer, type ListenAudioPlayer } from '../lib/listenAudioPlayer.js';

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
  const player = useRef<ListenAudioPlayer | null>(null);
  const socket = useRef<WebSocket | null>(null);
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
        socket.current.onerror = null;
        socket.current.onclose = null;
        socket.current.close();
        socket.current = null;
      }
      if (player.current) {
        void player.current.close();
        player.current = null;
      }
    };
  }, []);

  const start = async () => {
    if (startingRef.current || on) return;
    startingRef.current = true;
    setError(null);
    let createdPlayer: ListenAudioPlayer | null = null;
    try {
      // Create and resume AudioContext inside the user click gesture before awaiting network calls.
      createdPlayer = await createListenAudioPlayer({ initialMuted: localMutedRef.current });
      if (!mounted.current) {
        await createdPlayer.close();
        return;
      }
      const { ticket } = await api.auth.websocketTicket();
      if (!mounted.current) {
        await createdPlayer.close();
        return;
      }
      player.current = createdPlayer;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(
        `${proto}://${location.host}/api/outbound-campaigns/listen?callId=${encodeURIComponent(callId)}&ticket=${encodeURIComponent(ticket)}`,
      );
      ws.binaryType = 'arraybuffer';
      socket.current = ws;
      ws.onmessage = (event) => {
        const activePlayer = player.current;
        if (!activePlayer) return;
        if (event.data instanceof ArrayBuffer) {
          activePlayer.pushBinaryMulaw(event.data);
        } else if (typeof event.data === 'string') {
          activePlayer.pushTextMessage(event.data);
        }
      };
      ws.onerror = () => {
        if (mounted.current) setError('The browser listen-in connection failed.');
      };
      ws.onclose = () => {
        if (socket.current === ws) socket.current = null;
        if (player.current) {
          void player.current.close();
          player.current = null;
        }
        if (mounted.current) setOn(false);
      };
      setOn(true);
    } catch (err) {
      if (createdPlayer && player.current !== createdPlayer) {
        await createdPlayer.close();
      }
      if (mounted.current) setError(err instanceof Error ? err.message : 'Could not start listening.');
    } finally {
      startingRef.current = false;
    }
  };

  const toggleLocal = () => {
    const next = !localMutedRef.current;
    localMutedRef.current = next;
    setLocalMuted(next);
    player.current?.setMuted(next);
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
