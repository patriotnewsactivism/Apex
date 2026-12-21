import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { MARCUS_REHEARSAL_ASSISTANT, MARCUS_VOICE, marcusRehearsalRequest, verifyMarcusRehearsalAssistant } from '../marcus-rehearsal.js';

describe('Marcus supporter rehearsal', () => {
  const instructions = readFileSync(new URL('./fixtures/marcus-supporter-rehearsal.txt', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const assistant = { id: MARCUS_REHEARSAL_ASSISTANT, instructions, greeting: '', voice_settings: { voice: MARCUS_VOICE }, telephony_settings: { recording_settings: { enabled: true } } };
  it('only accepts the verified script, voice, silent greeting and recording', () => {
    expect(verifyMarcusRehearsalAssistant(assistant)).toBe(true);
    expect(verifyMarcusRehearsalAssistant({ ...assistant, instructions: instructions + 'changed' })).toBe(false);
    expect(verifyMarcusRehearsalAssistant({ ...assistant, greeting: 'Hello' })).toBe(false);
    expect(verifyMarcusRehearsalAssistant({ ...assistant, voice_settings: { voice: 'another voice' } })).toBe(false);
    expect(verifyMarcusRehearsalAssistant({ ...assistant, telephony_settings: { recording_settings: { enabled: false } } })).toBe(false);
  });
  it('dials a single destination with recording and the verified assistant', () => {
    expect(marcusRehearsalRequest('+18328804970', '+18323071234')).toEqual({ To: '+18328804970', From: '+18323071234', AIAssistantId: MARCUS_REHEARSAL_ASSISTANT, Record: true, RecordingChannels: 'dual', Timeout: 30, TimeLimit: 360 });
  });
});
