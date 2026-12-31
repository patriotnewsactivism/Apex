import { describe, expect, it } from 'vitest';
import {
  CARTESIA_DEFAULT_EMOTION,
  buildCallScript,
  defaultCampaignConfig,
  nextConversationTurn,
} from '@workspace/core';
import {
  buildBrainMessages,
  cleanSpokenReply,
  danielTurnDelayMs,
  enforceSingleQuestion,
} from '../outbound-call-campaign-brain.js';
import {
  computeHelloOpenerWaitMs,
  resolveDanielEmotion,
} from '../outbound-call-campaign-dialer.js';

describe('Voicemail live-opener suppression & fast human opener', () => {
  it('fires fast human opener ~550 ms after a short human greeting (<= 2.2 s)', () => {
    expect(computeHelloOpenerWaitMs(1000, 1000)).toBeLessThanOrEqual(550);
    expect(computeHelloOpenerWaitMs(2400, 1000)).toBeLessThanOrEqual(550);
    expect(computeHelloOpenerWaitMs(3200, 1000)).toBeLessThanOrEqual(550);
  });

  it('never fires live opener over a continuing voicemail greeting (> 2.2 s continuous speech)', () => {
    expect(computeHelloOpenerWaitMs(3300, 1000)).toBeNull();
    expect(computeHelloOpenerWaitMs(4500, 1000)).toBeNull();
  });
});

describe('Listening-first (Ramon\'s Pizza) & one-question-per-turn', () => {
  it('responds to "new website going up" with one relevant question instead of repeating the expired-domain pitch', () => {
    const cfg = defaultCampaignConfig();
    const lead = {
      businessName: "Ramon's Pizza",
      phoneE164: '+14017253303',
      phoneLineType: 'landline',
      state: 'RI',
      websiteProblem: 'your website domain looks like it expired',
    };
    const opening = buildCallScript(lead as never, cfg, new Date('2026-12-30T23:03:00Z')).opening;
    const turn = nextConversationTurn({
      transcript: `Agent: ${opening}\nThem: uh... well we have a new website going up`,
      lastUtterance: 'uh... well we have a new website going up',
      stage: 'opening',
      lead: lead as never,
      config: cfg,
      opening,
      at: new Date('2026-12-30T23:03:05Z'),
    });
    expect(turn.reply).toMatch(/oh nice/i);
    expect(turn.reply.toLowerCase()).not.toContain('expired');
    expect(turn.reply.toLowerCase()).not.toContain('2027');
    expect((turn.reply.match(/\?/g) ?? []).length).toBe(1);
  });

  it('enforces at most one question per turn in enforceSingleQuestion and cleanSpokenReply', () => {
    const stacked = "Oh nice! When is the new site going live? And who's building it for you?";
    expect(enforceSingleQuestion(stacked)).toBe('Oh nice! When is the new site going live?');
    expect(cleanSpokenReply(stacked, 3)).toBe('Oh nice! When is the new site going live?');
  });

  it('keeps stream turn delay at 0 ms for complete turns and waits on incomplete pauses', () => {
    expect(danielTurnDelayMs('Yeah, I handle the website.', 500, true)).toBe(0);
    expect(danielTurnDelayMs("I'm pretty short", 500, true)).toBeGreaterThanOrEqual(300);
    expect(danielTurnDelayMs('Well, um, so', 500, true)).toBeGreaterThanOrEqual(300);
  });
});

