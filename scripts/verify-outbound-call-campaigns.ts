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
} from '../packages/core/src/outbound-call-campaign.ts';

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
assert.equal(config.agent.callbackNumber, '(346) 646-0065');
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
assert.match(asked.reply, /looking for Maria Chen/);
assert.equal(asked.hangup, false);
assert.doesNotMatch(callerOpening(config.agent, false), /AI/);

const duringOffer = new Date('2026-12-30T18:00:00Z');
const afterOffer = new Date('2027-01-01T08:00:00Z');
assert.match(activeOfferSpeech(config, duringOffer), /one-page site is \$500/);
assert.match(activeOfferSpeech(config, duringOffer), /care plan/);
assert.equal(activeOfferSpeech(config, afterOffer), '');
assert.match(buildCallScript(txLead, config, duringOffer).script, /looking for Maria Chen/);
assert.match(buildCallScript(txLead, config, duringOffer).script, /one-page site is \$500/);
assert.match(buildCallScript(txLead, config, duringOffer).opening, /Don Matthews Design/);
assert.doesNotMatch(buildCallScript(txLead, config, afterOffer).script, /one-page site is \$500/);
assert.match(buildCallScript({ ...txLead, decisionMakerName: null }, config, duringOffer).opening, /owner or manager/);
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
assert.match(helloTurn.reply, /looking for Maria Chen/);
assert.doesNotMatch(helloTurn.reply, /I noticed|attractive online presence|Thanks Maria/);
assert.equal(helloTurn.hangup, false);

const wrongOnce = nextConversationTurn({
  transcript: 'Them: Hello?\nAgent: Hi, is Maria Chen available?\nThem: I am not Maria Chen, you have the wrong person.',
  lastUtterance: 'I am not Maria Chen, you have the wrong person.',
  stage: 'gatekeeper',
  lead: txLead,
  config,
  opening,
});
assert.match(wrongOnce.reply, /online presence/);
assert.doesNotMatch(wrongOnce.reply, /I noticed|attractive online presence|Thanks Maria/);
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
assert.match(onlineYes.reply, /How are people finding you these days/);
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
assert.match(pitched.reply, /bounce/);
assert.match(pitched.reply, /Hudson County Truth/);
assert.match(pitched.reply, /Don Matthews dot <<ˈ\|l\|aɪ\|v>>/);
assert.match(pitched.reply, /one-page site is \$500/);
assert.match(pitched.reply, /free mockup/);
assert.doesNotMatch(pitched.reply, /donmatthews\.live|L-I-V-E|dot live\b/);

const newsLead = { ...txLead, industry: 'News', whatTheyDo: 'Local newspaper', businessName: 'River City Gazette' };
assert.match(portfolioExamples(newsLead), /Hudson County Truth/);
assert.match(portfolioExamples(newsLead), /We The People News/);
assert.match(portfolioExamples({ industry: 'Nonprofit', whatTheyDo: 'Food donation', businessName: 'Helping Hands' }), /Give-A-Gallon/);
assert.match(portfolioExamples({ industry: 'Software', whatTheyDo: 'Business automation', businessName: 'Northwind' }), /BuildMyBot/);

const noRepeat = nextConversationTurn({
  transcript: `Agent: ${pitched.reply}\nThem: Okay.`,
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
assert.match(voicemail, /\(346\) 646-0065/);
assert.doesNotMatch(voicemail, /Web Design/);

console.log('verify-outbound-call-campaigns: ok');
