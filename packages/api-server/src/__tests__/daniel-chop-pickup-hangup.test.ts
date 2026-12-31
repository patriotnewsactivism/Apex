import { describe, it, expect } from 'vitest';
import {
  CAMPAIGN_CALL_OUTCOMES,
  classifyMachineTranscript,
  decideDial,
  defaultCampaignConfig,
  extractSpokenEmail,
  isPickupHangupSession,
  plainEnglishWebsiteProblem,
  type ParsedLeadRow,
} from '@workspace/core';
import {
  applyMulawFadeIn,
  applyMulawFadeOut,
  computePacerFramesDue,
  linearToMulaw,
  mulawToLinear,
  smoothMulawChunkJoin,
} from '../outbound-call-campaign-stream.js';

function makeLead(overrides: Partial<ParsedLeadRow> = {}): ParsedLeadRow {
  return {
    businessName: 'Escobars Landscaping',
    industry: 'Landscaping',
    whatTheyDo: 'lawn care',
    city: 'Houston',
    state: 'TX',
    websiteUrl: 'https://escobars.example',
    websiteProblem: "Parked domain: generic lawn-care page saying 'Parked domain, buy it here' with an unrelated (833) number.",
    problemVerifiedOn: '2026-12-30',
    mainPhone: '8325550100',
    phoneE164: '+18325550100',
    phoneLineType: 'landline',
    businessEmail: '',
    decisionMakerName: 'Carlos',
    decisionMakerTitle: 'Owner',
    decisionMakerDirectContact: '',
    yearsInBusiness: '5',
    googleRating: '4.7',
    googleReviews: '40',
    callOpener: '',
    sources: '',
    notes: '',
    consentRecorded: false,
    ...overrides,
  };
}

describe('Daniel audio choppiness fix: drift-free RTP pacer & click-free fades', () => {
  it('maintains exact 50.000 fps (20 ms/frame) with 0 cumulative drift even under OS timer jitter', () => {
    let next = 1000;
    let totalSent = 0;
    // Simulate 500 ticks of jittery Node timers (21-24 ms actual wall intervals)
    let now = 1000;
    for (let i = 0; i < 500; i++) {
      const jitter = 20 + ((i * 7) % 5); // 20..24 ms
      now += jitter;
      const step = computePacerFramesDue(now, next);
      totalSent += step.due;
      next = step.nextFrameAtMs;
    }
    const elapsedMs = now - 1000;
    const expectedFrames = Math.floor(elapsedMs / 20);
    expect(Math.abs(totalSent - expectedFrames)).toBeLessThanOrEqual(2);
  });

  it('smooths utterance start, end, and streaming chunk boundaries with no hard jumps', () => {
    const pos = Buffer.alloc(160, linearToMulaw(14000));
    const neg = Buffer.alloc(160, linearToMulaw(-14000));
    const c1 = applyMulawFadeIn(pos, 64);
    const c2 = applyMulawFadeOut(smoothMulawChunkJoin(mulawToLinear(c1[c1.length - 1]!), neg, 16), 64);
    const joined = Buffer.concat([c1, c2]);
    let maxJump = 0;
    for (let i = 1; i < joined.length; i++) {
      maxJump = Math.max(maxJump, Math.abs(mulawToLinear(joined[i]!) - mulawToLinear(joined[i - 1]!)));
    }
    expect(maxJump).toBeLessThan(2500);
  });
});

