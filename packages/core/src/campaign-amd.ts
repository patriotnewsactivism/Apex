// Answering-machine decisions for campaign calls. Default is human.
// Voicemail is allowed only after Telnyx reports a machine AND a greeting end or beep.

export interface AmdState {
  humanLocked: boolean;
  machineReported: boolean;
  greetingEnded: boolean;
  beepDetected: boolean;
  voicemailLeft: boolean;
  lastResult: string;
}

export function emptyAmdState(): AmdState {
  return {
    humanLocked: false,
    machineReported: false,
    greetingEnded: false,
    beepDetected: false,
    voicemailLeft: false,
    lastResult: '',
  };
}

export function applyAmdEvent(state: AmdState, eventType: string, payload: { result?: string | null }): AmdState {
  const next = { ...state };
  const result = String(payload.result ?? '').trim().toLowerCase();
  if (result) next.lastResult = result;
  if (state.humanLocked) return next;

  if (/human|person/.test(result)) {
    next.humanLocked = true;
    next.machineReported = false;
    return next;
  }
  if (eventType.includes('greeting.ended') || /greeting_ended|prompt_ended/.test(result)) {
    next.greetingEnded = true;
  }
  if (/beep/.test(result) || eventType.includes('beep')) {
    next.beepDetected = true;
    next.greetingEnded = true;
  }
  if (result === 'machine' || result === 'fax') {
    next.machineReported = true;
  }
  // not_sure, timeout, missing, and an early machine result stay non-voicemail.
  return next;
}

export function lockHuman(state: AmdState): AmdState {
  return { ...state, humanLocked: true, machineReported: false };
}

export function shouldLeaveVoicemail(state: AmdState): boolean {
  if (state.humanLocked || state.voicemailLeft) return false;
  return state.machineReported && (state.greetingEnded || state.beepDetected);
}

export function amdDecisionLabel(state: AmdState): 'human' | 'machine' | 'pending' {
  if (state.humanLocked) return 'human';
  if (state.machineReported || shouldLeaveVoicemail(state) || state.voicemailLeft) return 'machine';
  return 'pending';
}
