import assert from 'node:assert/strict';
import {
  ALL_PARTY_CONSENT_STATES,
  CARTESIA_ARCHIE_VOICE_ID,
  CARTESIA_DANIEL_VOICE_ID,
  DEFAULT_ALLOWED_STATES,
  callerOpening,
  csvRowsToObjects,
  decideDial,
  dedupeLeadsByPhone,
  defaultCampaignConfig,
  detectDncPhrase,
  detectStage,
  mapLeadRow,
  activeOfferSpeech,
  buildCallScript,
  nextConversationTurn,
  portfolioExamples,
  leadTemplateVars,
  renderCampaignTemplate,
  parseCampaignCsv,
  CARTESIA_VOICE_PRESETS,
  stateAllowed,
  suggestColumnMapping,
  truthfulAiAnswer,
  callGreeting,
  spokenLineIsForbidden,
  stripStageDirections,
  extractWebsiteContact,
  websiteContactNote,
  buildCampaignCallLog,
  campaignCallLogBody,
  dispositionFromCall,
  CAMPAIGN_CALL_OUTCOMES,
  resolveCampaignFromNumber,
  inboundGreeting,
  DANIEL_FROM_NUMBER,
  spokenWebsiteProblem,
} from '../packages/core/src/outbound-call-campaign.ts';
import {
  applyAmdEvent,
  emptyAmdState,
  lockHuman,
  shouldLeaveVoicemail,
} from '../packages/core/src/campaign-amd.ts';
import {
  declinesEmail,
  extractSpokenEmail,
  followUpSubjectIsPersonal,
  phoneNumbersIn,
  renderFollowUpEmail,
  spellEmailForSpeech,
} from '../packages/core/src/campaign-followup-email.ts';
import { ccForFrom, normalizeResendFrom } from '../packages/core/src/resend-client.ts';
import { readFileSync } from 'node:fs';
import * as danielQaRules from '../packages/api-server/src/outbound-call-campaign-qa-rules.ts';

const csv = `business_name,industry,what_they_do,city,state,website_url,website_problem,problem_verified_on,main_phone,phone_line_type,business_email,decision_maker_name,decision_maker_title,decision_maker_direct_contact,years_in_business,google_rating,google_reviews,call_opener,sources,notes
Acme Plumbing,Plumbing,Repairs,Austin,TX,https://acme.test,404 homepage,2026-12-20,(512) 555-0101,landline,a@acme.test,Maria Chen,Owner,5125550101,12,4.6,88,Homepage is down,maps,ok
Acme Plumbing Duplicate,Plumbing,Repairs,Austin,TX,https://acme.test,404 homepage,2026-12-20,5125550101,landline,a@acme.test,Maria Chen,Owner,5125550101,12,4.6,88,Homepage is down,maps,dup
`;

const parsed = csvRowsToObjects(parseCampaignCsv(csv));
const mapping = suggestColumnMapping(parsed.headers);
assert.equal(mapping.main_phone, 'main_phone');
const leads = parsed.records.map((row) => mapLeadRow(row, mapping));
const deduped = dedupeLeadsByPhone(leads);
assert.equal(deduped.kept.length, 1);
assert.equal(deduped.duplicates.length, 1);
assert.equal(deduped.kept[0]?.phoneE164, '+15125550101');

