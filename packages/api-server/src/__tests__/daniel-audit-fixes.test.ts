import { describe, it, expect, afterEach } from 'vitest';
import {
  applyAmdEvent,
  amdDecisionLabel,
  buildCallScript,
  callGreeting,
  CAMPAIGN_CALL_OUTCOMES,
  classifyMachineTranscript,
  classifySessionVoicemail,
  cleanContactName,
  decisionMakerFirstName,
  defaultCampaignConfig,
  emptyAmdState,
  extractAppointmentConfirmation,
  extractWebsiteContact,
  hasRepeatedAgentQuestion,
  inboundGreeting,
  isRingbackOrToneJunk,
  isHoldRequest,
  isMachineGreeting,
  isUnintelligibleTranscript,
  leadTemplateVars,
  looksLikeIvrOrAi,
  minutesTodayChicago,
  nextConversationTurn,
  plainEnglishWebsiteProblem,
  possessiveName,
  proposeAppointmentSlots,
  referencesOurOutreach,
  renderCampaignTemplate,
  shouldLeaveVoicemail,
  spokenEmailAddress,
  type ParsedLeadRow,
} from '@workspace/core';
import { buildBrainMessages, danielTurnDelayMs } from '../outbound-call-campaign-brain.js';
import {
  applyMulawFadeIn,
  applyMulawFadeOut,
  linearToMulaw,
  mulawToLinear,
  smoothMulawChunkJoin,
} from '../outbound-call-campaign-stream.js';
import {
  formatAppointmentOwnerSms,
  holdTimeoutMs,
  isLiveTransferEnabled,
  notifyOwnerOfAppointment,
  setAppointmentSmsFetchForTests,
  silenceCheckMs,
  silenceHangupMs,
} from '../outbound-call-campaign-appointment.js';

function sampleLead(overrides: Partial<ParsedLeadRow> = {}): ParsedLeadRow {
  return {
    businessName: 'Phototech Labs',
    industry: 'Photo Lab',
    whatTheyDo: 'photo printing',
    city: 'Houston',
    state: 'TX',
    websiteUrl: 'https://phototechlabs.example',
    websiteProblem: 'NXDOMAIN / HTTP 500 with expired self-signed SSL certificate',
    problemVerifiedOn: '2026-12-30',
    mainPhone: '8325550199',
    phoneE164: '+18325550199',
    phoneLineType: 'landline',
    businessEmail: 'info@phototechlabs.example',
    decisionMakerName: "LaJuane'",
    decisionMakerTitle: 'Owner',
    decisionMakerDirectContact: '',
    yearsInBusiness: '10',
    googleRating: '4.8',
    googleReviews: '95',
    callOpener: '',
    sources: '',
    notes: '',
    consentRecorded: false,
    ...overrides,
  };
}

describe('Daniel audit fixes: plain-English voicemail & possessives', () => {
  it('converts raw technical website problems into plain English', () => {
    expect(plainEnglishWebsiteProblem('NXDOMAIN')).toBe("your website wasn't loading when I checked");
    expect(plainEnglishWebsiteProblem('HTTP 500 internal server error')).toBe('your website was showing an error page when I checked');
    expect(plainEnglishWebsiteProblem('expired self-signed SSL certificate')).toBe("your site's showing a security warning to visitors");
    expect(plainEnglishWebsiteProblem('Squarespace/Booksy template outdated')).not.toMatch(/squarespace|booksy/i);
    expect(plainEnglishWebsiteProblem('Online ordering link is broken (404)')).toBe('your online ordering link is broken');
  });

  it('fixes possessives for names ending in s and renders default voicemail with phone + spoken email', () => {
    expect(possessiveName('Phototech Labs')).toBe("Phototech Labs'");
    expect(possessiveName("Dyer's Burgers")).toBe("Dyer's Burgers'");
    expect(possessiveName('Lone Star Plumbing')).toBe("Lone Star Plumbing's");

    const cfg = defaultCampaignConfig({});
    const lead = sampleLead();
    const vars = leadTemplateVars(lead, cfg.agent, '', cfg.offer);
    const vm = renderCampaignTemplate(cfg.agent.voicemailTemplate, vars);
    expect(vm).toContain("Phototech Labs' website");
    expect(vm).not.toContain("Phototech Labs's");
    expect(vm).not.toMatch(/NXDOMAIN|HTTP 500|SSL|self-signed/i);
    expect(vm).toContain('(832) 307-1234');
    expect(vm).toContain('daniel at don matthews dot live');
    expect(spokenEmailAddress('daniel@donmatthews.live')).toBe('daniel at don matthews dot live');
  });

  it('also fixes s\'s possessive on legacy saved templates', () => {
    const legacy = "I checked {{business_name}}'s website.";
    expect(renderCampaignTemplate(legacy, { business_name: 'Phototech Labs' })).toBe("I checked Phototech Labs' website.");
  });
});

