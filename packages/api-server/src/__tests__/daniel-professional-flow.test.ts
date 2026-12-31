import { describe, expect, it } from 'vitest';
import {
  callGreeting, defaultCampaignConfig, extractWebsiteContact, nextConversationTurn,
  professionalScriptedTurn, enforceProfessionalReply, conversationFacts,
  DANIEL_VALUE_LINE, WEBSITE_HANDLER_ASK, type CallStage, type ParsedLeadRow,
} from '@workspace/core';
import { buildBrainMessages } from '../outbound-call-campaign-brain.js';
import { silenceCheckMs } from '../outbound-call-campaign-appointment.js';

const cfg = defaultCampaignConfig({});
const lead = {
  businessName: 'Wild West Tax Services', industry: '', whatTheyDo: '', city: 'Houston', state: 'TX',
  websiteUrl: '', websiteProblem: "HTTP 404 'Not Found'; HTTPS serves a certificate for *.bluehost.com (hostname mismatch).",
  problemVerifiedOn: '', mainPhone: '', phoneE164: null, phoneLineType: '', businessEmail: '',
  decisionMakerName: 'Joelene', decisionMakerTitle: '', decisionMakerDirectContact: '', yearsInBusiness: '',
  googleRating: '', googleReviews: '', callOpener: '', sources: '', notes: '', consentRecorded: false,
} as ParsedLeadRow;

function conversation() {
  const opening = callGreeting(cfg.agent, false, lead.decisionMakerName, lead.websiteProblem);
  let transcript = 'Agent: ' + opening;
  let stage: CallStage = 'opening';
  return {
    opening,
    say(text: string, generated?: string, coaching: string[] = []) {
      transcript += '\nThem: ' + text;
      const ctx = { transcript, lastUtterance: text, websiteProblem: lead.websiteProblem, coaching };
      const turn = professionalScriptedTurn(nextConversationTurn({ transcript, lastUtterance: text, stage, lead, config: cfg, opening }), ctx);
      const reply = turn.hangup || turn.stage === 'dnc' ? turn.reply : enforceProfessionalReply(generated ?? turn.reply, ctx);
      stage = turn.stage;
      transcript += '\nAgent: ' + reply;
      return { ...turn, reply };
    },
    facts() { return conversationFacts({ transcript, lastUtterance: '' }); },
  };
}

