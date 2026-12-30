// Per-call operator mute for the campaign agent. State ends with the call.
export type AgentMuteState = {
  controlId: string | null;
  muted: boolean;
  epoch: number;
  deferredOpener: boolean;
  deferredVoicemail: boolean;
  stageBeforeMute: string | null;
  deferredHangups: Array<() => void>;
  writes: Promise<void>;
};

const mutes = new Map<string, AgentMuteState>();

export function agentMuteState(sessionId: string): AgentMuteState | undefined {
  return mutes.get(sessionId);
}

export function ensureAgentMuteState(sessionId: string, controlId: string | null): AgentMuteState {
  let state = mutes.get(sessionId);
  if (!state) {
    state = {
      controlId,
      muted: false,
      epoch: 0,
      deferredOpener: false,
      deferredVoicemail: false,
      stageBeforeMute: null,
      deferredHangups: [],
      writes: Promise.resolve(),
    };
    mutes.set(sessionId, state);
  }
  if (controlId) state.controlId = controlId;
  return state;
}

export function isAgentMuted(sessionId: string): boolean {
  return mutes.get(sessionId)?.muted === true;
}

export function agentMuteEpoch(sessionId: string): number {
  return mutes.get(sessionId)?.epoch ?? 0;
}

export function muteInterrupted(sessionId: string, epoch: number): boolean {
  return isAgentMuted(sessionId) || agentMuteEpoch(sessionId) !== epoch;
}

export function forgetAgentMute(sessionId: string): void {
  mutes.delete(sessionId);
}

export function mutedControlForHangup(path: string): { sessionId: string; state: AgentMuteState } | null {
  for (const [sessionId, state] of mutes) {
    if (
      state.muted &&
      state.controlId &&
      path === ['/calls/', encodeURIComponent(state.controlId), '/actions/hangup'].join('')
    ) {
      return { sessionId, state };
    }
  }
  return null;
}

export function controlMuteEpoch(path: string): { sessionId: string; action: string; state: AgentMuteState } | null {
  const match = /^\/calls\/([^/]+)\/actions\/(speak|playback_start)$/.exec(path);
  if (!match) return null;
  const controlId = decodeURIComponent(match[1]!);
  for (const [sessionId, state] of mutes) {
    if (state.controlId === controlId) return { sessionId, action: match[2]!, state };
  }
  return null;
}
