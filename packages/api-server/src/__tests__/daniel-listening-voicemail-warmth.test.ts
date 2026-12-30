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
    expect(computeHelloOpenerWaitMs(1000, 1000)).toBe(550);
    expect(computeHelloOpenerWaitMs(2400, 1000)).toBe(550);
    expect(computeHelloOpenerWaitMs(3200, 1000)).toBe(550);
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

  it('keeps stream turn delay in the 0.5-0.75 s total response target', () => {
    // Deepgram endpointing (250 ms) + delivery (~180 ms) + 150 ms settle = ~580 ms
    const delay = danielTurnDelayMs('Yeah, I handle the website.', 500, true);
    expect(delay).toBeGreaterThanOrEqual(80);
    expect(delay).toBeLessThanOrEqual(250);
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
    expect(sys).toMatch(/Oh nice!/i);
    expect(sys).toMatch(/new website going up/i);
  });
});