describe('Daniel professional call flow', () => {
  it('uses the requested opener and waits for an answer before explaining the actual website issue', () => {
    const c = conversation();
    expect(c.opening).toBe("Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?");
    const r = c.say("It's going pretty well.", 'Who is available today?');
    expect(r.reply).toContain('Glad to hear it.');
    expect(r.reply).toContain("The reason I'm calling is I saw your website and noticed");
    expect(r.reply).toContain('security warning');
    expect(r.reply).toContain(DANIEL_VALUE_LINE);
    expect(DANIEL_VALUE_LINE).toBe("We specialize in helping businesses have a professional, beautiful website that really grabs their customers' attention, strengthens their brand, and keeps up their social presence.");
    expect(r.reply.match(/\?/g)).toHaveLength(1);
  });

  it('remembers that the caller handles the website and never asks again', () => {
    const c = conversation();
    c.say('Pretty good, thanks.');
    const r = c.say('I do.');
    expect(r.stage).toBe('decision_maker');
    expect(c.facts().decisionMaker).toBe(true);
    for (const next of [r, c.say('What do you want?', 'Who handles your website?'), c.say('The internet.', WEBSITE_HANDLER_ASK)]) {
      expect(next.reply).not.toMatch(/who (?:handles|is responsible|up there)|y['’]all/i);
      expect((next.reply.match(/\?/g) ?? []).length).toBeLessThanOrEqual(1);
    }
  });

  it('keeps a referred contact name after filler and asks for a callback time', () => {
    const c = conversation();
    c.say('Fine.');
    const text = "It's actually actually actually... We hired a guy last week. His name is Jack Meehaw.";
    expect(extractWebsiteContact(text)?.name).toBe('Jack Meehaw');
    const r = c.say(text, "Sorry, I didn't catch that. Who should I ask for?");
    expect(r.reply).toContain('Jack Meehaw');
    expect(r.reply).toMatch(/When would be a good time to call Jack Meehaw\?/);
    expect(r.websiteContact?.name).toBe('Jack Meehaw');
    const end = c.say('Tomorrow at 2 PM.');
    expect(end.hangup).toBe(true);
    expect(end.outcome).toBe('callback_requested');
  });

  it('applies live coaching to the next reply even when the generated reply ignores it', () => {
    const transcript = "Agent: Thank you for taking my call.\nThem: Okay, go on.";
    const coaching = ['Stop asking who handles the website; move forward with explaining our website services.'];
    const reply = enforceProfessionalReply('Who is responsible for your website?', {
      transcript, lastUtterance: 'Okay, go on.', websiteProblem: lead.websiteProblem, coaching,
    });
    expect(reply).not.toMatch(/who is responsible|who handles/i);
    const msgs = buildBrainMessages({
      transcript, lastUtterance: 'Okay, go on.',
      lead: { businessName: lead.businessName }, scriptedReply: 'Thank you.', liveCoaching: coaching,
    });
    expect(msgs[0]!.content).toContain(coaching[0]);
    expect(msgs[0]!.content.trim().endsWith('- ' + coaching[0])).toBe(true);
  });

  it('responds when the caller asks Daniel to reintroduce himself', () => {
    const c = conversation();
    const r = c.say('Your name is Daniel. Start over and introduce yourself.');
    expect(r.reply).toContain('my name is Daniel, calling on behalf of Don Matthews Design');
    expect(r.reply.match(/\?/g)).toHaveLength(1);
  });

  it('preserves do-not-call requests and enforces minimum silence', () => {
    const c = conversation();
    const r = c.say('Stop calling me.');
    expect(r.stage).toBe('dnc');
    expect(r.hangup).toBe(true);
    expect(silenceCheckMs({ OUTBOUND_SILENCE_CHECK_MS: '1000' })).toBeGreaterThanOrEqual(4000);
    expect(WEBSITE_HANDLER_ASK).toBe('Who is responsible for your website?');
  });

  it('never speaks raw audit text on fallbacks or replies', () => {
    const raw = "Makes sense. I noticed HTTP 404 'Not Found'; HTTPS serves a certificate for *.bluehost.com (hostname mismatch).. Has that been turning customers away?";
    const cleaned = enforceProfessionalReply(raw, {
      transcript: 'Agent: Thank you for taking my call.\nThem: Go ahead.',
      lastUtterance: 'Go ahead.',
      websiteProblem: lead.websiteProblem,
    });
    expect(cleaned).not.toMatch(/HTTP 404|bluehost|hostname mismatch|certificate/i);
    expect(cleaned).toMatch(/security warning|website/i);
  });

  it('answers price questions directly from the approved offer even on fallback', () => {
    const c = conversation();
    c.say('Doing well.');
    c.say("It's me.");
    const r = c.say('How much?');
    expect(r.reply).toContain('$500');
    expect(r.reply).toContain('$150');
    expect(r.reply.match(/\?/g)).toHaveLength(1);
    const enforced = enforceProfessionalReply('Would you like a free mockup of a new website?', {
      transcript: "Agent: Thank you. Would you be open to seeing what that would look like for your business?\nThem: How much?",
      lastUtterance: 'How much?',
      websiteProblem: lead.websiteProblem,
    });
    expect(enforced).toContain('$500');
    expect(enforced).not.toMatch(/free mockup/i);
  });

  it('never repeats an email or overview offer and applies tone coaching', () => {
    const transcript = [
      "Agent: Hey, my name is Daniel, calling on behalf of Don Matthews Design. How's your day going?",
      "Them: Fine.",
      "Agent: I understand. May I email you a quick overview you can review at your convenience?",
      "Them: This is a problem.",
    ].join('\n');
    const reply = enforceProfessionalReply(
      'I hear you. May I send you a brief overview you can look at when you have a moment?',
      {
        transcript,
        lastUtterance: 'This is a problem.',
        websiteProblem: lead.websiteProblem,
        coaching: ['Apologize for the abrupt tone and shift to a professional, concise response.'],
      },
    );
    expect(reply).not.toMatch(/brief overview|quick overview|email you/i);
    expect(reply).toMatch(/apologize|sorry/i);
  });
});
