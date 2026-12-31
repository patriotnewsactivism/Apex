import { describe, expect, it } from 'vitest';
import {
  callGreeting,
  classifyMachineTranscript,
  confirmsDecisionMaker,
  decisionMakerFullName,
  defaultCampaignConfig,
  extractCallbackDay,
  extractSelfIntroName,
  isAfterHoursNoMailboxGreeting,
  isClarificationOrPurposeQuestion,
  isLiveHumanGreeting,
  isUnavailableContactUtterance,
  isUnintelligibleTranscript,
  isVoicemailReviewOrHoldMenu,
  nextConversationTurn,
  type ParsedLeadRow,
} from '@workspace/core';
import {
  buildBrainMessages,
  enforceDanielContactDetails,
  repeatsEarlierLine,
  sanitizeLiveBrainReply,
} from '../outbound-call-campaign-brain.js';
import {
  MAX_SILENCE_PROMPTS_PER_CALL,
  isMailboxUnavailable,
} from '../outbound-call-campaign-dialer.js';
import {
  machineMaxDurationMs,
  voicemailSilenceMs,
} from '../outbound-call-campaign-appointment.js';

function makeLead(overrides: Partial<ParsedLeadRow> = {}): ParsedLeadRow {
  return {
    businessName: 'Test Business',
    industry: 'Local Services',
    whatTheyDo: 'Local services',
    city: 'Austin',
    state: 'TX',
    websiteUrl: 'https://testbiz.com',
    websiteProblem: 'website not loading',
    problemVerifiedOn: '2026-12-30',
    mainPhone: '5125551212',
    phoneE164: '+15125551212',
    phoneLineType: 'landline',
    businessEmail: '',
    decisionMakerName: 'Mark Suleiman',
    decisionMakerTitle: 'Owner',
    decisionMakerDirectContact: '',
    yearsInBusiness: '10',
    googleRating: '4.8',
    googleReviews: '42',
    callOpener: '',
    sources: '',
    notes: '',
    consentRecorded: false,
    ...overrides,
  };
}