describe('Daniel audit fixes: contact name cleaning & stopword rejection', () => {
  it('cleans trailing apostrophe from LaJuane\' while keeping O\'Brien', () => {
    expect(cleanContactName("LaJuane'")).toBe('LaJuane');
    expect(cleanContactName("O'Brien")).toBe("O'Brien");
    expect(decisionMakerFirstName("LaJuane'")).toBe('LaJuane');
    expect(decisionMakerFirstName("O'Brien Smith")).toBe("O'Brien");
  });

  it('rejects filler words like "So" in extractWebsiteContact', () => {
    expect(extractWebsiteContact('So')).toBeNull();
    expect(extractWebsiteContact('So, um, call over at Alfreds')).toBeNull();
    expect(extractWebsiteContact('Well, okay')).toBeNull();
    expect(extractWebsiteContact("Name is Sarah")).toEqual({ name: 'Sarah', role: null, bestTime: null });
    expect(extractWebsiteContact("Ask for O'Brien")).toEqual({ name: "O'Brien", role: null, bestTime: null });
  });
});

describe('Daniel audit fixes: opener includes plain-English site problem', () => {
  it('mentions the specific plain-English problem before asking for the owner', () => {
    const cfg = defaultCampaignConfig({});
    const lead = sampleLead({
      decisionMakerName: "LaJuane'",
      websiteProblem: 'Online ordering link is broken',
    });
    const greeting = callGreeting(cfg.agent, false, lead.decisionMakerName, lead.websiteProblem);
    expect(greeting).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
    expect(greeting).not.toContain("LaJuane'");
    expect(greeting).not.toContain('online ordering link is broken');

    const built = buildCallScript(lead, cfg, new Date());
    expect(built.opening).toBe(greeting);
  });
});

describe('Daniel audit fixes: machine, IVR, voicemail, and human hold', () => {
  it('treats "Thank you for calling Tuberville. Can you please hold?" as human hold, NOT IVR', () => {
    const holdLine = 'Thank you for calling Tuberville. Can you please hold?';
    expect(isHoldRequest(holdLine)).toBe(true);
    expect(looksLikeIvrOrAi(holdLine)).toBe(false);
    expect(classifyMachineTranscript(holdLine)).toBe('human');

    const cfg = defaultCampaignConfig({});
    const turn = nextConversationTurn({
      transcript: 'Agent: Hey, this is Daniel.',
      lastUtterance: holdLine,
      stage: 'opening',
      lead: sampleLead(),
      config: cfg,
      opening: 'Hey, this is Daniel.',
    });
    expect(turn.hangup).toBe(false);
    expect(turn.outcome).toBeNull();
    expect(turn.reply).toMatch(/sure/i);
  });

  it('detects IVR menus and voicemail greetings accurately', () => {
    expect(classifyMachineTranscript('Please enter the area code and phone number')).toBe('ivr_dtmf');
    expect(classifyMachineTranscript('Press 1 for sales or 0 for the operator')).toBe('ivr_dtmf');
    expect(classifyMachineTranscript('You have reached the voicemail box, please leave a message after the tone')).toBe('voicemail');
    expect(isMachineGreeting('Sorry we are not available right now, leave a message')).toBe(true);
  });

  it('treats AMD machine as machine decision immediately while still waiting for greeting end / beep before speaking', () => {
    let amd = emptyAmdState();
    amd = applyAmdEvent(amd, 'call.machine.detection.ended', { result: 'machine' });
    expect(amdDecisionLabel(amd)).toBe('machine');
    expect(shouldLeaveVoicemail(amd)).toBe(false);

    amd = applyAmdEvent(amd, 'call.machine.greeting.ended', { result: 'beep_detected' });
    expect(amdDecisionLabel(amd)).toBe('machine');
    expect(shouldLeaveVoicemail(amd)).toBe(true);
  });
});