assert.equal(CARTESIA_ARCHIE_VOICE_ID, 'ef191366-f52f-447a-a398-ed8c0f2943a1');
assert.equal(CARTESIA_DANIEL_VOICE_ID, '47c38ca4-5f35-497b-b1a3-415245fb35e1');
assert.deepEqual(CARTESIA_VOICE_PRESETS.map((preset) => preset.key), ['daniel', 'archie', 'parker', 'jameson', 'corey']);
assert.equal(CARTESIA_VOICE_PRESETS.find((preset) => preset.key === 'corey')?.voiceId, '630ed21c-2c5c-41cf-9d82-10a7fd668370');
const config = defaultCampaignConfig();
assert.equal(config.agent.voiceId, CARTESIA_DANIEL_VOICE_ID);
assert.equal(config.agent.voiceName, 'Daniel');
assert.equal(config.agent.agentId, 'RT01');
assert.equal(config.agent.spokenName, 'Daniel');
assert.equal(config.agent.callerName, 'Daniel');
assert.match(callerOpening(config.agent, false), /this is Daniel with Don Matthews Design/);
assert.equal(config.agent.sellerName, 'Don Matthews Design');
assert.equal(config.agent.callbackNumber, '(832) 307-1234');
assert.equal(config.agent.waitForHello, true);
assert.equal(config.cadence.ringTimeoutSecs, 40);
assert.equal(config.cadence.maxCallSeconds, 240);
assert.equal(config.compliance.recordingDisclosure, false);
assert.equal(config.status, undefined);
for (const state of ALL_PARTY_CONSENT_STATES) {
  assert.equal(stateAllowed(state, config.compliance.allowedStates), false, state);
  assert.equal(DEFAULT_ALLOWED_STATES.includes(state), false, state);
}
assert.equal(stateAllowed('TX', config.compliance.allowedStates), true);
assert.equal(stateAllowed('ME', config.compliance.allowedStates), false);
assert.equal(stateAllowed('CO', config.compliance.allowedStates), false);

assert.match(callerOpening(config.agent, false), /Hey, this is Daniel with Don Matthews Design/);
assert.doesNotMatch(callerOpening(config.agent, false), /Web Design|AI assistant/);
assert.doesNotMatch(callerOpening(config.agent, true), /AI assistant/);
assert.match(callerOpening(config.agent, true), /Don Matthews Design/);
assert.match(truthfulAiAnswer(config.agent), /AI assistant/);

const txLead = { ...deduped.kept[0]!, consentRecorded: false };
const ok = decideDial({
  lead: txLead,
  config,
  at: new Date('2026-12-30T16:00:00Z'),
  dncHit: false,
  attempts: 0,
  lastAttemptAt: null,
  lastAttemptLocalDay: null,
  lastAttemptLocalHour: null,
});
assert.equal(ok.ok, true, ok.reason ?? '');

const wa = decideDial({
  lead: { ...txLead, state: 'WA' },
  config,
  at: new Date('2026-12-30T16:00:00Z'),
  dncHit: false,
  attempts: 0,
  lastAttemptAt: null,
  lastAttemptLocalDay: null,
  lastAttemptLocalHour: null,
});
assert.equal(wa.ok, false);
assert.equal(wa.skipStatus, 'skipped');

const maine = decideDial({
  lead: { ...txLead, state: 'ME' },
  config,
  at: new Date('2026-12-30T16:00:00Z'),
  dncHit: false,
  attempts: 0,
  lastAttemptAt: null,
  lastAttemptLocalDay: null,
  lastAttemptLocalHour: null,
});
assert.equal(maine.ok, false);
assert.equal(maine.reason, 'skipped: state AI-disclosure law');

const mobile = decideDial({
  lead: { ...txLead, phoneLineType: 'mobile' },
  config,
  at: new Date('2026-12-30T16:00:00Z'),
  dncHit: false,
  attempts: 0,
  lastAttemptAt: null,
  lastAttemptLocalDay: null,
  lastAttemptLocalHour: null,
});
assert.equal(mobile.ok, false);

assert.equal(detectDncPhrase('please stop calling'), true);
assert.equal(detectStage('he is in a meeting'), 'gatekeeper');
const asked = nextConversationTurn({
  transcript: '',
  lastUtterance: 'Are you a real person?',
  stage: 'opening',
  lead: txLead,
  config,
  opening: callerOpening(config.agent, false),
});
assert.match(asked.reply, /AI assistant/);
assert.match(asked.reply, /looking for Maria/);
assert.equal(asked.hangup, false);
assert.doesNotMatch(callerOpening(config.agent, false), /AI/);