describe('Warmer smiling Cartesia emotion & brain prompt (zero speed/pitch/tempo change)', () => {
  it('defaults Cartesia emotion to happy and upgrades flat calm/neutral without changing speakingRate', () => {
    const cfg = defaultCampaignConfig();
    expect(CARTESIA_DEFAULT_EMOTION).toBe('happy');
    expect(cfg.agent.emotion).toBe('happy');
    expect(cfg.agent.speakingRate).toBe(0.9); // unchanged
    expect(resolveDanielEmotion('calm')).toBe('happy');
    expect(resolveDanielEmotion('neutral')).toBe('happy');
    expect(resolveDanielEmotion('')).toBe('happy');
    expect(resolveDanielEmotion('enthusiastic')).toBe('enthusiastic');
  });

  it('instructs the brain to sound warm/smiling, listen first, and ask at most one question per turn', () => {
    const msgs = buildBrainMessages({
      transcript: 'Agent: Hey, this is Daniel.',
      lastUtterance: 'well we have a new website going up',
      lead: { businessName: "Ramon's Pizza", websiteProblem: 'expired domain' },
      scriptedReply: 'Oh nice! When is the new site going live?',
    });
    const sys = msgs[0]!.content;
    expect(sys).toMatch(/AT MOST ONE question per turn/i);
    expect(sys).toMatch(/smiling/i);
    expect(sys).toMatch(/LISTEN FIRST/i);
    expect(sys).toMatch(/professional/i);
    expect(sys).toMatch(/Remember every answer/i);
  });
});


describe('Voicemail exact WAV hangup timing & conversational AI receptionist (District Smiles)', () => {
  it('computes exact WAV playback duration and keeps fallback ~2 s after audio ends (never 60 s dead air)', async () => {
    const { wavDurationMs, voicemailHangupFallbackMs } = await import('../outbound-call-campaign-dialer.js');
    // Build a minimal valid 44-byte RIFF/WAVE header for 15.0 s of 24 kHz 16-bit mono PCM (720,000 data bytes)
    const dataBytes = 15 * 48_000;
    const buf = new Uint8Array(44 + dataBytes);
    buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    const dv = new DataView(buf.buffer);
    dv.setUint32(28, 48_000, true); // byteRate = 24000 * 1 * 2
    buf.set([0x64, 0x61, 0x74, 0x61], 36); // data
    dv.setUint32(40, dataBytes, true);
    expect(wavDurationMs(buf)).toBe(15_000);
    expect(voicemailHangupFallbackMs(15_000, 'short msg')).toBe(17_000);
    expect(voicemailHangupFallbackMs(null, 'word '.repeat(40))).toBeLessThan(25_000);
  });

  it('classifies District Smiles AI receptionist ("Katie, an AI receptionist... leave a message") as ai_receptionist, not voicemail', async () => {
    const { classifyMachineTranscript } = await import('@workspace/core');
    const katie = "Thank you for choosing Two Aces Dentistry at Tenlytown. My name is Katie, an AI receptionist. How may I assist you? Dr. Kasam is currently unavailable. If you'd like to leave a message regarding our website, please text us at 202-363-4361.";
    expect(classifyMachineTranscript(katie)).toBe('ai_receptionist');
    expect(classifyMachineTranscript('Please leave a message after the beep.')).toBe('voicemail');
  });
});


describe('Title skipping (New Life Temple of Praise: Bishop Ronald B. Dewberry)', () => {
  it('skips religious and professional titles instead of saying "I\'m looking for Bishop"', async () => {
    const { decisionMakerFirstName, callGreeting, defaultCampaignConfig } = await import('@workspace/core');
    expect(decisionMakerFirstName('Bishop Ronald B. Dewberry')).toBe('Ronald');
    expect(decisionMakerFirstName('Pastor John Smith')).toBe('John');
    expect(decisionMakerFirstName('Reverend Mary Jones')).toBe('Mary');
    expect(decisionMakerFirstName('Bishop')).toBe('');
    expect(decisionMakerFirstName('Pastor')).toBe('');
    expect(decisionMakerFirstName('Reverend')).toBe('');
    expect(decisionMakerFirstName('Dr. Rodriguez')).toBe('Dr. Rodriguez');
    const cfg = defaultCampaignConfig();
    const g = callGreeting(cfg.agent, false, 'Bishop Ronald B. Dewberry', 'account suspended');
    expect(g).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
    expect(g).not.toContain('Bishop');
  });
});


