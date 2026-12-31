// Non-blocking coaching during a single Daniel call.
import { brainProviderConfigured, generateQaCompletion, setBrainLiveCoachProvider } from './outbound-call-campaign-brain.js';
import { appendEvent, type SessionRow } from './outbound-call-campaign-store.js';
import {
  buildLiveCoachMessages,
  danielLiveCoachEnabled,
  filterLiveCoachNotes,
  parseLiveCoach,
  similarQaLessons,
  type QaTurnGap,
} from './outbound-call-campaign-qa-rules.js';

export interface LiveCoachState {
  notes: string[];
  controller: AbortController | null;
  pendingTranscript: string | null;
  pendingGaps: QaTurnGap[];
  running: boolean;
  updatedAt: number;
}

// The dialer passes each call's runtime object, so coaching stays with that call.
export interface LiveCoachRuntime {
  liveCoach?: LiveCoachState;
  brainPrefetch?: unknown;
}

const activeCalls = new Map<string, LiveCoachRuntime>();

function warn(action: string, error: unknown): void {
  console.warn('[outbound-qa] ' + action + ' failed (' + (error instanceof Error ? error.name : 'Error') + ')');
}

export function clearLiveCoach(sessionId: string): void {
  const runtime = activeCalls.get(sessionId);
  activeCalls.delete(sessionId);
  runtime?.liveCoach?.controller?.abort();
  if (runtime) runtime.liveCoach = undefined;
}

export function liveCoachNotes(sessionId: string): string[] {
  if (!danielLiveCoachEnabled()) return [];
  return (activeCalls.get(sessionId)?.liveCoach?.notes ?? []).slice();
}

setBrainLiveCoachProvider(liveCoachNotes);

type CoachSession = Pick<SessionRow, 'id' | 'campaignId' | 'leadId' | 'agentId' | 'spokenName' | 'voicemailLeft'>;

async function runLiveCoach(session: CoachSession, runtime: LiveCoachRuntime, state: LiveCoachState, initial: string, initialGaps: QaTurnGap[]): Promise<void> {
  const current = () => activeCalls.get(session.id) === runtime && runtime.liveCoach === state && danielLiveCoachEnabled();
  let transcript: string | null = initial;
  let gaps = initialGaps;
  try {
    while (transcript !== null && current()) {
      const controller = new AbortController();
      state.controller = controller;
      try {
        const { result, model } = await generateQaCompletion(
          buildLiveCoachMessages(transcript, gaps),
          parseLiveCoach,
          3000,
          { signal: controller.signal },
        );
        if (!current() || controller.signal.aborted) return;
        const fresh = filterLiveCoachNotes(result, transcript);
        if (fresh.length) {
          const older = state.notes.filter((old) => !fresh.some((note) => similarQaLessons(old, note)));
          state.notes = [...fresh, ...older].slice(0, 4);
          // Discard any reply prepared before this correction arrived.
          runtime.brainPrefetch = undefined;
          void appendEvent(session.campaignId, 'qa_live', 'Live coaching updated for this call.', {
            leadId: session.leadId,
            callId: session.id,
            detail: { corrections: fresh, model },
          }).catch((error) => warn('logging live coaching', error));
        }
      } catch (error) {
        if (!controller.signal.aborted) warn('live coaching', error);
      } finally {
        if (state.controller === controller) state.controller = null;
      }
      transcript = state.pendingTranscript;
      gaps = state.pendingGaps;
      state.pendingTranscript = null;
    }
  } finally {
    state.running = false;
  }
}

/** Fire-and-forget coaching after a prospect turn and Daniel's reply. Never throws. */
export function queueLiveCoach(
  runtime: LiveCoachRuntime,
  session: CoachSession & { transcript: string },
  reply: string,
  ending: boolean,
  gaps: QaTurnGap[] = [],
): void {
  try {
    if (ending || !danielLiveCoachEnabled() || session.voicemailLeft || !brainProviderConfigured()) return;
    if ((session.agentId || 'RT01') !== 'RT01' || (session.spokenName || 'Daniel') !== 'Daniel') return;
    queue(runtime, session, (session.transcript + '\nAgent: ' + reply).trim(), gaps);
  } catch (error) {
    warn('scheduling live coaching', error);
  }
}

function queue(runtime: LiveCoachRuntime, session: CoachSession, transcript: string, gaps: QaTurnGap[]): void {
  const now = Date.now();
  for (const [id, old] of activeCalls) {
    if (old.liveCoach && now - old.liveCoach.updatedAt > 30 * 60_000) clearLiveCoach(id);
  }
  if (activeCalls.get(session.id) !== runtime) clearLiveCoach(session.id);
  activeCalls.set(session.id, runtime);
  if (!runtime.liveCoach) {
    runtime.liveCoach = { notes: [], controller: null, pendingTranscript: null, pendingGaps: [], running: false, updatedAt: now };
  }
  const state = runtime.liveCoach;
  state.updatedAt = now;
  if (state.running) {
    state.pendingTranscript = transcript;
    state.pendingGaps = gaps;
    return;
  }
  state.running = true;
  void Promise.resolve()
    .then(() => runLiveCoach(session, runtime, state, transcript, gaps))
    .catch((error) => warn('live coaching', error));
}