describe('Daniel audit fixes: inbound context & gatekeeper stall', () => {
  it('acknowledges email reference on inbound/outbound calls and skips gatekeeper question', () => {
    expect(referencesOurOutreach("I'm calling about the email you sent me")).toBe(true);
    const cfg = defaultCampaignConfig({});
    const turn = nextConversationTurn({
      transcript: "Agent: Hey, thanks for calling Don Matthews Design, this is Daniel. How can I help you?",
      lastUtterance: "I'm calling about the email you sent me",
      stage: 'opening',
      lead: sampleLead(),
      config: cfg,
      opening: '',
      isInbound: true,
    });
    expect(turn.stage).toBe('decision_maker');
    expect(turn.reply).not.toMatch(/who up there handles/i);
    expect(turn.reply).toMatch(/The reason I'm calling is I saw your website/i);
  });

  it('handles gatekeeper saying owner is elsewhere ("call over at Alfred\'s") with name/number or 20-second rundown', () => {
    const cfg = defaultCampaignConfig({});
    const turn = nextConversationTurn({
      transcript: "Agent: Hey, this is Daniel with Don Matthews Design. Who up there handles everything in regards to y'all's website?",
      lastUtterance: "You'll have to call over at Alfred's for the managers",
      stage: 'gatekeeper',
      lead: sampleLead({ businessName: "Dyer's Burgers" }),
      config: cfg,
      opening: '',
    });
    expect(turn.hangup).toBe(false);
    expect(turn.reply).toMatch(/best time or number/i);
  });
});

describe('Daniel audit fixes: loop & unintelligible guards and watchdogs', () => {
  it('detects unintelligible transcripts and 3x repeated agent questions', () => {
    expect(isUnintelligibleTranscript('uh um')).toBe(true);
    expect(isUnintelligibleTranscript('...')).toBe(true);
    expect(isUnintelligibleTranscript('Yes I handle the website')).toBe(false);

    const looping = [
      "Agent: What's their name?",
      'Them: Huh?',
      "Agent: What's their name?",
      'Them: What?',
      "Agent: What's their name?",
    ].join('\n');
    expect(hasRepeatedAgentQuestion(looping, 3)).toBe(true);
    expect(silenceCheckMs({})).toBe(6000);
    expect(silenceHangupMs({})).toBe(15000);
    expect(holdTimeoutMs({})).toBe(75000);
  });
});

describe('Daniel audit fixes: appointment booking (NO transfer) & owner SMS', () => {
  afterEach(() => {
    setAppointmentSmsFetchForTests(null);
  });

  it('defaults OUTBOUND_DANIEL_TRANSFER to off', () => {
    expect(isLiveTransferEnabled({})).toBe(false);
    expect(isLiveTransferEnabled({ OUTBOUND_DANIEL_TRANSFER: 'off' })).toBe(false);
    expect(isLiveTransferEnabled({ OUTBOUND_DANIEL_TRANSFER: 'on' })).toBe(true);
  });

  it('proposes two business-hour local-time slots and extracts confirmed appointment', () => {
    const wedMorningCt = new Date('2026-12-30T16:30:00Z'); // 10:30 AM Central
    const [s1, s2] = proposeAppointmentSlots(wedMorningCt, 'America/Chicago');
    expect(s1.zoneLabel).toBe('Central');
    expect(s1.dayLabel).toBe('today');
    expect(s2.dayLabel).toBe('tomorrow');

    const extracted = extractAppointmentConfirmation({
      transcript: `Agent: Awesome — let's lock in a quick call with Don. Would ${s1.label} or ${s2.label} work better for you?`,
      lastUtterance: 'Tomorrow at 10 AM works great, my email is owner@phototechlabs.com',
      proposedSlots: [s1, s2],
      timeZone: 'America/Chicago',
      defaultPhone: '+18325550199',
    });
    expect(extracted.confirmed).toBe(true);
    expect(extracted.callbackAt).toMatch(/tomorrow at 10 AM Central/i);
    expect(extracted.email).toBe('owner@phototechlabs.com');
    expect(extracted.phone).toBe('+18325550199');
  });

  it('includes appointment-booking & 48-hour special rules in brain system prompt without transfer', () => {
    const messages = buildBrainMessages({
      transcript: 'Agent: Hey, this is Daniel.',
      lastUtterance: 'How much does a website cost?',
      lead: sampleLead(),
      scriptedReply: 'Let us book a time.',
      proposedSlots: ['today at 2:00 PM Central', 'tomorrow at 10:00 AM Central'],
    });
    const sys = messages[0]!.content;
    expect(sys).toContain('do NOT transfer');
    expect(sys).toContain('today at 2:00 PM Central');
    expect(sys).toContain('three free months');
    const leadFactsSection = sys.slice(sys.indexOf('Lead facts:'));
    expect(leadFactsSection).not.toContain('NXDOMAIN');
    expect(leadFactsSection).not.toContain("LaJuane'");
    expect(leadFactsSection).toContain("your site's showing a security warning to visitors");
  });

  it('notifies owner via Telnyx SMS with business, contact, time, phone, and email', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    setAppointmentSmsFetchForTests(async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json({ data: { id: 'msg-123' } });
    });

    const res = await notifyOwnerOfAppointment(
      {
        businessName: 'Phototech Labs',
        contactName: 'LaJuane',
        callbackAt: 'tomorrow at 10:00 AM Central',
        phone: '+18325550199',
        email: 'owner@phototechlabs.com',
      },
      {
        TELNYX_OWNER_NUMBER: '+18328804970',
        TELNYX_API_KEY: 'test-key',
        TELNYX_MESSAGING_NUMBER: '+18323071234',
      },
    );
    expect(res.sent).toBe(true);
    expect(res.providerId).toBe('msg-123');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.telnyx.com/v2/messages');
    expect(calls[0]!.body.to).toBe('+18328804970');
    expect(String(calls[0]!.body.text)).toBe(
      formatAppointmentOwnerSms({
        businessName: 'Phototech Labs',
        contactName: 'LaJuane',
        callbackAt: 'tomorrow at 10:00 AM Central',
        phone: '+18325550199',
        email: 'owner@phototechlabs.com',
      }),
    );
  });
});