describe('Daniel R3 QA fixes: short opener, self-intros, same-name contact, unavailable, clarification, garbled, menus & voicemail', () => {
  it('S1: uses a short ~2 s live opener without the website monologue, keeping voicemail unchanged', () => {
    const cfg = defaultCampaignConfig({});
    const g = callGreeting(cfg.agent, false, 'Mark Suleiman', 'domain expired', 'Hello?', "Barry's Bar");
    expect(g).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
    expect(g.split(/\s+/).length).toBeLessThanOrEqual(16);
    expect(g).not.toContain('expired');
    expect(cfg.agent.voicemailTemplate).toContain('{{callback_number}}');
    expect(cfg.agent.voicemailTemplate).toContain('{{voicemail_email_spoken}}');
  });

  it('#1: greets self-introducing callers by their name and never asks for another lead name (Barry Steele, Tony)', () => {
    const cfg = defaultCampaignConfig({});
    expect(extractSelfIntroName('This is Barry Steele.', "Barry's The Nebraska Bar")).toBe('Barry');
    expect(extractSelfIntroName("Brent, it's Tony.", 'Club Brady')).toBe('Tony');
    expect(extractSelfIntroName('Cooperate, Tony.', 'Club Brady')).toBe('Tony');
    expect(extractSelfIntroName('Voyager.', 'Voyager')).toBe('');

    const barry = callGreeting(cfg.agent, false, 'Mark Suleiman', 'expired', 'This is Barry Steele.', "Barry's The Nebraska Bar");
    expect(barry).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
    expect(barry).not.toContain('Mark');

    const tony = callGreeting(cfg.agent, false, 'Michael D. Lee', 'expired', "Brent, it's Tony.", 'Club Brady');
    expect(tony).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
    expect(tony).not.toContain('Michael');
  });

  it('#1: treats "That\'s me" / "Speaking" as contact confirmation and goes straight to pitch (Judd\'s 018b158f)', () => {
    expect(confirmsDecisionMaker("That's me.", 'Jeff Judd')).toBe(true);
    expect(confirmsDecisionMaker('Speaking.', 'Jeff Judd')).toBe(true);
    const cfg = defaultCampaignConfig({});
    const turn = nextConversationTurn({
      transcript: 'Agent: Hi, this is Daniel with Don Matthews Design. Is Jeff available?',
      lastUtterance: "That's me.",
      stage: 'opening',
      lead: makeLead({ businessName: "Judd's Auto Body", decisionMakerName: 'Jeff Judd', websiteProblem: 'expired domain' }),
      config: cfg,
      opening: '',
    });
    expect(turn.hangup).toBe(false);
    expect(turn.stage).toBe('decision_maker');
    expect(turn.reply).toMatch(/2027|website/i);
  });

  it('#2: always asks for best time or number when contact is unavailable (Kovash ac7cff5e, Leon\'s eb175708)', () => {
    expect(isUnavailableContactUtterance('He is not available.')).toBe(true);
    expect(isUnavailableContactUtterance("Oh it's my daughter but she's not here now.")).toBe(true);
    const cfg = defaultCampaignConfig({});
    const kovash = nextConversationTurn({
      transcript: 'Agent: Hi, this is Daniel with Don Matthews Design. Is Daniel Dasovick available?',
      lastUtterance: 'He is not available.',
      stage: 'opening',
      lead: makeLead({ businessName: 'Kovash & Dasovick PC', decisionMakerName: 'Daniel J. Dasovick' }),
      config: cfg,
      opening: '',
    });
    expect(kovash.hangup).toBe(false);
    expect(kovash.stage).toBe('callback');
    expect(kovash.reply).toMatch(/best time or number/i);

    const leons = nextConversationTurn({
      transcript: 'Agent: Hi, this is Daniel with Don Matthews Design. Is Leon available?',
      lastUtterance: "Oh it's my daughter but she's not here now.",
      stage: 'opening',
      lead: makeLead({ businessName: "Leon's Pizza", decisionMakerName: 'Leon Ott' }),
      config: cfg,
      opening: '',
    });
    expect(leons.hangup).toBe(false);
    expect(leons.stage).toBe('callback');
    expect(leons.reply).toMatch(/best time or number.*daughter/i);

    // Follow-up turn with time saves callbackAt and reads it back
    const readback = nextConversationTurn({
      transcript: 'Agent: Hi, this is Daniel with Don Matthews Design. Is Daniel Dasovick available?\nThem: He is not available.\nAgent: Gotcha — what\'s the best time or number to reach them?',
      lastUtterance: 'Try tomorrow at 2 PM.',
      stage: 'callback',
      lead: makeLead({ businessName: 'Kovash & Dasovick PC', decisionMakerName: 'Daniel J. Dasovick', state: 'ND' }),
      config: cfg,
      opening: '',
      at: new Date('2026-12-30T23:24:00Z'),
    });
    expect(readback.hangup).toBe(true);
    expect(readback.outcome).toBe('callback_requested');
    expect(readback.callbackAt).toBeTruthy();
    expect(readback.reply).toMatch(/tomorrow at 2/i);
  });

  it('#3: answers "What?" / "What do you want?" / "What are you gonna do?" with a plain one-line reason and strips unconfirmed "Oh nice, Leon!"', () => {
    expect(isClarificationOrPurposeQuestion('What are you gonna do?')).toBe(true);
    expect(isClarificationOrPurposeQuestion('What do you want?')).toBe(true);
    expect(isClarificationOrPurposeQuestion('What?')).toBe(true);
    const cfg = defaultCampaignConfig({});
    const t1 = nextConversationTurn({
      transcript: 'Agent: Hi, this is Daniel with Don Matthews Design. Is Leon available?',
      lastUtterance: 'What are you gonna do?',
      stage: 'opening',
      lead: makeLead({ businessName: "Leon's Pizza", decisionMakerName: 'Leon Ott', websiteProblem: 'NXDOMAIN' }),
      config: cfg,
      opening: '',
    });
    expect(t1.hangup).toBe(false);
    expect(t1.reply).toMatch(/We specialize in helping businesses/i);
    expect(t1.reply).not.toMatch(/Oh nice/i);

    // Asking again varies the phrasing so it never repeats verbatim
    const t2 = nextConversationTurn({
      transcript: `Agent: Hi, this is Daniel with Don Matthews Design. Is Leon available?\nThem: What are you gonna do?\nAgent: ${t1.reply}`,
      lastUtterance: 'What do you want?',
      stage: 'gatekeeper',
      lead: makeLead({ businessName: "Leon's Pizza", decisionMakerName: 'Leon Ott', websiteProblem: 'NXDOMAIN' }),
      config: cfg,
      opening: '',
    });
    expect(t2.reply).not.toBe(t1.reply);
    expect(repeatsEarlierLine(t2.reply, `Agent: ${t1.reply}`)).toBe(false);

    // Brain post-filter strips "Oh nice, Leon!" when caller never confirmed being Leon
    const cleaned = sanitizeLiveBrainReply(
      "Oh nice, Leon! Who handles your website?",
      { transcript: "Agent: Is Leon available?\nThem: What are you gonna do?", decisionMakerName: 'Leon Ott', isInbound: false },
    );
    expect(cleaned).toBe('Who handles your website?');
  });

  it('#4: uses full name when contact is also named Daniel (Kovash ac7cff5e)', () => {
    const cfg = defaultCampaignConfig({});
    expect(decisionMakerFullName('Daniel J. Dasovick')).toBe('Daniel Dasovick');
    const g = callGreeting(cfg.agent, false, 'Daniel J. Dasovick', 'not loading');
    expect(g).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
    expect(g).not.toMatch(/Is Daniel available\?|looking for Daniel\./);

    // Single-word "Daniel" with no last name falls back to website handler question
    const gNoLast = callGreeting(cfg.agent, false, 'Daniel', 'not loading');
    expect(gNoLast).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
  });

  it('#5: detects garbled/non-Latin transcripts (Judd\'s) and asks to repeat instead of hanging up', () => {
    const garbled = 'All right, thanks for our great thank you to the לכ koş community responsible.';
    expect(isUnintelligibleTranscript(garbled)).toBe(true);
    expect(isUnintelligibleTranscript('BEEE BEEE BEEE BEEE')).toBe(true);
    expect(isUnintelligibleTranscript("That's me.")).toBe(false);

    const cfg = defaultCampaignConfig({});
    const turn = nextConversationTurn({
      transcript: 'Agent: Hi, this is Daniel with Don Matthews Design. Is Jeff available?',
      lastUtterance: garbled,
      stage: 'opening',
      lead: makeLead({ businessName: "Judd's Auto Body", decisionMakerName: 'Jeff Judd' }),
      config: cfg,
      opening: '',
    });
    expect(turn.hangup).toBe(false);
    expect(turn.reply).toMatch(/broke up|what was that/i);
  });

  it('#6, (c), S5: classifies holiday/after-hours recordings, phone menus, review menus, and ignores menu office hours for callbackAt', () => {
    const lynnHours = 'Thank you for calling Lynn Law Office. Our regular office hours are Monday through Friday, 8 a.m. to 5 p.m.';
    const lynnClosed = 'Please note that our office will be closed December 23rd through December 27th in observance of the Christmas holiday. We will reopen December 28th at 8 a.m. If you are calling during that time, please call back when we reopen. Thank you.';
    expect(classifyMachineTranscript(lynnHours)).toBe('voicemail');
    expect(classifyMachineTranscript(lynnClosed)).toBe('voicemail');
    expect(isAfterHoursNoMailboxGreeting(lynnClosed)).toBe(true);
    expect(extractCallbackDay(lynnHours)).toBeNull();

    // Ferguson Motor phone menu (c)
    expect(classifyMachineTranscript('Thank you for calling Ferguson Motor Service. For sales press one.')).toBe('ivr_dtmf');

    // Voicemail review menu & automated hold (S5)
    expect(isVoicemailReviewOrHoldMenu('Press 1 to review your message, or press 2 to re-record.')).toBe(true);
    expect(isVoicemailReviewOrHoldMenu('Your call is very important to us. Please continue to hold.')).toBe(true);
    expect(classifyMachineTranscript('Press 1 to review your message.')).toBe('ivr_no_dtmf');
    expect(machineMaxDurationMs({})).toBe(45_000);
    expect(voicemailSilenceMs({})).toBe(3_500);
  });

  it('#7: caps silence check at 1 per call', () => {
    expect(MAX_SILENCE_PROMPTS_PER_CALL).toBe(1);
  });

  it('#9 & S4: strips "thanks for calling back" on outbound calls and locks phone/email/domain before TTS', () => {
    const stripped = sanitizeLiveBrainReply(
      'Hey, thanks for calling back! Who handles your website?',
      { transcript: '', decisionMakerName: 'Mark', isInbound: false },
    );
    expect(stripped).not.toMatch(/thanks for calling back/i);

    // S4: Dave's 1-800-555-0199 and Ferguson's "don matthews dot com"
    expect(enforceDanielContactDetails('You can reach us at 1-800-555-0199 or email daniel at don matthews dot com.')).toBe(
      'You can reach us at 8 3 2, 3 0 7, 1 2 3 4 or email daniel at don matthews dot live.',
    );
    expect(enforceDanielContactDetails('Check out don matthews dot com for details.')).toBe(
      'Check out don matthews dot live for details.',
    );
  });

  it('S2: detects live human greetings to override false AMD machine (Steel Grill dc97deeb)', () => {
    expect(isLiveHumanGreeting('Steel Grill, this is Corinne, how may I help you?')).toBe(true);
    expect(isLiveHumanGreeting('Hello? Hello?')).toBe(true);
    expect(isLiveHumanGreeting('Please leave a message after the tone.')).toBe(false);
    expect(isLiveHumanGreeting('For sales press one.')).toBe(false);
  });

  it('S3: treats short ambiguous reply after asking for a contact as possible confirmation ("Am I speaking with <name>?")', () => {
    const cfg = defaultCampaignConfig({});
    const turn = nextConversationTurn({
      transcript: 'Agent: Hi, this is Daniel with Don Matthews Design. Is Jeff available?',
      lastUtterance: 'Yeah.',
      stage: 'opening',
      lead: makeLead({ businessName: "Judd's Auto Body", decisionMakerName: 'Jeff Judd' }),
      config: cfg,
      opening: '',
    });
    expect(turn.hangup).toBe(false);
    expect(turn.reply).toBe('Am I speaking with Jeff?');
  });

  it('S6 & (d): detects mailbox full, not set up, not activated, and "I couldn\'t hear you"', () => {
    expect(isMailboxUnavailable('The mailbox has not been activated yet.')).toBe(true);
    expect(isMailboxUnavailable('This mailbox is full and cannot accept any messages.')).toBe(true);
    expect(isMailboxUnavailable("I couldn't hear you, please try again.")).toBe(true);
    expect(isMailboxUnavailable('Leave a message after the tone.')).toBe(false);
  });

  it('S8: unmatched inbound caller mentioning "the email you sent" asks which business & what it was about (18d42d1b)', () => {
    const cfg = defaultCampaignConfig({});
    const turn = nextConversationTurn({
      transcript: 'Agent: Hey, this is Daniel with Don Matthews Design, thanks for calling back.',
      lastUtterance: "Hi, I'm calling about the email you sent me.",
      stage: 'opening',
      lead: makeLead({ businessName: 'Inbound Caller', decisionMakerName: '' }),
      config: cfg,
      opening: '',
      isInbound: true,
    });
    expect(turn.hangup).toBe(false);
    expect(turn.reply).toMatch(/which business/i);
    expect(turn.reply).not.toMatch(/who up there handles/i);

    const msgs = buildBrainMessages({
      transcript: '',
      lastUtterance: "Hi, I'm calling about the email you sent me.",
      lead: { businessName: 'Inbound Caller' },
      scriptedReply: turn.reply,
      isInbound: true,
    });
    expect(msgs[0]!.content).toMatch(/which business they are calling from/i);
  });
});