describe('Contact lock, role follow-up, callback timestamp, titles and mailbox', () => {
  it('replaces invented phone numbers and emails but keeps Daniel\'s real contact details', async () => {
    const { enforceDanielContactDetails, cleanSpokenReply } = await import('../outbound-call-campaign-brain.js');
    const fake = 'You can reach us at 1-800-555-0199. Just mention you spoke with Daniel.';
    const fixed = enforceDanielContactDetails(fake);
    expect(fixed).toContain('8 3 2, 3 0 7, 1 2 3 4');
    expect(fixed).not.toMatch(/555/);
    expect(enforceDanielContactDetails('Call me at (832) 307-1234 or email daniel at don matthews dot live.')).toContain('(832) 307-1234');
    expect(enforceDanielContactDetails('Email bob@gmail.com please.')).toContain('daniel at don matthews dot live');
    expect(cleanSpokenReply('You can reach us at 1\u2011800\u2011555\u20110199.', 2)).not.toMatch(/555/);
  });

  it('asks for the owner name and best time or number when someone says he is the owner', async () => {
    const { nextConversationTurn, defaultCampaignConfig, buildCallScript } = await import('@workspace/core');
    const cfg = defaultCampaignConfig();
    const lead = { businessName: "Ike's Vegan Barbecue", phoneE164: '+12025550100', phoneLineType: 'landline', state: 'DC', decisionMakerName: 'not found', websiteProblem: 'domain not connected' };
    const opening = buildCallScript(lead as never, cfg, new Date('2026-12-30T23:19:00Z')).opening;
    const turn = nextConversationTurn({
      transcript: `Agent: ${opening}\nThem: He's the owner.`,
      lastUtterance: "He's the owner.",
      stage: 'opening',
      lead: lead as never,
      config: cfg,
      opening,
      at: new Date('2026-12-30T23:19:05Z'),
    });
    expect(turn.reply.toLowerCase()).toContain("owner's name");
    expect(turn.reply.toLowerCase()).toMatch(/best time or number/);
    expect(turn.reply.toLowerCase()).not.toContain('is the owner the person');
  });

  it('reads back tomorrow at noon and stores a real local timestamp', async () => {
    const { resolveCallbackTimestamp } = await import('@workspace/core');
    const resolved = resolveCallbackTimestamp('tomorrow at noon', new Date('2026-12-30T23:16:00Z'), 'America/New_York');
    expect(resolved?.spoken).toBe('tomorrow at noon');
    expect(resolved?.iso).toMatch(/^2026-12-31T12:00:00-05:00$/);
  });

  it('treats lone titles and business-name fragments as no known contact name', async () => {
    const { decisionMakerFirstName, callGreeting, defaultCampaignConfig } = await import('@workspace/core');
    expect(decisionMakerFirstName('Bishop')).toBe('');
    expect(decisionMakerFirstName('Pastor')).toBe('');
    expect(decisionMakerFirstName('Reverend')).toBe('');
    expect(decisionMakerFirstName('Dr.')).toBe('');
    expect(decisionMakerFirstName('Ang-Ray', 'Art+Ray Hair Salon')).toBe('');
    expect(decisionMakerFirstName('Diane', "Diane's Downtown Automotive")).toBe('Diane');
    const cfg = defaultCampaignConfig();
    const g = callGreeting(cfg.agent, false, 'Ang-Ray', 'expired', null, 'Art+Ray Hair Salon');
    expect(g).not.toContain('Ang-Ray');
  });

  it('detects mailbox full or not accepting messages', async () => {
    const { isMailboxUnavailable } = await import('../outbound-call-campaign-dialer.js');
    expect(isMailboxUnavailable('The mailbox is full and cannot accept messages.')).toBe(true);
    expect(isMailboxUnavailable('Sorry, this mailbox is not accepting messages at this time.')).toBe(true);
    expect(isMailboxUnavailable('Please leave a message after the tone.')).toBe(false);
  });

  it('sets the silence prompt to about 6 seconds', async () => {
    const { silenceCheckMs } = await import('../outbound-call-campaign-appointment.js');
    expect(silenceCheckMs({})).toBe(6000);
  });
});
