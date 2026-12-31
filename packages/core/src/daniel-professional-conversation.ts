import { isHoldRequest } from './outbound-call-campaign-helpers.js';
import { asksIfHumanOrAi } from './outbound-call-campaign.js';
// Deterministic conversational rules applied to both generated and fallback Daniel replies.
import type { ConversationTurn } from './outbound-call-campaign.js';
import { parseProposedCallbackTime, plainEnglishWebsiteProblem } from './outbound-call-campaign-helpers.js';

export interface ProfessionalContext {
  transcript: string;
  lastUtterance: string;
  websiteProblem?: string | null;
  spokenName?: string | null;
  sellerName?: string | null;
  coaching?: string[];
  offerSpeech?: string | null;
  isInbound?: boolean;
  leadTimeZone?: string | null;
}

const STOP = new Set(('the a an our your my me us him her them website site owner manager boss yes yeah yep yup no nope nah okay ok alright sure right i we they he she it this that these those who what where when why how which nobody someone anyone somebody anybody everyone none nothing so well um uh ah oh hm actually just not only also too really maybe call over at in on of to for with from by about up down out off here there please thanks thank sorry hold wait good great fine busy later today tomorrow now then still already and or but if because like is are was were be been do does did can could would should will dont dont im its thats hes shes theyre dont unknown internet happened last week yesterday new guy person company his her their hers gets got handles handling handle takes take care manages runs working works works usually sometimes also right now first second').split(/\s+/));

const title = (s: string) => s.split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
const norm = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9'\s?]/g, ' ').replace(/\s+/g, ' ').trim();

function candidateName(raw: string | undefined): string | null {
  if (!raw) return null;
  const out: string[] = [];
  for (const token of raw.trim().split(/\s+/)) {
    const w = token.replace(/[^A-Za-z'’-]/g, '').replace(/['’]s$/i, '');
    const key = w.toLowerCase().replace(/[^a-z]/g, '');
    if (key.length < 2 || STOP.has(key)) break;
    out.push(w);
    if (out.length === 3 || /[.,!?;]$/.test(token)) break;
  }
  return out.length ? title(out.join(' ')) : null;
}