const duringOffer = new Date('2026-12-30T18:00:00Z');
const afterOffer = new Date('2027-01-01T08:00:00Z');
assert.match(activeOfferSpeech(config, duringOffer), /one-page site is \$500/);
assert.match(activeOfferSpeech(config, duringOffer), /care plan/);
assert.equal(activeOfferSpeech(config, afterOffer), '');
assert.match(buildCallScript(txLead, config, duringOffer).script, /looking for Maria/);
assert.match(buildCallScript(txLead, config, duringOffer).script, /one-page site is \$500/);
assert.match(buildCallScript(txLead, config, duringOffer).opening, /Don Matthews Design/);
assert.doesNotMatch(buildCallScript(txLead, config, afterOffer).script, /one-page site is \$500/);
assert.equal(
  buildCallScript({ ...txLead, decisionMakerName: '' }, config, duringOffer).opening,
  "Hey, this is Daniel with Don Matthews Design. Who up there handles everything in regards to y'all's website?",
);
assert.equal(
  callGreeting(config.agent, false, 'Maria Chen'),
  "Hey, this is Daniel with Don Matthews Design, I'm looking for Maria.",
);
const deposit = nextConversationTurn({
  transcript: '',
  lastUtterance: 'I can put down the $250 deposit',
  stage: 'interested',
  lead: txLead,
  config,
  opening: callerOpening(config.agent, false),
  at: duringOffer,
});
assert.equal(deposit.outcome, 'deposit_intent');
assert.match(deposit.reply, /Don/);

const opening = callerOpening(config.agent, false);
const helloTurn = nextConversationTurn({
  transcript: 'Them: Hello?',
  lastUtterance: 'Hello?',
  stage: 'opening',
  lead: txLead,
  config,
  opening,
});
assert.match(helloTurn.reply, /looking for Maria/);
assert.doesNotMatch(helloTurn.reply, /I noticed|attractive online presence|Thanks Maria/);
assert.equal(helloTurn.hangup, false);


for (const answer of ['Alright', 'Hello', 'Yes']) {
  const alreadyAsked = nextConversationTurn({
    transcript: "Agent: Hey, this is Daniel with Don Matthews Design, I'm looking for Maria.\nThem: " + answer,
    lastUtterance: answer,
    stage: 'opening',
    lead: txLead,
    config,
    opening,
  });
  assert.match(alreadyAsked.reply, /handles everything in regards to y'all's website/);
  assert.doesNotMatch(alreadyAsked.reply, /looking for Maria/);
}

const wrongOnce = nextConversationTurn({
  transcript: 'Them: Hello?\nAgent: Hi, is Maria Chen available?\nThem: I am not Maria Chen, you have the wrong person.',
  lastUtterance: 'I am not Maria Chen, you have the wrong person.',
  stage: 'gatekeeper',
  lead: txLead,
  config,
  opening,
});
assert.match(wrongOnce.reply, /Who up there handles everything in regards to y'all's website/);
assert.doesNotMatch(wrongOnce.reply, /I noticed|attractive online presence|Thanks Maria|social media/);
assert.equal(wrongOnce.hangup, false);

const nobodyOnline = nextConversationTurn({
  transcript: `Agent: ${wrongOnce.reply}\nThem: No, nobody handles that.`,
  lastUtterance: 'No, nobody handles that.',
  stage: 'gatekeeper',
  lead: txLead,
  config,
  opening,
});
assert.match(nobodyOnline.reply, /best time to call back/);
assert.equal(nobodyOnline.hangup, false);

const wrongTwice = nextConversationTurn({
  transcript: `Agent: ${nobodyOnline.reply}\nThem: Try tomorrow afternoon at 512-555-0199.`,
  lastUtterance: 'Try tomorrow afternoon at 512-555-0199.',
  stage: 'gatekeeper',
  lead: txLead,
  config,
  opening,
});
assert.equal(wrongTwice.hangup, true);
assert.equal(wrongTwice.outcome, 'wrong_contact');
assert.doesNotMatch(wrongTwice.reply, /I noticed|attractive online presence|Thanks Maria/);

