import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  DIALER_PARTICIPANTS,
  decodeDialerMeta,
  dialerParticipantBriefing,
  encodeDialerMeta,
  isGoUtterance,
  readyPromptText,
  resolveDialerParticipant,
} from '../apex-dialer.js';

describe('APEX AI Dialer — participants', () => {
  it('offers Marcus, Hank and Jason by name, case-insensitively', () => {
    expect(DIALER_PARTICIPANTS.map((p) => p.id)).toEqual(['marcus', 'hank', 'jason']);
    expect(resolveDialerParticipant('Hank')?.id).toBe('hank');
    expect(resolveDialerParticipant(' JASON ')?.id).toBe('jason');
    expect(resolveDialerParticipant('nobody')).toBeNull();
  });
  it('marks Jason as a planned clone only', () => {
    expect(resolveDialerParticipant('jason')?.voice).toBe('planned_clone_of_atlas');
  });
});

describe('APEX AI Dialer — ready prompt and go', () => {
  it('announces it is on the line and staying quiet, then asks if Matthew is ready', () => {
    const text = readyPromptText(resolveDialerParticipant('marcus')!, 'professional');
    expect(text).toContain("it's Marcus");
    expect(text).toMatch(/on the line/);
    expect(text).toMatch(/staying quiet|stay quiet/);
    expect(text).toMatch(/Are you ready for me to place the call\?/);
  });
  it('detects a clear go and ignores hesitations', () => {
    for (const yes of ['go', 'Go ahead.', 'yes', "I'm ready", 'ok, dial']) expect(isGoUtterance(yes)).toBe(true);
    for (const no of ['', 'wait', 'not yet', "don't go", 'hold on', 'hello']) expect(isGoUtterance(no)).toBe(false);
  });
});

describe('APEX AI Dialer — session metadata', () => {
  it('round-trips participant, tone, directions and topic through assistant_topic', () => {
    const enc = encodeDialerMeta({ participant: 'hank', tone: 'compassionate', directions: ['ask for the sheriff'], goGiven: false }, 'Front desk call');
    const dec = decodeDialerMeta(enc);
    expect(dec?.meta.participant).toBe('hank');
    expect(dec?.meta.tone).toBe('compassionate');
    expect(dec?.meta.directions).toEqual(['ask for the sheriff']);
    expect(dec?.topic).toBe('Front desk call');
    expect(decodeDialerMeta('plain topic')).toBeNull();
  });
  it('briefs the selected participant to stay silent until cued', () => {
    const brief = dialerParticipantBriefing({ participant: 'jason', tone: 'compassionate', directions: [], goGiven: false }, null);
    expect(brief).toContain('You are Jason');
    expect(brief).toContain('MUTED');
    expect(brief).toContain('compassionate');
  });
});

describe('APEX AI Dialer — bridge wiring', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../routes/call-bridge.ts'), 'utf8');
  it('does not dial the target when Matthew answers a dialer session', () => {
    expect(src).toContain("state.role === 'operator' && session.sessionMode === APEX_DIALER_MODE");
    expect(src).toContain('await dialerOnOperatorAnswered(');
  });
  it('dials every dialer leg from 0065 and exposes go/direction/notes endpoints', () => {
    expect(src).toContain("router.post('/dialer/start'");
    expect(src).toContain("router.post('/:id/go'");
    expect(src).toContain("router.post('/:id/direction'");
    expect(src).toContain("router.get('/:id/notes'");
    expect(src).toContain('fromNumber: APEX_DIALER_CALLER_ID');
  });
});