export function asksWhoHandlesWebsite(text: string): boolean {
  const questions = text.match(/[^.!?]*\?/g) ?? [];
  return questions.some((q) => {
    if (/\bwho should i ask for\b|\b(?:what(?:['’]s| is)) (?:their|his|her) name\b/i.test(q)) return false;
    return ( /\bwho(?:m)?(?:['’]s| is| would| should)?\b.*\b(handles?|handling|manages?|responsible|in charge|takes care|decisions?|website|web site|site|right person|talk to|speak (?:to|with))\b/i.test(q)
    || /\b(are you|is .{1,35})\s+(?:the one who|the person who|responsible|in charge|handles?|the right person)\b/i.test(q)
    || /\bdo you (?:handle|manage|run|take care of)\b.*\b(web ?site|site)\b/i.test(q)
    || /\bwho up there\b/i.test(q)
    );
  });
}

function asksContactName(text: string): boolean {
  return /\b(?:what(?:['’]s| is)|may i (?:have|get)|can i (?:have|get))\s+(?:their|his|her|that person['’]s|the (?:owner|manager|contact)['’]s)\s+name\b|\bwho should i ask for\b|\b(?:their|his|her) name\b[^?]*\?|\bwhat is the name of\b/i.test(text);
}

export function explicitThirdPartyName(text: string): string | null {
  const patterns = [
    /\b(?:his|her|their|the (?:owner|manager|developer|designer|webmaster)(?:['’]s)?)\s+name\s*(?:is|['’]s|:|=)\s+([A-Za-z][A-Za-z'’-]*(?:\s+[A-Za-z][A-Za-z'’-]*){0,2})/gi,
    /\b(?:his|her|their)\s+name['’]s\s+([A-Za-z][A-Za-z'’-]*(?:\s+[A-Za-z][A-Za-z'’-]*){0,2})/gi,
    /\b(?:named|called|goes by)\s+([A-Za-z][A-Za-z'’-]*(?:\s+[A-Za-z][A-Za-z'’-]*){0,2})/gi,
    /\b(?:talk to|speak (?:to|with)|ask for|contact)\s+([A-Z][A-Za-z'’-]*(?:\s+[A-Z][A-Za-z'’-]*){0,2})/g,
    /\b([A-Z][A-Za-z'’-]*(?:\s+[A-Z][A-Za-z'’-]*)?)\s+(?:handles|manages|runs|takes care of|is in charge of)\s+(?:our|the|my|that|it|website|web\w*|site|online)\b/g,
    /\b(?:hired|hiring|using|use)\s+(?:a\s+)?(?:(?:guy|person|developer|designer|man|woman|lady)\s+)?([A-Z][A-Za-z'’-]*(?:\s+[A-Z][A-Za-z'’-]*)?)\b/g,
    /\b([A-Za-z][A-Za-z'’-]*(?:\s+[A-Z][A-Za-z'’-]*)?)\s+(?:handles|manages|runs|takes care of)\s+(?:our|the|my|that|it|website|web\w*|site|online)\b/gi,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      // "My name is" and "your name is" are not referrals.
      const n = candidateName(m[1]);
      if (n && !/^(Daniel|Don)$/i.test(n)) return n;
    }
  }
  return null;
}

function selfHandles(text: string, previousAgent: string): boolean {
  const t = text.replace(/[’]/g, "'").trim();
  if (/\b(i do not|i don't|i dont|not me|i no longer|isn't me|is not me)\b/i.test(t)) return false;
  if (/\b(i handle|i manage|i run|i take care of|i'm in charge of|i am in charge of|i'm responsible for|i am responsible for)\s+(?:(?:all|of|our|the|my|that|this|it)\s+)*(?:web ?site|site|online presence|it|that)\b/i.test(t)) return true;
  if (!asksWhoHandlesWebsite(previousAgent) && !asksContactName(previousAgent)) return false;
  return /^(?:(?:yes|yeah|yep|yup|well|actually|sure|oh)[,\s]+)*(?:i do|i did|me|myself|that's me|that is me|that would be me|it's me|you're talking to (?:him|her|me)|i'm the owner|i am the owner|speaking)\b/i.test(t)
    || (/\b(are you|do you)\b/i.test(previousAgent) && /^(?:yes|yeah|yep|yup|correct|absolutely|sure)\b/i.test(t));
}

export interface ConversationFacts {
  decisionMaker: boolean;
  contactName: string | null;
  newDecisionMaker: boolean;
  newContact: boolean;
  agentLines: string[];
}

export function conversationFacts(ctx: ProfessionalContext): ConversationFacts {
  let lines = ctx.transcript.split('\n').map(l => l.trim()).filter(Boolean);
  const last = ctx.lastUtterance.trim();
  // The caller transcript usually already ends with the current utterance.
  const tail: string[] = [];
  for (let i = lines.length - 1; i >= 0 && /^Them:/i.test(lines[i]!); i--) tail.unshift(lines[i]!.replace(/^Them:\s*/i, ''));
  const tailText = norm(tail.join(' '));
  if (last && !tailText.endsWith(norm(last))) lines = [...lines, 'Them: ' + last];

  let decisionMaker = false;
  let contactName: string | null = null;
  let previousAgent = '';
  let lastAgentIndex = -1;
  lines.forEach((l, i) => { if (/^Agent:/i.test(l)) lastAgentIndex = i; });
  let newDecisionMaker = false;
  let newContact = false;

  lines.forEach((line, i) => {
    if (/^Agent:/i.test(line)) {
      const a = line.replace(/^Agent:\s*/i, '');
      // A silence check does not replace the question the caller is answering.
      if (!/^(?:hello,?\s*)?(?:are you |you )?still there\??$/i.test(a.trim())) previousAgent = a;
      return;
    }
    if (!/^Them:/i.test(line)) return;
    const t = line.replace(/^Them:\s*/i, '');
    if (selfHandles(t, previousAgent)) {
      decisionMaker = true;
      contactName = null;
      if (i > lastAgentIndex) newDecisionMaker = true;
      return;
    }
    let n = explicitThirdPartyName(t);
    if (!n && (asksWhoHandlesWebsite(previousAgent) || asksContactName(previousAgent))) {
      const plain = t.trim().replace(/^(?:it['’]?s|it is|that['’]?s|that is|that would be|he['’]?s|he is|she['’]?s|she is|try)\s+/i, '').replace(/[.!]+$/, '');
      if (/^[A-Za-z][a-zA-Z'’-]*(?:\s+[A-Za-z][a-zA-Z'’-]*){0,2}$/.test(plain)) n = candidateName(plain);
      else if (asksContactName(previousAgent) && /^[a-z]+(?:\s+[a-z]+)?$/.test(plain)) n = candidateName(plain);
    }
    if (n) {
      contactName = n;
      decisionMaker = false;
      if (i > lastAgentIndex) {
        newContact = true;
        newDecisionMaker = false;
      }
    }
  });
  return {
    decisionMaker, contactName, newDecisionMaker, newContact,
    agentLines: lines.filter(l => /^Agent:/i.test(l)).map(l => l.replace(/^Agent:\s*/i, '')),
  };
}

/** True when the caller just answered "Who is responsible for your website?" with a short direct name. */
export function answeredWebsiteHandlerQuestion(transcript: string, lastUtterance = ''): boolean {
  let prev = '';
  for (const line of (transcript || '').split('\n')) {
    if (/^Agent:/i.test(line)) {
      const a = line.replace(/^Agent:\s*/i, '').trim();
      if (!/^(?:hello,?\s*)?(?:are you |you )?still there\??$/i.test(a)) prev = a;
    }
  }
  if (!asksWhoHandlesWebsite(prev)) return false;
  const words = lastUtterance.trim().split(/\s+/).filter(Boolean);
  return words.length >= 1 && words.length <= 5 && !/\b(?:his|her|their) name is\b|\bhired\b|\bnamed\b/i.test(lastUtterance);
}

function handlerPitchReply(name: string, lines: string[]): string {
  if (!repeatsQuestion(DANIEL_PITCH_QUESTION, lines)) return `Got it, ${name} handles the website. ${DANIEL_PITCH_QUESTION}`;
  return `Thank you for letting me know ${name} is the right person. Would you like me to send you some information about our website services?`;
}

export const DANIEL_VALUE_LINE = "We specialize in helping businesses have a professional, beautiful website that really grabs their customers' attention, strengthens their brand, and keeps up their social presence.";
export const DANIEL_PITCH_QUESTION = 'Would you be open to seeing what that would look like for your business?';

export function professionalPitch(problem?: string | null, decisionMaker = false): string {
  const plain = problem?.trim() ? plainEnglishWebsiteProblem(problem) : '';
  let reason = "The reason I'm calling is that I wanted to talk with you about your website.";
  if (plain && plain !== 'an issue on your website') {
    reason = "The reason I'm calling is I saw your website and noticed " + (/^(your|you|the|it)\b/i.test(plain) ? 'that ' : '') + plain + '.';
  }
  const question = decisionMaker ? DANIEL_PITCH_QUESTION : 'Who is responsible for your website?';
  return reason + ' ' + DANIEL_VALUE_LINE + ' ' + question;
}

export function isDayOpener(text: string): boolean {
  return /how['’]?s your day going\??|how is your day going\??/i.test(text);
}

export function awaitingOpeningResponse(agentLines: string[]): boolean {
  return agentLines.length > 0 && isDayOpener(agentLines[0]!) && agentLines.slice(1).every(l => /still there|can you hear me/i.test(l));
}

export function openingResponse(ctx: ProfessionalContext): string {
  const t = ctx.lastUtterance.toLowerCase();
  let ack = 'Thank you for taking my call.';
  if (/\b(terrible|awful|bad|rough|stressful|stress|busy|tired|not (?:so |too |very )?(?:good|great|well)|could be better|hectic)\b/.test(t)) {
    ack = "I'm sorry to hear it's been a difficult day, and I'll keep this brief.";
  } else if (/\b(good|great|well|fine|excellent|wonderful|fantastic|awesome|pretty good|not bad|can't complain)\b/.test(t)) {
    ack = "Glad to hear it.";
  } else if (/\b(who is this|who's this|what do you want)\b/.test(t)) {
    ack = 'Certainly.';
  }
  const facts = conversationFacts(ctx);
  let pitch = professionalPitch(ctx.websiteProblem, facts.decisionMaker);
  if (!facts.decisionMaker && (facts.agentLines.some(asksWhoHandlesWebsite) || (ctx.coaching ?? []).some(coachStopsHandler))) {
    pitch = professionalPitch(ctx.websiteProblem, true);
  }
  return ack + ' ' + pitch;
}

function coachStopsHandler(c: string): boolean {
  return /\b(stop|don['’]?t|do not|avoid|never)\b.{0,50}\bask(?:ing)?\b.{0,80}\b(who|website|handles)\b/i.test(c)
    || /\balready (?:said|told|confirmed|identified)\b/i.test(c);
}

export const APPROVED_PRICE_SPEECH =
  'Right now through December 31, a one-page site is $500, and our optional $150 a month maintenance plan is free for your first three months — a $450 value.';

const RAW_AUDIT_RE = /(?:HTTP\s*\d{3}\b[^.?!]*|HTTPS\s+serves\s+a\s+certificate[^.?!]*|hostname\s+mismatch[^.?!]*|ERR_CERT_[A-Z_]+[^.?!]*|NXDOMAIN[^.?!]*|SSL\s+(?:error|mismatch|expired|certificate)[^.?!]*|\*\.[a-z0-9-]+\.[a-z]{2,}[^.?!]*)/gi;

export function sanitizeRawAuditText(text: string, fallbackProblem?: string | null): string {
  if (!RAW_AUDIT_RE.test(text)) return text;
  RAW_AUDIT_RE.lastIndex = 0;
  const plain = plainEnglishWebsiteProblem(fallbackProblem || text);
  return text
    .replace(/(?:I noticed\s+)(?:HTTP\s*\d{3}|HTTPS\s+serves|hostname\s+mismatch|ERR_CERT|NXDOMAIN|SSL\b)[^.?!]*/gi, 'I noticed that ' + plain)
    .replace(RAW_AUDIT_RE, plain)
    .replace(/\.{2,}/g, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function asksAboutPrice(text: string): boolean {
  const t = text.replace(/[’]/g, "'");
  if (/\b(too expensive|too much|no way|can'?t afford|no budget|not in the budget)\b/i.test(t)) return false;
  return /\b(how much|what(?:'s| is| are| does| do)\s+(?:it|that|this|the|your)?\s*(?:cost|price|pricing|charge|rate|fee)|what\s+do\s+you\s+charge|pricing|prices|how expensive)\b/i.test(t);
}

export function professionalWording(text: string, fallbackProblem?: string | null): string {
  return sanitizeRawAuditText(text, fallbackProblem)
    .replace(/Who up there handles everything in regards to y['’]?all['’]?s website\?/gi, 'Who is responsible for your website?')
    .replace(/\by['’]?all['’]s\b/gi, 'your')
    .replace(/\bya?['’]?ll\b/gi, 'you')
    .replace(/\bGotcha\b/g, 'Thank you')
    .replace(/\bgotcha\b/g, 'thank you')
    .replace(/\bYeah, totally\.\s*/gi, '')
    .replace(/\bTotally hear you\b/gi, 'I understand')
    .replace(/\bOh awesome\b/gi, 'Thank you')
    .replace(/\bOh nice!/gi, 'Thank you for letting me know.')
    .replace(/\bain['’]t\b/gi, 'is not')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Detect instructions from the caller about how Daniel should introduce himself. */
export function requestsIntroduction(text: string, spokenName = 'Daniel'): boolean {
  const t = text.replace(/[’']/g, "'");
  const name = spokenName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return /\b(introduce yourself|start over|start again|reintroduce yourself)\b/i.test(t)
    || /\b(?:let['’]?s start|start|begin)\b.*\b(?:by )?saying\b/i.test(t)
    || new RegExp(`\\byour name is\\s+${name}\\b`, 'i').test(t)
    || /\byou (?:should|need to|have to) say\b.*\b(?:my name is|calling)\b/i.test(t);
}

type Category = 'handler' | 'name' | 'callback' | 'email_info' | 'mockup' | 'pitch' | 'other';

function questions(text: string): string[] {
  return (text.match(/[^.!?]*\?/g) ?? []).map(norm).filter(Boolean);
}

function category(q: string): Category {
  if (asksContactName(q)) return 'name';
  if (asksWhoHandlesWebsite(q)) return 'handler';
  if (/\b(email|e-mail|send)\b.{0,50}\b(overview|info|information|examples?|details?|link|summary|something|services)\b/i.test(q)
      || (/\b(email|e-mail)\b/i.test(q) && /\b(what|which|address|best|give|share|send|may i|can i)\b/i.test(q))) return 'email_info';
  if (/\b(mockup|mock-up|preview|sample)\b/i.test(q)) return 'mockup';
  if (/\b(best time|good time|when|what time|convenient time|quick call|schedule|appointment|set up a call)\b/i.test(q)
      && /\b(call|reach|callback|back|connect|schedule|don|talk|speak)\b/i.test(q)) return 'callback';
  if (/would you be open to seeing what that would look like|would you like to hear about how we could help|would you like (?:it|your website|us to fix)|interested in (?:getting|having) (?:it|your website).*fixed|interested in getting (?:it|that) fixed/i.test(q)) return 'pitch';
  return 'other';
}

const WORDS_IGNORE = new Set('a an the you your yours is are do does did to for of in on and or i we it that this me my would could can please just'.split(' '));

export function repeatsQuestion(reply: string, agentLines: string[]): boolean {
  const previous = agentLines.flatMap(questions);
  for (const q of questions(reply)) {
    const c = category(q);
    for (const p of previous) {
      if (q === p) return true;
      if (c !== 'other' && c === category(p)) return true;
      const a = new Set(q.replace(/\?/g, '').split(' ').filter(w => w && !WORDS_IGNORE.has(w)));
      const b = new Set(p.replace(/\?/g, '').split(' ').filter(w => w && !WORDS_IGNORE.has(w)));
      if (a.size >= 2 && b.size >= 2) {
        const common = [...a].filter(w => b.has(w)).length;
        if (common / (a.size + b.size - common) >= 0.6) return true;
      }
    }
  }
  return false;
}

function pitched(agentLines: string[]): boolean {
  return agentLines.some(l => /\b(the reason i['’]m calling|we specialize in|i noticed|we (?:build|can help|design|improve)|don['’]s helped|don has helped|i build websites|i['’]m calling about your website)\b/i.test(l));
}

function nextQuestion(agentLines: string[], facts: ConversationFacts): string {
  const candidates: string[] = [];
  if (facts.contactName) {
    candidates.push(
      `When would be a good time to call ${facts.contactName}?`,
      `May I leave my contact information with you for ${facts.contactName}?`,
    );
  } else {
    candidates.push(
      professionalPitchOnly(facts),
      'Would you like a free mockup of a new website?',
      'May I email you some information about our website services?',
      'What is a convenient time for Don to call you back?',
    );
  }
  return candidates.find(c => c && !repeatsQuestion(c, agentLines) && !agentLines.includes(c))
    ?? 'Thank you for your time. Have a good day.';
}

function professionalPitchOnly(_facts: ConversationFacts): string {
  return DANIEL_PITCH_QUESTION;
}

function forwardReply(ctx: ProfessionalContext, facts: ConversationFacts): string {
  const lines = facts.agentLines;
  if (facts.contactName) return `Thank you. ${nextQuestion(lines, facts)}`;
  if (!pitched(lines)) {
    const pitch = professionalPitch(ctx.websiteProblem, facts.decisionMaker || (ctx.coaching ?? []).some(coachStopsHandler) || lines.some(asksWhoHandlesWebsite));
    if (!repeatsQuestion(pitch, lines)) return pitch;
  }
  return nextQuestion(lines, facts);
}

function isPitchLike(reply: string): boolean {
  return /\b(i noticed|don['’]s helped|don has helped|don['’]s worked|don has worked|we build|we can help (?:you )?(?:fix|improve)|fixed up|fixed for 20\d\d|fix(?:ed)? your website)\b/i.test(reply)
    && /\?/.test(reply);
}

/** Apply the same rules to a proposed reply, whether generated or scripted. */
export function enforceProfessionalReply(reply: string, ctx: ProfessionalContext): string {
  const facts = conversationFacts(ctx);
  const lines = facts.agentLines;
  const coaching = (ctx.coaching ?? []).filter(Boolean);
  let out = professionalWording(reply, ctx.websiteProblem);

  const spoken = ctx.spokenName?.trim() || 'Daniel';
  const seller = ctx.sellerName?.trim() || 'Don Matthews Design';

  if (!ctx.isInbound && requestsIntroduction(ctx.lastUtterance, spoken)) {
    const intro = 'Certainly. Hey, my name is ' + spoken + ', calling on behalf of ' + seller + '.';
    if (!pitched(lines)) return intro + ' ' + professionalPitch(ctx.websiteProblem, facts.decisionMaker || lines.some(asksWhoHandlesWebsite));
    return intro + ' ' + nextQuestion(lines, facts);
  }

  if (!ctx.isInbound && awaitingOpeningResponse(lines)) {
    if (facts.newContact && facts.contactName) {
      return 'Thank you for letting me know about ' + facts.contactName + '. When would be a good time to call ' + facts.contactName + '?';
    }
    return openingResponse(ctx);
  }

  if (facts.newContact && facts.contactName && answeredWebsiteHandlerQuestion(ctx.transcript, ctx.lastUtterance)) {
    return handlerPitchReply(facts.contactName, lines);
  }
  if (facts.newContact && facts.contactName) {
    return `Thank you for letting me know about ${facts.contactName}. When would be a good time to call ${facts.contactName}?`;
  }

  if (asksAboutPrice(ctx.lastUtterance) && !/\$\s*\d|\b(?:five hundred|fifteen hundred|500|1,?500)\b/i.test(out)) {
    const offer = (ctx.offerSpeech && ctx.offerSpeech.trim()) || APPROVED_PRICE_SPEECH;
    const followups = [
      'Would you like to set up a quick call with Don to see what fits your business?',
      'May I email you the details?',
      'What is a convenient time for Don to call you back?',
    ];
    const q = followups.find(c => !repeatsQuestion(c, lines)) ?? 'Would that be helpful for your business?';
    return offer + ' ' + q;
  }

  const proposedTime = parseProposedCallbackTime(ctx.lastUtterance, ctx.leadTimeZone || 'America/Chicago');
  if (proposedTime && !proposedTime.impossible) {
    const counterOffersOtherSlots = /\b(?:how about|what about|would)\b[^.!?]*\b\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)\b[^.!?]*\bor\b/i.test(out);
    const hourToken = proposedTime.timeLabel.split(':')[0]!;
    const mentionsProposedHour = new RegExp('\\b' + hourToken + '(?::\\d{2})?\\b', 'i').test(out);
    const mentionsStatedZone = !proposedTime.explicitZone || new RegExp('\\b' + proposedTime.zoneLabel + '\\b', 'i').test(out);
    const confirmsTime = /\b(works|confirmed|confirm|got it|locked in|put you down|scheduled|book|great|sure|sounds good|perfect)\b/i.test(out);
    if (counterOffersOtherSlots || !mentionsProposedHour || !mentionsStatedZone || !confirmsTime) {
      return `Sure, ${proposedTime.label} works. I'll confirm the appointment with Don and send a reminder.`;
    }
  }

  if (facts.newDecisionMaker && !pitched(lines)) return professionalPitch(ctx.websiteProblem, true);
  if (facts.newDecisionMaker && facts.decisionMaker) {
    return 'Thank you. ' + nextQuestion(lines, facts);
  }

  if (facts.decisionMaker && asksWhoHandlesWebsite(out)) return forwardReply(ctx, facts);

  const coachBlocksHandler = coaching.some(c =>
    /\b(stop|don['’]?t|do not|avoid|never)\b.{0,50}\b(ask(?:ing)?)\b.{0,80}\b(who|website|handles)\b/i.test(c)
    || /\balready (?:said|told|confirmed|identified)\b/i.test(c));
  if (coachBlocksHandler && asksWhoHandlesWebsite(out)) return forwardReply(ctx, facts);

  if (facts.contactName && (asksWhoHandlesWebsite(out) || asksContactName(out))) return forwardReply(ctx, facts);

  // When the caller asks why Daniel called, explain using the lead's actual issue.
  if (isPitchLike(out) && /\b20\d\d\b/.test(out)) {
    out = professionalPitch(ctx.websiteProblem, true);
    if (facts.decisionMaker) out = out.replace(DANIEL_PITCH_QUESTION, nextQuestion(lines, facts));
    else out = professionalPitch(ctx.websiteProblem, true);
    if (pitched(lines)) out = forwardReply(ctx, facts);
  } else if (!pitched(lines) && !facts.contactName && isPitchLike(out)) {
    out = professionalPitch(ctx.websiteProblem, facts.decisionMaker || lines.some(asksWhoHandlesWebsite));
  }

  if (coaching.some(c => /\b(keep (?:your )?repl(?:y|ies)|one short sentence|concise|shorter)\b/i.test(c))) {
    const sentences = out.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [out];
    if (sentences.length > 2 && !out.includes(DANIEL_VALUE_LINE)) {
      const q = [...sentences].reverse().find(s => s.includes('?'));
      out = q && q !== sentences[0] ? (sentences[0]!.trim() + ' ' + q.trim()) : sentences.slice(0, 2).join('').trim();
    }
  }

  if (repeatsQuestion(out, lines)) {
    // Keep a useful non-question statement, then advance to an unasked question.
    const statements = (out.match(/[^.!?]+[.!?]+/g) ?? []).filter(st => !st.includes('?')).map(st => st.trim());
    const fallback = forwardReply(ctx, facts);
    if (!repeatsQuestion(fallback, lines)) {
      out = fallback;
    } else {
      const statement = statements.find(st => !lines.some(l => norm(l).includes(norm(st))));
      const next = nextQuestion(lines, facts);
      if (statement && next.startsWith('Thank you for your time')) out = next;
      else out = statement ? (statement + ' ' + next) : next;
    }
  }
  const coachWantsApology = coaching.some(c => /\b(apologize|abrupt|profanity|tone)\b/i.test(c));
  if (coachWantsApology && !/\b(apologize|sorry)\b/i.test(out)) {
    const cleaned = out.replace(/^(?:I hear you\.|I understand\.|Makes sense\.|Thank you\.)\s*/i, '').trim();
    out = 'I apologize for the misunderstanding. ' + cleaned;
  }
  if ((ctx.coaching ?? []).some(coachStopsHandler) && asksWhoHandlesWebsite(out)) {
    out = out.replace(/(?:Who is responsible for your website\?)/gi, DANIEL_PITCH_QUESTION);
    if (asksWhoHandlesWebsite(out) || repeatsQuestion(out, lines)) {
      const next = DANIEL_PITCH_QUESTION;
      out = repeatsQuestion(next, lines) ? 'May I email you some information about our website services?' : 
        (pitched(lines) ? 'Thank you. ' + next : professionalPitch(ctx.websiteProblem, true));
    }
  }
  let questionSeen = false;
  out = (out.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [out]).filter(sentence => {
    if (!sentence.trim().endsWith('?')) return true;
    if (questionSeen) return false;
    questionSeen = true;
    return true;
  }).join('').trim();
  if (!callerBackedTimeConfirmation(out, ctx)) {
    return 'Sorry, I want to make sure I got that right — what day and time would work best for a quick call with Don?';
  }
  return out;
}

/** Never let Daniel confirm a specific clock/day time the caller never proposed or agreed to. */
export function callerBackedTimeConfirmation(reply: string, ctx: Pick<ProfessionalContext, 'transcript' | 'lastUtterance' | 'leadTimeZone'>): boolean {
  const confirms = /\b(?:let['’]s lock in|lock in|locked in|confirmed|put you down|you['’]re booked|you are booked)\b/i.test(reply);
  const specific = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)\b|\b(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+at\s+\d/i.test(reply);
  if (!confirms || !specific) return true;
  if (parseProposedCallbackTime(ctx.lastUtterance || '', ctx.leadTimeZone || 'America/Chicago')) return true;
  const themLines = (ctx.transcript || '').split('\n').filter(l => /^Them:/i.test(l)).slice(-3).map(l => l.replace(/^Them:\s*/i, ''));
  const said = [...themLines, ctx.lastUtterance || ''].join(' ');
  return /\b(?:how about|what about|at\s+\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon|that works|that time works|sounds good|works for me|let['’]s do)\b/i.test(said);
}


/** Correct the scripted turn before it reaches the model, preserving contact and booking state. */
export function professionalScriptedTurn(turn: ConversationTurn, ctx: ProfessionalContext): ConversationTurn {
  if (turn.hangup && ['dnc', 'voicemail', 'ivr', 'max_duration', 'not_interested'].includes(turn.outcome ?? '')) {
    return { ...turn, reply: professionalWording(turn.reply, ctx.websiteProblem) };
  }
  const facts = conversationFacts(ctx);
  if (!ctx.isInbound && !turn.hangup && awaitingOpeningResponse(facts.agentLines)
      && !facts.newContact && !isHoldRequest(ctx.lastUtterance)
      && !asksIfHumanOrAi(ctx.lastUtterance)) {
    return {
      ...turn,
      reply: enforceProfessionalReply(turn.reply, ctx),
      stage: facts.decisionMaker ? 'decision_maker' : 'gatekeeper',
      outcome: null,
    };
  }
  if (facts.newContact && facts.contactName && answeredWebsiteHandlerQuestion(ctx.transcript, ctx.lastUtterance) && !/^dnc$/.test(turn.stage)) {
    return {
      reply: handlerPitchReply(facts.contactName, facts.agentLines),
      stage: 'gatekeeper',
      hangup: false,
      outcome: null,
      websiteContact: { name: facts.contactName, role: null, bestTime: null },
    };
  }
  if (facts.newContact && facts.contactName && !/^dnc$/.test(turn.stage)) {
    return {
      reply: `Thank you for letting me know about ${facts.contactName}. When would be a good time to call ${facts.contactName}?`,
      stage: 'callback',
      hangup: false,
      outcome: null,
      websiteContact: { name: facts.contactName, role: null, bestTime: null },
    };
  }
  if (facts.contactName && turn.stage === 'callback' && turn.hangup) {
    return { ...turn, reply: professionalWording(turn.reply, ctx.websiteProblem) };
  }
  if (facts.decisionMaker && (facts.newDecisionMaker || turn.stage === 'gatekeeper' || turn.stage === 'opening')) {
    if (turn.hangup && turn.outcome !== 'wrong_contact' && turn.outcome !== 'no_decision') return turn;
    const reply = facts.newDecisionMaker && !pitched(facts.agentLines)
      ? professionalPitch(ctx.websiteProblem, facts.decisionMaker)
      : forwardReply(ctx, facts);
    return { reply, stage: 'decision_maker', hangup: false, outcome: null };
  }
  if (!ctx.isInbound && requestsIntroduction(ctx.lastUtterance, ctx.spokenName || 'Daniel')) {
    return { ...turn, reply: enforceProfessionalReply(turn.reply, ctx), hangup: false, outcome: null };
  }
  if (turn.hangup) return { ...turn, reply: professionalWording(turn.reply, ctx.websiteProblem) };
  return { ...turn, reply: enforceProfessionalReply(turn.reply, ctx) };
}