const onlineYes = nextConversationTurn({
  transcript: `Agent: ${wrongOnce.reply}\nThem: I handle the website.`,
  lastUtterance: 'I handle the website.',
  stage: 'gatekeeper',
  lead: txLead,
  config,
  opening,
  at: duringOffer,
});
assert.match(onlineYes.reply, /What's their name|How are people finding you these days|role, or a good time/);
assert.doesNotMatch(onlineYes.reply, /I noticed/);

const confirmed = nextConversationTurn({
  transcript: 'Them: This is Maria Chen.',
  lastUtterance: 'This is Maria Chen.',
  stage: 'opening',
  lead: txLead,
  config,
  opening,
  at: duringOffer,
});
assert.match(confirmed.reply, /How are people finding you these days/);
assert.doesNotMatch(confirmed.reply, /I noticed|Thanks Maria|Web Design/);

const pitched = nextConversationTurn({
  transcript: `Agent: ${confirmed.reply}\nThem: Mostly word of mouth, and the website is a mess on a phone.`,
  lastUtterance: 'Mostly word of mouth, and the website is a mess on a phone.',
  stage: 'decision_maker',
  lead: txLead,
  config,
  opening,
  at: duringOffer,
});
assert.match(pitched.reply, /I noticed/);
assert.match(pitched.reply, /404 homepage/);
assert.doesNotMatch(pitched.reply, /Hudson County Truth|one-page site is \$500/);

const afterPain = nextConversationTurn({
  transcript: `Agent: ${confirmed.reply}\nThem: Mostly word of mouth, and the website is a mess on a phone.\nAgent: ${pitched.reply}\nThem: Yeah, people bounce.`,
  lastUtterance: 'Yeah, people bounce.',
  stage: 'decision_maker',
  lead: txLead,
  config,
  opening,
  at: duringOffer,
});
assert.match(afterPain.reply, /works on a phone/);

const afterFix = nextConversationTurn({
  transcript: `Agent: ${confirmed.reply}\nThem: Mostly word of mouth.\nAgent: ${pitched.reply}\nThem: Yeah, people bounce.\nAgent: ${afterPain.reply}\nThem: Maybe.`,
  lastUtterance: 'Maybe.',
  stage: 'decision_maker',
  lead: txLead,
  config,
  opening,
  at: duringOffer,
});
assert.match(afterFix.reply, /Hudson County Truth/);
assert.match(afterFix.reply, /Don Matthews dot <<ˈ\|l\|aɪ\|v>>/);
assert.match(afterFix.reply, /social media and overall online presence/);
assert.doesNotMatch(afterFix.reply, /donmatthews\.live|L-I-V-E|dot live\b/);

const afterWork = nextConversationTurn({
  transcript: `Agent: ${confirmed.reply}\nThem: Mostly word of mouth.\nAgent: ${pitched.reply}\nThem: Yeah.\nAgent: ${afterPain.reply}\nThem: Maybe.\nAgent: ${afterFix.reply}\nThem: Okay.`,
  lastUtterance: 'Okay.',
  stage: 'decision_maker',
  lead: txLead,
  config,
  opening,
  at: duringOffer,
});
assert.match(afterWork.reply, /one-page site is \$500/);
assert.match(afterWork.reply, /free mockup/);

const newsLead = { ...txLead, industry: 'News', whatTheyDo: 'Local newspaper', businessName: 'River City Gazette' };
assert.match(portfolioExamples(newsLead), /Hudson County Truth/);
assert.match(portfolioExamples(newsLead), /We The People News/);
assert.match(portfolioExamples({ industry: 'Nonprofit', whatTheyDo: 'Food donation', businessName: 'Helping Hands' }), /Give-A-Gallon/);
assert.match(portfolioExamples({ industry: 'Software', whatTheyDo: 'Business automation', businessName: 'Northwind' }), /BuildMyBot/);

const noRepeat = nextConversationTurn({
  transcript: `Agent: ${confirmed.reply}\nThem: Mostly word of mouth.\nAgent: ${pitched.reply}\nThem: Yeah.\nAgent: ${afterPain.reply}\nThem: Maybe.\nAgent: ${afterFix.reply}\nThem: Okay.\nAgent: ${afterWork.reply}\nThem: Okay.`,
  lastUtterance: 'Okay.',
  stage: 'decision_maker',
  lead: txLead,
  config,
  opening,
  at: duringOffer,
});
assert.doesNotMatch(noRepeat.reply, /I noticed|Hudson County Truth|one-page site is \$500/);

const ivr = nextConversationTurn({
  transcript: 'Them: Thank you for calling. Please press 1 for sales.',
  lastUtterance: 'Thank you for calling. Please press 1 for sales.',
  stage: 'opening',
  lead: txLead,
  config,
  opening,
});
assert.equal(ivr.hangup, true);
assert.equal(ivr.outcome, 'ivr');

const capped = nextConversationTurn({
  transcript: 'Them: Hello?',
  lastUtterance: 'Hello?',
  stage: 'opening',
  lead: txLead,
  config,
  opening,
  elapsedMs: 240_000,
});
assert.equal(capped.hangup, true);
assert.equal(capped.outcome, 'max_duration');

const voicemail = renderCampaignTemplate(config.agent.voicemailTemplate, leadTemplateVars(txLead, config.agent, opening));
assert.match(voicemail, /Hey, it's Daniel with Don Matthews Design/);
assert.match(voicemail, /\(832\) 307-1234/);
assert.doesNotMatch(voicemail, /646-0065/);
assert.doesNotMatch(voicemail, /Web Design/);

const spoken = [
  callGreeting(config.agent, false, 'Maria Chen'),
  callGreeting(config.agent, false, ''),
  helloTurn.reply,
  wrongOnce.reply,
  asked.reply,
  buildCallScript(txLead, config, duringOffer).opening,
  buildCallScript({ ...txLead, decisionMakerName: '' }, config, duringOffer).opening,
];
for (const line of spoken) {
  assert.equal(spokenLineIsForbidden(line), false, line);
  assert.doesNotMatch(line, /is the owner there|is the owner available|looking for the owner|is Maria available|is Maria around/i);
}
assert.doesNotMatch(callGreeting(config.agent, false, ''), /social media/);
assert.equal(stripStageDirections('Hello [pause, wait for them] there [stop and listen]'), 'Hello there');
assert.equal(extractWebsiteContact('Talk to Sarah, she is the office manager')?.name, 'Sarah');
assert.match(websiteContactNote('Sarah', 'office manager', new Date('2026-12-30T18:00:00Z')), /Website contact: Sarah \(office manager\), captured on call 2026-12-30/);

const namedGone = nextConversationTurn({
  transcript: "Them: Hello?\nAgent: Hey, this is Daniel with Don Matthews Design, I'm looking for Maria.\nThem: She's not here.",
  lastUtterance: "She's not here.",
  stage: 'gatekeeper',
  lead: txLead,
  config,
  opening: callGreeting(config.agent, false, 'Maria Chen'),
});
assert.equal(namedGone.reply, "Who up there handles everything in regards to y'all's website?");

const captured = nextConversationTurn({
  transcript: `Agent: ${namedGone.reply}\nThem: Talk to Sarah, she is the office manager.`,
  lastUtterance: 'Talk to Sarah, she is the office manager.',
  stage: 'gatekeeper',
  lead: txLead,
  config,
  opening: callGreeting(config.agent, false, 'Maria Chen'),
});
assert.equal(captured.websiteContact?.name, 'Sarah');

const started = new Date('2026-12-30T16:00:00Z');
for (const outcome of CAMPAIGN_CALL_OUTCOMES) {
  const answered = !['no_answer', 'busy', 'failed', 'rejected'].includes(outcome);
  const log = buildCampaignCallLog({
    sessionId: `sess-${outcome}`,
    leadId: 'lead-1',
    contactId: 'contact-1',
    campaignId: 'camp-1',
    rep: 'RT01',
    spokenName: 'Daniel',
    testCall: outcome === 'connected',
    toNumber: '+15125550101',
    startedAt: started,
    answeredAt: answered ? new Date(started.getTime() + 12_000) : null,
    endedAt: new Date(started.getTime() + 40_000),
    outcome: outcome === 'connected' ? null : outcome,
    hangupCause: outcome === 'busy' ? 'user_busy' : outcome === 'rejected' ? 'call_rejected' : outcome === 'failed' ? 'failed' : outcome === 'no_answer' ? 'timeout' : 'normal_clearing',
    transcript: outcome === 'voicemail' ? 'Agent: Hey, it\'s Daniel with Don Matthews Design.' : 'Them: Hello?',
    recordingUrl: answered ? 'https://recordings.example/call.mp3' : null,
    websiteContactName: outcome === 'connected' ? 'Sarah' : null,
    websiteContactRole: outcome === 'connected' ? 'office manager' : null,
    callbackAt: outcome === 'connected' ? 'tomorrow afternoon' : null,
    failed: outcome === 'failed',
  }, true);
  assert.equal(log.outcome, outcome, outcome);
  assert.equal(log.leadId, 'lead-1');
  assert.equal(log.contactId, 'contact-1');
  assert.equal(log.rep, 'RT01');
  assert.ok(log.summary);
  assert.match(campaignCallLogBody(log), /Transcript:/);
  if (answered) assert.equal(log.ringMs, 12_000);
}
assert.equal(dispositionFromCall({ hangupCause: 'user_busy', answered: false }), 'busy');
assert.equal(dispositionFromCall({ failed: true }), 'failed');
const dialLog = buildCampaignCallLog({
  sessionId: 'sess-dial',
  leadId: 'lead-1',
  contactId: 'contact-1',
  campaignId: 'camp-1',
  rep: 'RT01',
  spokenName: 'Daniel',
  testCall: true,
  toNumber: '+15125550101',
  startedAt: started,
}, false);
assert.equal(dialLog.finalized, false);
assert.equal(dialLog.testCall, true);

const dialer = readFileSync(new URL('../packages/api-server/src/outbound-call-campaign-dialer.ts', import.meta.url), 'utf8');
assert.match(dialer, /logCampaignCallStart/);
assert.match(dialer, /logCampaignCallFinal/);
assert.match(dialer, /reconcileOutboundCampaignCalls/);
assert.match(dialer, /saveWebsiteContact/);
assert.match(dialer, /sendCampaignFollowUp/);

const rendered = renderFollowUpEmail({
  firstName: 'Maria Chen',
  websiteUrl: 'https://acme.test',
  businessName: 'Acme Plumbing',
  websiteProblem: 'the homepage returns a 404',
  settings: { postalAddress: '', signaturePhone: '(832) 307-1234' },
});
assert.equal(rendered.from, 'Daniel <daniel@donmatthews.live>');
assert.equal(rendered.replyTo, 'wtpjournalism@gmail.com');
assert.equal(rendered.subject, 'Following up on our call');
assert.equal(followUpSubjectIsPersonal(rendered.subject), true);
assert.match(rendered.text, /https:\/\/donmatthews\.live/);
assert.match(rendered.text, /just reply here/);
assert.match(rendered.text, /Thanks,\nDaniel\n\(832\) 307-1234/);
assert.doesNotMatch(rendered.text, /646-0065|Don Matthews Design|\(346\)|\$|offer|List-Unsubscribe/i);
assert.deepEqual(phoneNumbersIn(rendered.text), ['(832) 307-1234']);
assert.doesNotMatch(rendered.text, /<html|<img|button/i);
assert.equal(defaultCampaignConfig().followUp.signaturePhone, '(832) 307-1234');
const withPhone = renderFollowUpEmail({
  firstName: 'Maria',
  websiteUrl: 'https://acme.test',
  businessName: 'Acme Plumbing',
  websiteProblem: 'the homepage returns a 404',
  settings: { postalAddress: '', signaturePhone: '(832) 307-9999' },
});
assert.deepEqual(phoneNumbersIn(withPhone.text), ['(832) 307-9999']);
assert.doesNotMatch(withPhone.text, /646-0065|\(832\) 307-1234/);
const withAddress = renderFollowUpEmail({
  firstName: 'Maria',
  businessName: 'Acme Plumbing',
  websiteProblem: 'the homepage returns a 404',
  settings: { postalAddress: 'Don Matthews Design, Houston, TX', signaturePhone: '' },
});
assert.match(withAddress.text, /Don Matthews Design, Houston, TX/);
assert.equal(extractSpokenEmail('sarah at acme dot com'), 'sarah@acme.com');
assert.match(spellEmailForSpeech('sarah@acme.com'), /at/);
assert.equal(declinesEmail('I would rather not give an email'), true);

assert.equal(normalizeResendFrom('Daniel with Don Matthews Design <daniel@donmatthews.live>'), 'Daniel <daniel@donmatthews.live>');
assert.deepEqual(ccForFrom('Daniel <daniel@donmatthews.live>'), ['don@donmatthews.live']);
assert.deepEqual(ccForFrom('BuildMyBot Sales <sales@buildmybot.app>'), []);
assert.equal(ccForFrom('Daniel <daniel@donmatthews.live>', [], { APEX_DONMATTHEWS_CC_EMAIL: 'owner@example.com' })[0], 'owner@example.com');

const afterClose = nextConversationTurn({
  transcript: `Agent: ${confirmed.reply}\nThem: Mostly word of mouth.\nAgent: ${pitched.reply}\nThem: Yeah.\nAgent: ${afterPain.reply}\nThem: Maybe.\nAgent: ${afterFix.reply}\nThem: Okay.\nAgent: ${afterWork.reply}\nThem: Sure.`,
  lastUtterance: 'Sure.',
  stage: 'decision_maker',
  lead: txLead,
  config,
  opening,
  at: duringOffer,
});
assert.match(afterClose.reply, /still the best email/);
assert.doesNotMatch(afterClose.reply, /646-0065/);

const readback = nextConversationTurn({
  transcript: `Agent: ${afterClose.reply}\nThem: sarah at acme dot com`,
  lastUtterance: 'sarah at acme dot com',
  stage: 'decision_maker',
  lead: txLead,
  config,
  opening,
});
assert.equal(readback.capturedEmail, 'sarah@acme.com');
assert.match(readback.reply, /Did I get that right/);

const declined = nextConversationTurn({
  transcript: `Agent: ${afterClose.reply}\nThem: I'd rather not give an email.`,
  lastUtterance: "I'd rather not give an email.",
  stage: 'decision_maker',
  lead: txLead,
  config,
  opening,
});
assert.equal(declined.emailDeclined, true);

const followupSender = readFileSync(new URL('../packages/api-server/src/outbound-call-campaign-followup.ts', import.meta.url), 'utf8');
assert.match(followupSender, /RESEND_DONMATTHEWS_API_KEY/);
assert.doesNotMatch(followupSender, /RESEND_API_KEY/);
assert.match(followupSender, /email sender not configured/);
assert.doesNotMatch(followupSender, /List-Unsubscribe/);

assert.equal(resolveCampaignFromNumber(config.agent), '+18323071234');
assert.equal(resolveCampaignFromNumber({ ...config.agent, fromNumber: '', reps: [] }), '+18323071234');
assert.equal(DANIEL_FROM_NUMBER, '+18323071234');
const dialerSource = readFileSync(new URL('../packages/api-server/src/outbound-call-campaign-dialer.ts', import.meta.url), 'utf8');
assert.match(dialerSource, /resolveCampaignFromNumber\(config\.agent\)/);
assert.doesNotMatch(dialerSource, /APEX_FRONT_DESK_NUMBER|TELNYX_FROM_NUMBER/);
assert.match(dialerSource, /from,/);
assert.match(dialerSource, /answering_machine_detection: 'premium'/);
assert.equal(resolveCampaignFromNumber({ ...config.agent, fromNumber: '+18329757665', reps: [] }), null);
assert.equal(resolveCampaignFromNumber({ ...config.agent, fromNumber: '+13466461352', reps: [] }), null);
assert.equal(resolveCampaignFromNumber({ ...config.agent, fromNumber: '+12813065750', reps: [] }), null);
assert.equal(resolveCampaignFromNumber({ ...config.agent, fromNumber: '+13466460065', reps: [] }), null);
assert.match(voicemail, /noticed 404 homepage/);
assert.equal(spokenWebsiteProblem('Homepage returns a 404.'), 'homepage returns a 404');

let amd = emptyAmdState();
amd = applyAmdEvent(amd, 'call.machine.detection.ended', { result: 'not_sure' });
assert.equal(shouldLeaveVoicemail(amd), false);
amd = applyAmdEvent(emptyAmdState(), 'call.machine.detection.ended', { result: 'machine' });
assert.equal(shouldLeaveVoicemail(amd), false);
amd = applyAmdEvent(amd, 'call.machine.greeting.ended', { result: 'beep_detected' });
assert.equal(shouldLeaveVoicemail(amd), true);
amd = lockHuman(amd);
assert.equal(shouldLeaveVoicemail(amd), false);
const helloHuman = nextConversationTurn({
  transcript: 'Them: Hello?',
  lastUtterance: 'Hello?',
  stage: 'opening',
  lead: txLead,
  config,
  opening,
});
assert.doesNotMatch(helloHuman.reply, /taking a look|call back/i);

assert.match(inboundGreeting({ matched: true, businessName: 'Acme Plumbing', websiteProblem: 'the homepage returns a 404' }), /thanks for calling back/);
assert.match(inboundGreeting({ matched: false }), /Don Matthews Design/);
assert.match(dialerSource, /call.initiated/);
assert.match(dialerSource, /actions\/answer/);
const upgrade = readFileSync(new URL('../packages/api-server/src/websocket-upgrade.ts', import.meta.url), 'utf8');
assert.match(upgrade, /\/api\/outbound-campaigns\/media/);
const frontDesk = readFileSync(new URL('../packages/api-server/src/routes/telnyx-webhook.ts', import.meta.url), 'utf8');
assert.match(frontDesk, /\+18323071234/);
assert.match(frontDesk, /handleCampaignWebhook/);

// Automatic Daniel QA: migration registration, call hooks, and operator access.
{
  const readSource = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const migration = readSource('lib/db/drizzle/20261230_outbound_call_qa.sql');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS outbound_call_qa /);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS outbound_call_qa_lessons /);
  assert.match(migration, /outbound_call_qa_session_uidx/);
  assert.match(readSource('lib/db/src/crm-migration.ts'), /20261230_outbound_call_qa\.sql/);
  assert.match(dialerSource, /queuePostCallQa\(ended \?\? session\)/);
  assert.match(dialerSource, /await waitForCampaignQa\(campaign\.id\)/);
  assert.match(dialerSource, /coachAfterTurn\(state, fresh, reply,/);
  assert.match(dialerSource, /campaignId: fresh\.campaignId/);
  const routes = readSource('packages/api-server/src/routes/outbound-call-campaigns.ts');
  const protectedRouter = routes.slice(routes.indexOf('export function createOutboundCampaignRouter'));
  assert.match(protectedRouter, /router\.get\('\/:id\/qa'/);
  assert.doesNotMatch(routes.slice(0, routes.indexOf('export function createOutboundCampaignRouter')), /\/:id\/qa/);
  const qa = danielQaRules;
  assert.equal(qa.sanitizeQaLesson('Mention that the website costs $250.'), null);
  assert.equal(qa.sanitizeQaLesson('Recommend a discount of twenty dollars.'), null);
  const safeLesson = 'If they say the person is unavailable, ask who handles the website.';
  assert.equal(qa.sanitizeQaLesson(safeLesson), safeLesson);
  assert.equal(qa.isQaVoicemail({ voicemailLeft: true }), true);
  assert.equal(qa.isQaVoicemail({ outcome: 'interested' }), false);
}

console.log('verify-outbound-call-campaigns: ok');
