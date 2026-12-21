import { createHash } from 'node:crypto';

// Dedicated rehearsal resources, never the inbound Marcus or newsroom agent.
export const MARCUS_REHEARSAL_ASSISTANT = 'assistant-87b40625-1969-4f69-adeb-32671e76effe';
export const MARCUS_REHEARSAL_TEXML_APP = '3119892485564794590';
export const MARCUS_VOICE = 'Telnyx.Ultra.e4505297-d7df-44db-be20-1f2432b23a56';
export const MARCUS_SCRIPT_SHA256 = '748f45d950a14b7d84444fee3b88d537939b3258edff7ff1ebba44037052adbb';

export function verifyMarcusRehearsalAssistant(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const a = value as { id?: unknown; greeting?: unknown; instructions?: unknown; voice_settings?: { voice?: unknown }; telephony_settings?: { recording_settings?: { enabled?: unknown } } };
  return a.id === MARCUS_REHEARSAL_ASSISTANT && a.greeting === '' &&
    a.voice_settings?.voice === MARCUS_VOICE && a.telephony_settings?.recording_settings?.enabled === true &&
    typeof a.instructions === 'string' && createHash('sha256').update(a.instructions).digest('hex') === MARCUS_SCRIPT_SHA256;
}

export function marcusRehearsalRequest(to: string, from: string) {
  return { To: to, From: from, AIAssistantId: MARCUS_REHEARSAL_ASSISTANT, Record: true, RecordingChannels: 'dual', Timeout: 30, TimeLimit: 360 };
}