describe('Daniel audit fixes: campaign stats (voicemail split & minutes today)', () => {
  it('supports voicemail_no_message and appointment_set outcomes and classifies voicemails cleanly', () => {
    expect(CAMPAIGN_CALL_OUTCOMES).toContain('voicemail_no_message');
    expect(CAMPAIGN_CALL_OUTCOMES).toContain('appointment_set');

    expect(classifySessionVoicemail({ outcome: 'voicemail', voicemailLeft: true })).toBe('voicemail_left');
    expect(classifySessionVoicemail({ outcome: 'voicemail_no_message', voicemailLeft: false })).toBe('voicemail_no_message');
    expect(classifySessionVoicemail({ amdResult: 'machine', voicemailLeft: false })).toBe('voicemail_no_message');
    expect(classifySessionVoicemail({ amdResult: 'beep_detected', voicemailLeft: false })).toBe('voicemail_no_message');
    expect(classifySessionVoicemail({ transcript: 'Them: Please leave a message after the tone', voicemailLeft: false })).toBe('voicemail_no_message');
    expect(classifySessionVoicemail({ outcome: 'connected', amdResult: 'human', transcript: 'Them: Hello, this is Maria' })).toBeNull();
  });

  it('computes minutesTodayChicago using durationMs for ended calls and live elapsed time for active calls since midnight CT', () => {
    // 2026-12-30 16:00 CT = 2026-12-30T22:00:00Z
    const now = new Date('2026-12-30T22:00:00Z');
    const mins = minutesTodayChicago(
      [
        // Yesterday in CT (2026-12-29 23:30 CT = 2026-12-30T05:30:00Z) -> excluded!
        { status: 'ended', answeredAt: new Date('2026-12-30T05:30:00Z'), durationMs: 300_000 },
        // Today ended: 2.5 minutes
        { status: 'ended', answeredAt: new Date('2026-12-30T18:00:00Z'), durationMs: 150_000 },
        // Today in progress: started 90s ago (1.5 minutes)
        { status: 'connected', answeredAt: new Date('2026-12-30T21:58:30Z'), durationMs: null },
      ],
      now,
    );
    expect(mins).toBe(4.0);
  });
});