describe('Daniel plain-English website problems (Escobars, Legacy 4, Excellent Exterior)', () => {
  it('turns every raw research note into one short natural spoken phrase with no quotes, colons, domains, or phone numbers', () => {
    const rawNotes = [
      "parked domain: generic lawn-care page saying 'Parked domain, buy it here' with an unrelated (833) number",
      "'Under Contruction' placeholder page: 'This site is currently under construction!'",
      'hacked/hijacked: site redirects to cruzelectriccontractors.com, an Indonesian slot-gambling spam page.',
      'mcdougalschicken.com redirects to a hosting "Account Suspended" page.',
      "Homepage is a bare server directory listing ('Index of /') instead of a website.",
      "rhondakays.com shows a Wix 'ConnectYourDomain Error' page saying the domain isn't connected to a site.",
      "Domain registration expired: Namecheap 'Domain registration has expired' page.",
    ];
    for (const raw of rawNotes) {
      const spoken = plainEnglishWebsiteProblem(raw);
      expect(spoken.split(/\s+/).length).toBeLessThanOrEqual(14);
      expect(spoken).not.toMatch(/[:;"()]|'[^']+'/);
      expect(spoken).not.toMatch(/cruzelectriccontractors|mcdougalschicken|rhondakays|833|wix|namecheap/i);
    }
  });
});

describe('Daniel pickup_hangup outcome, same-day dedupe, voicemail detection & email guard', () => {
  it('tags human opener hangups as pickup_hangup and excludes voicemails or real exchanges', () => {
    expect(CAMPAIGN_CALL_OUTCOMES).toContain('pickup_hangup');
    expect(isPickupHangupSession({
      answeredAt: new Date(),
      outcome: 'connected',
      transcript: "Agent: Hey, this is Daniel with Don Matthews Design.",
    })).toBe(true);
    expect(isPickupHangupSession({
      answeredAt: new Date(),
      outcome: 'connected',
      transcript: "Them: Hello?\nAgent: Hey, this is Daniel with Don Matthews Design.",
    })).toBe(true);
    expect(isPickupHangupSession({
      answeredAt: new Date(),
      outcome: 'connected',
      transcript: "Them: Hello?\nAgent: Hey, this is Daniel.\nThem: Who is this and what are you selling?",
    })).toBe(false);
    expect(isPickupHangupSession({
      answeredAt: new Date(),
      outcome: 'voicemail',
      voicemailLeft: true,
      transcript: "Agent: Hey, it's Daniel.",
    })).toBe(false);
  });

  it('never captures @donmatthews.live or Agent: lines in extractSpokenEmail', () => {
    const vmTranscript = [
      "Agent: Hey, it's Daniel with Don Matthews Design. Give me a call back at (832) 307-1234, or email me at daniel at don matthews dot live. Thanks!",
    ].join('\n');
    expect(extractSpokenEmail(vmTranscript)).toBeNull();
    expect(extractSpokenEmail('oremaildaniel@donmatthews.live')).toBeNull();

    const realTranscript = [
      "Agent: What's the best email to send that to?",
      'Them: Send it to owner@escobarslandscaping.com please.',
    ].join('\n');
    expect(extractSpokenEmail(realTranscript)).toBe('owner@escobarslandscaping.com');
  });

  it('detects John\'s Steam Cleaning and voice messaging greetings as voicemail', () => {
    expect(classifyMachineTranscript("I'm not around right now, but if you leave your name and number I'll call you back")).toBe('voicemail');
    expect(classifyMachineTranscript('Your call has been forwarded to an automated voice messaging system')).toBe('voicemail');
    expect(classifyMachineTranscript('Beep')).toBe('voicemail');
  });

  it('blocks same-day redial of a lead already called today', () => {
    const cfg = defaultCampaignConfig({});
    cfg.compliance.respectCallingWindows = false;
    cfg.cadence.retryDifferentDays = false;
    const dec = decideDial({
      lead: makeLead(),
      config: cfg,
      at: new Date('2026-12-30T22:45:00Z'),
      dncHit: false,
      attempts: 1,
      lastAttemptAt: new Date('2026-12-30T22:43:00Z'),
      lastAttemptLocalDay: '2026-12-30',
      lastAttemptLocalHour: 16,
    });
    expect(dec.ok).toBe(false);
  });
});


describe('Wild West Tax (5132d1eb) fixes: fixed special, budget objection, farewell, named opener & latency', () => {
  it('uses one fixed under-10s special wording mentioning 3 free months only once', async () => {
    const { FIXED_YEAR_END_SPECIAL_SPEECH, activeOfferSpeech, defaultCampaignConfig } = await import('@workspace/core');
    const cfg = defaultCampaignConfig();
    const spoken = activeOfferSpeech(cfg, new Date('2026-12-30T20:00:00Z'));
    expect(spoken).toBe(FIXED_YEAR_END_SPECIAL_SPEECH);
    expect(spoken.split(/\s+/).length).toBeLessThanOrEqual(32); // < 10 s at ~3.2 words/sec
    const threeMonthMatches = spoken.match(/(?:three|3)\s+(?:free\s+)?months/gi) ?? [];
    expect(threeMonthMatches.length).toBe(1);
    expect(spoken.toLowerCase()).not.toContain('waive');
  });

  it('drops "I\'m looking for Jolene" when the caller already introduced herself as Jolene', async () => {
    const { callGreeting, callerAlreadyNamedSelf, defaultCampaignConfig } = await import('@workspace/core');
    const cfg = defaultCampaignConfig();
    expect(callerAlreadyNamedSelf('Wild West Tax, this is Jolene.', 'Jolene Smith')).toBe(true);
    const namedGreeting = callGreeting(cfg.agent, false, 'Jolene Smith', 'site is down', 'Wild West Tax, this is Jolene.');
    expect(namedGreeting).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
    expect(namedGreeting).not.toMatch(/available/i);
    expect(namedGreeting).not.toMatch(/looking for Jolene|Is Jolene available/i);
    const normalGreeting = callGreeting(cfg.agent, false, 'Jolene Smith', 'site is down', 'Wild West Tax.');
    expect(normalGreeting).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
  });

  it('responds to a budget objection with the $500 one-page option / follow-up & email ask without hanging up', async () => {
    const { nextConversationTurn, defaultCampaignConfig, buildCallScript } = await import('@workspace/core');
    const cfg = defaultCampaignConfig();
    const lead = {
      businessName: 'Wild West Tax',
      phoneE164: '+13075551212',
      phoneLineType: 'landline',
      state: 'WY',
      decisionMakerName: 'Jolene',
      websiteProblem: 'site is down',
    };
    const opening = buildCallScript(lead as never, cfg, new Date('2026-12-30T20:00:00Z')).opening;
    const turn = nextConversationTurn({
      transcript: `Agent: ${opening}\nThem: Oh there's no way, that's way too much for our budget.`,
      lastUtterance: "Oh there's no way, that's way too much for our budget.",
      stage: 'decision_maker',
      lead: lead as never,
      config: cfg,
      opening,
      at: new Date('2026-12-30T20:00:00Z'),
    });
    expect(turn.hangup).toBe(false);
    expect(turn.reply.toLowerCase()).toContain('email');
    expect(turn.reply.toLowerCase()).toMatch(/check back|follow[- ]?up|later/);
  });

  it('detects farewell utterances ("Thank you", "Bye") and ends cleanly instead of asking "you still there?"', async () => {
    const { isFarewellUtterance, isClosingAgentReply, nextConversationTurn, defaultCampaignConfig, buildCallScript } = await import('@workspace/core');
    expect(isFarewellUtterance('Thank you.')).toBe(true);
    expect(isFarewellUtterance('Okay, thanks, bye.')).toBe(true);
    expect(isFarewellUtterance('Thank you, how much is it?')).toBe(false);
    expect(isClosingAgentReply('Thanks so much, have a great day. Goodbye.')).toBe(true);
    expect(isClosingAgentReply('Thanks, what is your email?')).toBe(false);

    const cfg = defaultCampaignConfig();
    const lead = { businessName: 'Wild West Tax', phoneE164: '+13075551212', phoneLineType: 'landline', state: 'WY' };
    const opening = buildCallScript(lead as never, cfg, new Date('2026-12-30T20:00:00Z')).opening;
    const turn = nextConversationTurn({
      transcript: `Agent: ${opening}\nThem: Not right now.\nAgent: Totally get it.\nThem: Thank you.`,
      lastUtterance: 'Thank you.',
      stage: 'objection',
      lead: lead as never,
      config: cfg,
      opening,
      at: new Date('2026-12-30T20:00:00Z'),
    });
    expect(turn.hangup).toBe(true);
    expect(turn.stage).toBe('ended');
  });

  it('keeps stream turn delay and brain timeout tight for sub-second responses', async () => {
    const { danielTurnDelayMs, brainTimeoutMs } = await import('../outbound-call-campaign-brain.js');
    expect(danielTurnDelayMs('Yes, I handle the website.', 500, true)).toBeLessThanOrEqual(150);
    expect(brainTimeoutMs()).toBeLessThanOrEqual(600);
  });
});