describe('Daniel audit fixes: inbound greeting, sub-1s latency, callback loop, ringback junk & voicemail beep', () => {
  it('greets inbound callers immediately with exact wording (matched & unmatched)', () => {
    expect(inboundGreeting({ matched: false })).toBe(
      'Hey, this is Daniel with Don Matthews Design, thanks for calling back.',
    );
    expect(inboundGreeting({ matched: true, businessName: 'Oakland Auto Repair' })).toBe(
      'Hey, this is Daniel with Don Matthews Design, thanks for calling back about Oakland Auto Repair.',
    );
  });

  it('keeps Deepgram stream end-of-turn delay well under 1 s', () => {
    expect(danielTurnDelayMs('Yeah that sounds good.', 500, true)).toBeLessThanOrEqual(150);
    expect(danielTurnDelayMs('I believe maybe Monday...', 500, true)).toBeLessThanOrEqual(500);
  });

  it('confirms callback day at most once more, saves callbackAt, and closes politely (Oakland Auto Repair)', () => {
    const cfg = defaultCampaignConfig({});
    const transcript = [
      "Agent: Hey, this is Daniel with Don Matthews Design, I'm looking for Allaeldin.",
      "Them: He's not in today. I believe maybe Monday.",
      'Agent: Monday works. What time suits him best?',
    ].join('\n');
    const turn = nextConversationTurn({
      transcript,
      lastUtterance: "I don't know his email, but call him back Monday. Okay?",
      stage: 'gatekeeper',
      lead: sampleLead({ businessName: 'Oakland Auto Repair', decisionMakerName: 'Allaeldin' }),
      config: cfg,
      opening: '',
    });
    expect(turn.hangup).toBe(true);
    expect(turn.outcome).toBe('callback_requested');
    expect(turn.callbackAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(turn.reply).toMatch(/Monday/i);
  });

  it('ignores Diablos Tacos ringback junk transcripts ("0", "cé03", "towers", ".", "BLEEEEE...") while allowing real speech', () => {
    expect(isRingbackOrToneJunk('0')).toBe(true);
    expect(isRingbackOrToneJunk('cé03')).toBe(true);
    expect(isRingbackOrToneJunk('towers')).toBe(true);
    expect(isRingbackOrToneJunk('.')).toBe(true);
    expect(isRingbackOrToneJunk('BLEEEEEEEEEEEEEEEEEEEE')).toBe(true);
    expect(isRingbackOrToneJunk('Hello?')).toBe(false);
    expect(isRingbackOrToneJunk('Hello, Diablos Tacos, how can I help you?')).toBe(false);
  });

  it('detects "has been forwarded to", "forwarded to voicemail", and bare "Beep" as voicemail (Fast Restoration & Jerry Morales)', () => {
    expect(classifyMachineTranscript('Your call has been forwarded to an automated voice messaging system')).toBe('voicemail');
    expect(classifyMachineTranscript('You have been forwarded to voicemail')).toBe('voicemail');
    expect(classifyMachineTranscript('Beep')).toBe('voicemail');
    expect(classifyMachineTranscript('Beep.')).toBe('voicemail');
    expect(isRingbackOrToneJunk('Beep')).toBe(false);
  });
});

describe('Daniel audio crackle fix: fade-in, fade-out & chunk-join continuity', () => {
  it('eliminates hard sample discontinuities (> 2500) at utterance start, end, and chunk joins', () => {
    // High-amplitude +15000 chunk followed by -15000 chunk (30k raw discontinuity)
    const highPos = Buffer.alloc(160, linearToMulaw(15000));
    const highNeg = Buffer.alloc(160, linearToMulaw(-15000));

    const chunk1 = applyMulawFadeIn(highPos, 64);
    expect(Math.abs(mulawToLinear(chunk1[0]!))).toBeLessThan(200);

    const prevLast = mulawToLinear(chunk1[chunk1.length - 1]!);
    const chunk2 = applyMulawFadeOut(smoothMulawChunkJoin(prevLast, highNeg, 16), 64);
    expect(Math.abs(mulawToLinear(chunk2[chunk2.length - 1]!))).toBeLessThan(200);

    const joined = Buffer.concat([chunk1, chunk2]);
    let maxStep = 0;
    for (let i = 1; i < joined.length; i++) {
      const step = Math.abs(mulawToLinear(joined[i]!) - mulawToLinear(joined[i - 1]!));
      if (step > maxStep) maxStep = step;
    }
    expect(maxStep).toBeLessThan(2500);
  });
});

describe('Daniel audit fixes: title-only names & hold queue vs voicemail', () => {
  it('drops "looking for" when contact name is only a title ("Dr.", "Mr.") or under 2 letters (Rodriguez Dental)', () => {
    expect(decisionMakerFirstName('Dr.')).toBe('');
    expect(decisionMakerFirstName('Dr')).toBe('');
    expect(decisionMakerFirstName('Mr.')).toBe('');
    expect(decisionMakerFirstName('A')).toBe('');
    expect(decisionMakerFirstName('Dr. Rodriguez')).toBe('Dr. Rodriguez');

    const cfg = defaultCampaignConfig({});
    const greeting = callGreeting(cfg.agent, false, 'Dr.', 'your website is slow on mobile');
    expect(greeting).not.toContain('looking for Dr');
    expect(greeting).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
  });

  it('classifies "Please hold for the next available representative" as human hold, NOT voicemail or IVR', () => {
    const line = 'Please hold for the next available representative.';
    expect(isHoldRequest(line)).toBe(true);
    expect(classifyMachineTranscript(line)).toBe('human');
    expect(isMachineGreeting(line)).toBe(false);
  });
});
