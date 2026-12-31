// Pure helpers for Daniel's outbound call campaign: plain-English voicemail
// phrasing, machine/IVR/hold classification, contact-name cleanup, loop guards,
// campaign stats (voicemail split & minutes today), and appointment booking.

export const DEFAULT_VOICEMAIL_CALLBACK_NUMBER = '(832) 307-1234';
export const DEFAULT_VOICEMAIL_EMAIL = 'daniel@donmatthews.live';

/**
 * Strip stray leading/trailing punctuation from a person or business name
 * (e.g. "LaJuane'" -> "LaJuane") while preserving internal apostrophes/hyphens
 * such as "O'Brien" or "Mary-Jane".
 */
export function cleanContactName(raw: string | null | undefined): string {
  const s = (raw ?? '').trim();
  if (!s) return '';
  return s
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[^A-Za-z0-9]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Possessive form that handles names ending in s/S ("Phototech Labs" -> "Phototech Labs'"). */
export function possessiveName(name: string | null | undefined): string {
  const cleaned = cleanContactName(name);
  if (!cleaned) return 'your';
  if (/s$/i.test(cleaned)) return `${cleaned}'`;
  return `${cleaned}'s`;
}

/** Speak an email address clearly ("daniel@donmatthews.live" -> "daniel at don matthews dot live"). */
export function spokenEmailAddress(email: string | null | undefined): string {
  const raw = (email ?? '').trim().toLowerCase();
  if (!raw) return 'daniel at don matthews dot live';
  const normalized = raw.replace(/donmatthews\.live/gi, 'don matthews dot live');
  return normalized
    .replace(/@/g, ' at ')
    .replace(/\./g, ' dot ')
    .replace(/\s+/g, ' ')
    .trim();
}

const RAW_TECH_RE = /\b(nxdomain|dns|err_[a-z0-9_]+|enotfound|econnrefused|etimedout|http\s*\d{3}|status\s*\d{3}|\b50[0-4]\b|\b40[0-4]\b|ssl|tls|self[-\s]?signed|x509|cert(?:ificate)?|squarespace|booksy|wordpress|wix|weebly|godaddy|shopify|cpanel|cloudflare|nginx|apache|php|html|css|js|javascript|viewport|mixed\s+content|redirect\s+loop|301|302|403|404|500|502|503|504)\b/i;

/**
 * Turn an internal research note about a lead's website into a plain-English
 * phrase a business owner immediately understands. Never speaks raw tech terms.
 */
export function plainEnglishWebsiteProblem(problem: string | null | undefined): string {
  const raw = (problem ?? '').trim().replace(/[.]+$/, '');
  if (!raw) return 'an issue on your website';
  const lower = raw.toLowerCase();

  if (/online\s+order|ordering\s+link|order\s+link|checkout\s+link/i.test(lower) && /broken|dead|fail|404|500|not\s+work|error|down/i.test(lower)) {
    return 'your online ordering link is broken';
  }
  if (/\b(hacked|hijacked|gambling|casino|slot[-\s]?gambling|malware|phishing|spam\s+(?:site|page))\b/i.test(lower)) {
    return 'your website is redirecting visitors to an unrelated spam page';
  }
  if (/\b(parked\s+domain|buy\s+it\s+here|domain\s+for\s+sale|afternic|sedo|hugedomains)\b/i.test(lower)) {
    return 'your website is showing a parked domain page right now';
  }
  if (/\b(account\s+suspended|suspended\s+page|hosting\s+suspended)\b/i.test(lower)) {
    return 'your website is showing an account suspended page right now';
  }
  if (/\b(under\s+con(?:st|t)ruction|coming\s+soon|placeholder\s+page|setup\s+complete|default\s+.*hosting\s+page)\b/i.test(lower)) {
    return 'your website is showing an under-construction placeholder page';
  }
  if (/\b(index\s+of\s*\/|directory\s+listing)\b/i.test(lower)) {
    return 'your website is showing a broken blank directory page';
  }
  if (/\b(domain\s+(?:registration\s+)?(?:has\s+)?expired|expired\s+domain|website\s+expired|this\s+domain\s+is\s+expired)\b/i.test(lower)) {
    return 'your website domain looks like it expired';
  }
  if (/\b(connectyourdomain|isn't\s+connected\s+to\s+a\s+site|domain\s+not\s+connected)\b/i.test(lower)) {
    return "your website domain isn't connected properly right now";
  }
  if (/\b(ssl|tls|self[-\s]?signed|expired.*cert|cert.*expired|hostname\s+mismatch|err_cert|security\s+warning|not\s+secure|insecure|https\s+(?:error|handshake))\b/i.test(lower)) {
    return "your site's showing a security warning to visitors";
  }
  if (/\b(nxdomain|err_name_not_resolved|enotfound|does\s+not\s+resolve|no\s+longer\s+exists|dns\s+(?:error|fail|issue|missing)|dead\s+domain)\b/i.test(lower)) {
    return "your website wasn't loading when I checked";
  }
  if (/\b(http\s*5\d\d|status\s*5\d\d|\b50[0-4]\b|internal\s+server\s+error|server\s+error|critical\s+error|temporarily\s+offline|bad\s+gateway|service\s+unavailable)\b/i.test(lower)) {
    return 'your website was showing an error page when I checked';
  }
  if (/\b(http\s*4\d\d|status\s*4\d\d|\b40[34]\b|page\s+not\s+found|404|forbidden|access\s+denied)\b/i.test(lower)) {
    return "your website wasn't coming up properly when I checked";
  }
  if (/\b(timeout|timed\s+out|etimedout|econnrefused|connection\s+refused|unreachable|won't\s+load|wouldn't\s+load|does\s+not\s+load|doesn't\s+load|site\s+down|website\s+down)\b/i.test(lower)) {
    return "your website wasn't loading when I checked";
  }
  if (/\b(no\s+website|missing\s+website|facebook\s+only|only\s+facebook|no\s+site)\b/i.test(lower)) {
    return "you don't have a dedicated website up right now";
  }
  if (/\b(mobile|phone|viewport|responsive|small\s+screen)\b/i.test(lower) && !RAW_TECH_RE.test(lower.replace(/\bviewport\b/gi, '')) && raw.split(/\s+/).length <= 12) {
    return "your website doesn't display well on a phone";
  }
  if (/\b(squarespace|booksy|wix|weebly|godaddy|wordpress|shopify)\b/i.test(lower)) {
    return 'your current site looks outdated and could be much easier for customers to use on their phone';
  }
  // Never read raw research notes containing colons, quotes, domains, phone numbers, tech tokens, or > 14 words.
  const looksLikeRawResearchNote =
    RAW_TECH_RE.test(raw)
    || /https?:\/\//i.test(raw)
    || /\b[a-z0-9-]+\.(?:com|net|org|co|io|biz|info|us)\b/i.test(raw)
    || /[:;'"“”‘’()]/.test(raw)
    || /\b\d{3}[-.)\s]\d{3}/.test(raw)
    || raw.split(/\s+/).length > 14;
  if (looksLikeRawResearchNote) {
    return "your website wasn't working properly when I checked";
  }
  return raw.charAt(0).toLowerCase() + raw.slice(1);
}

/** Human hold requests (e.g. "Thank you for calling Tuberville. Can you please hold?"). */
const HUMAN_HOLD_RE = /\b(please hold for (?:the )?next available|can you (?:please )?hold|could you (?:please )?hold|please hold|hold on|hang on|one second|one sec|a second|just a sec|give me a (?:second|sec|minute|moment)|one moment|a moment|put you on (?:a )?(?:brief )?hold|let me (?:grab|get|check|see|transfer|put you through)|bear with me|wait a (?:second|minute|moment))\b/i;

export function isHoldRequest(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  // Do not confuse an automated IVR menu ("press 1 ... please hold") with a human hold.
  if (/\b(press\s+(?:one|two|three|four|five|zero|1|2|3|4|5|0|star|pound)|main\s+menu|dial\s+by\s+name|if\s+you\s+know\s+your\s+party|automated\s+(?:system|attendant|assistant|voice)|enter\s+(?:the\s+)?area\s+code)\b/i.test(t)) {
    return false;
  }
  return HUMAN_HOLD_RE.test(t);
}

export type MachineTranscriptKind = 'ivr_dtmf' | 'ivr_no_dtmf' | 'ai_receptionist' | 'voicemail' | 'human';

const AI_RECEPTIONIST_RE = /\b(?:ai|a\.?i\.?|virtual|digital|automated)\s+(?:receptionist|assistant|concierge|front\s+desk|agent)\b|\b(?:i(?:'m| am)|my name is [a-z]+,?)\s+(?:an?\s+)?(?:ai|a\.?i\.?|virtual)\s+(?:receptionist|assistant)\b/i;

const VOICEMAIL_TRANSCRIPT_RE = /\b(leave (?:a |your |a brief )?message|leave your name|after the (?:tone|beep)|at the (?:tone|beep)|at the sound of|voicemail|voice mail|voice messaging|mailbox|please record|record your (?:message|name)|not available|not around|unavailable|cannot take your call|can't take your call|can't come to the phone|cannot come to the phone|can't get to the phone|couldn't get to the phone|away from the phone|unable to answer|reached the voicemail|no one is available|hang up or press|when you have finished recording|has been forwarded to|forwarded to|your call has been forwarded)\b|^\s*beep[.!\s]*$/i;

const VOICEMAIL_REVIEW_MENU_RE = /\b(press\s+(?:one|1|two|2|three|3|star|pound)\s+to\s+(?:review|listen|re-?record|erase|delete|send|mark|deliver)|to\s+(?:review|re-?record|erase|delete)\s+(?:your\s+)?message|if\s+you\s+are\s+satisfied\s+with\s+your\s+message|when\s+you\s+(?:have\s+)?finished\s+recording|hang\s+up\s+or\s+press\s+(?:pound|star|one|1|#))\b/i;

const AUTOMATED_HOLD_RE = /\b(your\s+call\s+is\s+(?:very\s+)?important\s+to\s+us|all\s+(?:of\s+our\s+)?(?:representatives|agents|lines|associates)\s+are\s+(?:currently\s+)?(?:busy|assisting\s+other\s+callers)|please\s+continue\s+to\s+hold|thank\s+you\s+for\s+(?:holding|your\s+patience)|you\s+are\s+(?:currently\s+)?(?:caller\s+)?number\s+(?:one|two|three|\d+)\s+in\s+(?:the\s+)?queue|estimated\s+wait\s+time)\b/i;

const AFTER_HOURS_GREETING_RE = /\b(our\s+(?:regular\s+|normal\s+)?(?:office\s+|business\s+|store\s+|salon\s+)?hours\s+are|(?:office|business|store|shop|salon|clinic|firm|church)\s+(?:is\s+|will\s+be\s+)?(?:currently\s+)?closed|closed\s+(?:for|in\s+observance\s+of)\s+(?:the\s+)?(?:holiday|christmas|thanksgiving|new\s+year|winter|today)|we\s+(?:will\s+|are\s+)?reopen(?:ing)?\b|please\s+call\s+back\s+(?:during|when\s+we\s+reopen)|if\s+you\s+are\s+calling\s+(?:during\s+that\s+time|outside|after)\b|you\s+have\s+reached\s+(?:the\s+)?(?:after[- ]hours|recording|office\s+of))\b/i;

const AFTER_HOURS_NO_MAILBOX_RE = /\b(please\s+call\s+back\s+(?:when\s+we\s+reopen|during\s+(?:regular|normal|business|office)\s+hours)|call\s+us\s+back\s+(?:when\s+we\s+reopen|during\s+(?:regular|normal|business|office)\s+hours))\b/i;

const LIVE_HUMAN_GREETING_RE = /\b(how\s+(?:may|can)\s+i\s+help\s+you|how\s+can\s+we\s+help\s+you|this\s+is\s+[a-z]{2,}(?:\s+speaking)?(?:,?\s+how\s+(?:may|can)\s+i\s+help)?|hello[,!?\s]+hello|hi[,!?\s]+how\s+(?:may|can)\s+i\s+help)\b/i;

const IVR_DTMF_RE = /\b(press\s+(?:one|two|three|four|five|six|seven|eight|nine|zero|1|2|3|4|5|6|7|8|9|0|star|pound)|for\s+(?:sales|english|spanish|billing|support|service|appointments?|the\s+operator|more\s+options)|para\s+espa[nñ]ol|main\s+menu|dial\s+by\s+name|if\s+you\s+know\s+your\s+party|enter\s+(?:your\s+|the\s+)?(?:area\s+code|extension|phone\s+number|party)|dial\s+(?:zero|0|the\s+extension)|stay\s+on\s+the\s+line\s+for\s+(?:the\s+)?operator)\b/i;

const IVR_NO_DTMF_RE = /\b(your\s+call\s+is\s+(?:very\s+)?important\s+to\s+us|all\s+(?:of\s+our\s+)?(?:representatives|agents|lines)\s+are\s+(?:currently\s+)?busy|automated\s+(?:system|attendant|assistant|voice)|virtual\s+assistant|i(?:'m| am)\s+an?\s+(?:ai|automated)|this\s+call\s+may\s+be\s+monitored\s+or\s+recorded\s+for\s+quality)\b/i;

/** True when a transcript is a voicemail review menu ("press 1 to review...") or automated hold loop. */
export function isVoicemailReviewOrHoldMenu(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return VOICEMAIL_REVIEW_MENU_RE.test(t) || AUTOMATED_HOLD_RE.test(t);
}

/** True when a transcript clearly indicates a live human greeting despite an earlier AMD machine guess. */
export function isLiveHumanGreeting(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (AI_RECEPTIONIST_RE.test(t) || IVR_DTMF_RE.test(t) || VOICEMAIL_TRANSCRIPT_RE.test(t) || AFTER_HOURS_GREETING_RE.test(t) || isVoicemailReviewOrHoldMenu(t)) {
    return false;
  }
  return LIVE_HUMAN_GREETING_RE.test(t);
}

/**
 * True when an after-hours or holiday-closed recording explicitly tells callers
 * to call back when they reopen and does not invite a voicemail message.
 */
export function isAfterHoursNoMailboxGreeting(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (VOICEMAIL_TRANSCRIPT_RE.test(t)) return false;
  return AFTER_HOURS_NO_MAILBOX_RE.test(t);
}

/**
 * Transcript-based detection of voicemail greetings, after-hours recordings, and phone menus (IVR).
 * Distinguishes a human asking "Can you please hold?" from an automated menu.
 */
export function classifyMachineTranscript(text: string): MachineTranscriptKind {
  const t = text.trim();
  if (!t) return 'human';
  // Detect conversational AI receptionists BEFORE voicemail so lines like
  // "My name is Katie, an AI receptionist... if you'd like to leave a message"
  // do not trigger the raw voicemail script.
  if (AI_RECEPTIONIST_RE.test(t)) return 'ai_receptionist';
  // Voicemail review menus and automated hold queues should hang up cleanly, not loop.
  if (VOICEMAIL_REVIEW_MENU_RE.test(t)) return 'ivr_no_dtmf';
  // Phone menus with DTMF options ("for sales press one") must be detected BEFORE
  // voicemail so Daniel never recites a voicemail message over a live phone menu.
  if (IVR_DTMF_RE.test(t)) return 'ivr_dtmf';
  if (VOICEMAIL_TRANSCRIPT_RE.test(t)) return 'voicemail';
  if (AFTER_HOURS_GREETING_RE.test(t)) return 'voicemail';
  if (AUTOMATED_HOLD_RE.test(t)) return 'ivr_no_dtmf';
  if (isHoldRequest(t)) return 'human';
  if (IVR_NO_DTMF_RE.test(t)) return 'ivr_no_dtmf';
  return 'human';
}

/** True when the caller references an email or call from us. */
export function referencesOurOutreach(text: string): boolean {
  return /\b(email\s+(?:you|y'all|ya'll|you guys)\s+sent|(?:about|regarding|got|received|saw|read)\s+(?:your|the|an)\s+email|your\s+email|missed\s+(?:a\s+)?call|returning\s+(?:your|a)\s+call|calling\s+(?:you\s+)?back|you\s+(?:guys\s+)?called|left\s+(?:me\s+|us\s+)?a\s+(?:voicemail|message))\b/i.test(text);
}

/** True when a transcript looks like noise/garbled audio rather than real speech. */
export function isUnintelligibleTranscript(text: string): boolean {
  const raw = text.trim();
  if (!raw) return true;
  // Non-Latin scripts (Hebrew, Arabic, Cyrillic, CJK, Greek, etc.) mixed into an English
  // call transcript indicate severe STT garbling (e.g. "thank you to the לכ koş community responsible").
  if (/[\u0370-\u1FFF\u2C00-\uD7FF\uF900-\uFAFF]/.test(raw)) return true;
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return true;
  if (cleaned.length <= 1) return true;
  const words = cleaned.split(' ').filter(Boolean);
  const filler = new Set(['uh', 'um', 'ah', 'er', 'hm', 'hmm', 'mm', 'mhm', 'huh', 'oh']);
  if (words.every((w) => filler.has(w) || w.length <= 1)) return true;
  // Repeated tone/nonsense tokens (e.g. "BEEE BEEE BEEE BEEE").
  if (words.length >= 3 && new Set(words).size === 1) return true;
  return false;
}

/** True if Daniel has asked the same normalized question `threshold` or more times. */
export function hasRepeatedAgentQuestion(transcript: string, threshold = 3): boolean {
  const counts = new Map<string, number>();
  for (const raw of transcript.split('\n')) {
    const line = raw.trim();
    if (!/^Agent:/i.test(line)) continue;
    const body = line.replace(/^Agent:\s*/i, '').trim();
    if (!body.includes('?')) continue;
    const norm = body.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!norm) continue;
    const tail = norm.split(' ').slice(-6).join(' ');
    const n = (counts.get(tail) ?? 0) + 1;
    counts.set(tail, n);
    if (n >= threshold) return true;
  }
  return false;
}

export interface SessionStatsRow {
  testCall?: boolean | null;
  status?: string | null;
  outcome?: string | null;
  voicemailLeft?: boolean | null;
  amdResult?: string | null;
  amdDecision?: string | null;
  transcript?: string | null;
  answeredAt?: Date | string | null;
  endedAt?: Date | string | null;
  createdAt?: Date | string | null;
  durationMs?: number | null;
}

/**
 * Classify whether a session was a voicemail (left vs no message) or not.
 * Matches: outcome 'voicemail' | 'voicemail_no_message', voicemailLeft=true,
 * amdResult containing 'machine' or 'beep_detected', amdDecision === 'machine',
 * or transcript matching voicemail greeting patterns.
 */
export function classifySessionVoicemail(session: SessionStatsRow): 'voicemail_left' | 'voicemail_no_message' | null {
  const outcome = (session.outcome ?? '').trim().toLowerCase();
  const amdResult = (session.amdResult ?? '').trim().toLowerCase();
  const amdDecision = (session.amdDecision ?? '').trim().toLowerCase();
  const transcript = session.transcript ?? '';

  const isVm =
    outcome === 'voicemail'
    || outcome === 'voicemail_no_message'
    || Boolean(session.voicemailLeft)
    || /machine|beep_detected|beep/.test(amdResult)
    || amdDecision === 'machine'
    || VOICEMAIL_TRANSCRIPT_RE.test(transcript);

  if (!isVm) return null;
  if (session.voicemailLeft || outcome === 'voicemail') return 'voicemail_left';
  return 'voicemail_no_message';
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function chicagoDayKey(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/**
 * Total call minutes across all of Daniel's calls since midnight America/Chicago,
 * using durationMs for ended calls and live elapsed time for calls in progress.
 */
export function minutesTodayChicago(sessions: SessionStatsRow[], now: Date = new Date()): number {
  const todayKey = chicagoDayKey(now);
  const nowMs = now.getTime();
  let totalMs = 0;
  for (const s of sessions) {
    const refDate = toDate(s.answeredAt) ?? toDate(s.createdAt);
    if (!refDate) continue;
    if (chicagoDayKey(refDate) !== todayKey) continue;
    if (typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) && s.durationMs > 0) {
      totalMs += s.durationMs;
      continue;
    }
    const status = (s.status ?? '').toLowerCase();
    if (!['ended', 'failed'].includes(status)) {
      const start = toDate(s.answeredAt) ?? toDate(s.createdAt);
      if (start) {
        totalMs += Math.max(0, nowMs - start.getTime());
      }
    }
  }
  return Math.round((totalMs / 60_000) * 10) / 10;
}

export interface AppointmentSlot {
  label: string;
  dayLabel: string;
  timeLabel: string;
  zoneLabel: string;
}

function shortZoneLabel(timeZone: string): string {
  const map: Record<string, string> = {
    'America/New_York': 'Eastern',
    'America/Detroit': 'Eastern',
    'America/Indiana/Indianapolis': 'Eastern',
    'America/Chicago': 'Central',
    'America/Denver': 'Mountain',
    'America/Boise': 'Mountain',
    'America/Phoenix': 'Mountain',
    'America/Los_Angeles': 'Pacific',
    'America/Anchorage': 'Alaska',
    'Pacific/Honolulu': 'Hawaii',
  };
  return map[timeZone] || 'local time';
}

function formatHour12(hour24: number): string {
  const period = hour24 >= 12 ? 'PM' : 'AM';
  const h = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${h}:00 ${period}`;
}

/**
 * Propose two specific business-hour (9 AM - 5 PM) appointment slots with Don,
 * today or tomorrow, in the lead's local time zone.
 */
export function proposeAppointmentSlots(at: Date = new Date(), timeZone = 'America/Chicago'): [AppointmentSlot, AppointmentSlot] {
  const tz = timeZone || 'America/Chicago';
  const zoneLabel = shortZoneLabel(tz);
  let localHour = 10;
  let localWeekday = 'Mon';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour: '2-digit',
      hour12: false,
      weekday: 'short',
    }).formatToParts(at);
    localHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '10');
    localWeekday = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  } catch {
    // Fallback to defaults
  }

  const isWeekend = localWeekday === 'Sat' || localWeekday === 'Sun';
  const nextDayLabel = localWeekday === 'Fri' ? 'Monday' : localWeekday === 'Sat' ? 'Monday' : localWeekday === 'Sun' ? 'tomorrow' : 'tomorrow';

  if (!isWeekend && localHour >= 8 && localHour <= 14) {
    const todayHour = Math.min(16, Math.max(10, localHour + 2));
    const slot1: AppointmentSlot = {
      dayLabel: 'today',
      timeLabel: formatHour12(todayHour),
      zoneLabel,
      label: `today at ${formatHour12(todayHour)} ${zoneLabel}`,
    };
    const slot2: AppointmentSlot = {
      dayLabel: nextDayLabel,
      timeLabel: '10:00 AM',
      zoneLabel,
      label: `${nextDayLabel} at 10:00 AM ${zoneLabel}`,
    };
    return [slot1, slot2];
  }

  const slot1: AppointmentSlot = {
    dayLabel: nextDayLabel,
    timeLabel: '10:00 AM',
    zoneLabel,
    label: `${nextDayLabel} at 10:00 AM ${zoneLabel}`,
  };
  const slot2: AppointmentSlot = {
    dayLabel: nextDayLabel,
    timeLabel: '2:00 PM',
    zoneLabel,
    label: `${nextDayLabel} at 2:00 PM ${zoneLabel}`,
  };
  return [slot1, slot2];
}

export interface ExtractedAppointment {
  confirmed: boolean;
  callbackAt: string | null;
  phone: string | null;
  email: string | null;
}

const SPOKEN_HOUR_WORDS = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon|midnight';
const TIME_EXPRESSION_RE = new RegExp(
  '\\b(?:(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\s+(?:at\\s+)?((?:\\d{1,2}(?::\\d{2})?|' + SPOKEN_HOUR_WORDS + ')(?:\\s+thirty)?\\s*(?:am|pm|a\\.m\\.|p\\.m\\.|o\'?clock)?)|(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\\s+(morning|afternoon)|((?:\\d{1,2}(?::\\d{2})?|' + SPOKEN_HOUR_WORDS + ')(?:\\s+thirty)?\\s*(?:am|pm|a\\.m\\.|p\\.m\\.|o\'?clock)))\\b',
  'i',
);
const EXPLICIT_ZONE_RE = /\b(eastern|central|mountain|pacific|alaska|hawaii|est|edt|cst|cdt|mst|mdt|pst|pdt|et|ct|mt|pt)\b/i;
const CONFIRM_YES_RE = /\b(yes|yeah|yep|yup|sure|works|sounds good|that works|perfect|great|book it|lock it in|first one|second one|either one|let'?s do|sign me up)\b/i;

const EXPLICIT_ZONE_MAP: Record<string, string> = {
  eastern: 'Eastern', est: 'Eastern', edt: 'Eastern', et: 'Eastern',
  central: 'Central', cst: 'Central', cdt: 'Central', ct: 'Central',
  mountain: 'Mountain', mst: 'Mountain', mdt: 'Mountain', mt: 'Mountain',
  pacific: 'Pacific', pst: 'Pacific', pdt: 'Pacific', pt: 'Pacific',
  alaska: 'Alaska', hawaii: 'Hawaii',
};

export interface ProposedCallbackTime {
  label: string;
  day: string;
  timeLabel: string;
  zoneLabel: string;
  explicitZone: boolean;
  hour24: number | null;
  impossible: boolean;
}

/**
 * Parse a caller-proposed callback day/time (including spoken hours like "tomorrow at three"
 * or "tomorrow at three central"). Respects the caller's stated time zone when given,
 * otherwise defaults to the lead's local time zone.
 */
export function parseProposedCallbackTime(text: string, fallbackTimeZone = 'America/Chicago'): ProposedCallbackTime | null {
  const utt = text.trim();
  if (!utt) return null;
  const match = utt.match(TIME_EXPRESSION_RE);
  if (!match) return null;

  const dayRaw = (match[1] || match[3] || '').toLowerCase();
  const timeRaw = (match[2] || match[5] || '').toLowerCase().trim();
  const periodWord = (match[4] || '').toLowerCase();
  const day = dayRaw
    ? (dayRaw === 'today' || dayRaw === 'tomorrow' ? dayRaw : dayRaw.charAt(0).toUpperCase() + dayRaw.slice(1))
    : '';

  const zoneMatch = utt.match(EXPLICIT_ZONE_RE);
  const explicitZone = Boolean(zoneMatch);
  const zoneLabel = zoneMatch ? (EXPLICIT_ZONE_MAP[zoneMatch[1]!.toLowerCase()] || shortZoneLabel(fallbackTimeZone)) : shortZoneLabel(fallbackTimeZone);

  if (periodWord) {
    const label = `${day} ${periodWord} ${zoneLabel}`.trim();
    return { label, day, timeLabel: periodWord, zoneLabel, explicitZone, hour24: periodWord === 'morning' ? 10 : 14, impossible: false };
  }

  let hour: number | null = null;
  let minute = 0;
  let meridiem: 'am' | 'pm' | null = null;
  if (/\bnoon\b/.test(timeRaw)) {
    hour = 12; meridiem = 'pm';
  } else if (/\bmidnight\b/.test(timeRaw)) {
    hour = 12; meridiem = 'am';
  } else {
    const digitMatch = timeRaw.match(/(\d{1,2})(?::(\d{2}))?/);
    if (digitMatch) {
      hour = Number(digitMatch[1]);
      minute = digitMatch[2] ? Number(digitMatch[2]) : (/\bthirty\b/.test(timeRaw) ? 30 : 0);
    } else {
      for (const [word, num] of Object.entries(SPOKEN_HOUR)) {
        if (new RegExp(`\\b${word}\\b`, 'i').test(timeRaw)) {
          hour = num;
          minute = /\bthirty\b/.test(timeRaw) ? 30 : 0;
          break;
        }
      }
    }
    if (/a\.?m\.?\b/.test(timeRaw)) meridiem = 'am';
    else if (/p\.?m\.?\b/.test(timeRaw)) meridiem = 'pm';
  }

  if (hour === null || hour < 1 || hour > 12 || minute < 0 || minute > 59) return null;

  // Infer business-hour meridiem when unstated: 7-11 -> AM, 12 or 1-6 -> PM.
  if (!meridiem) {
    meridiem = hour >= 7 && hour <= 11 ? 'am' : 'pm';
  }
  const hour24 = meridiem === 'am' ? (hour === 12 ? 0 : hour) : (hour === 12 ? 12 : hour + 12);
  const impossible = /\byesterday\b/i.test(utt) || hour24 < 7 || hour24 >= 21;
  const mm = String(minute).padStart(2, '0');
  const timeLabel = `${hour}:${mm} ${meridiem.toUpperCase()}`;
  const label = day ? `${day} at ${timeLabel} ${zoneLabel}` : `${timeLabel} ${zoneLabel}`;
  return { label, day, timeLabel, zoneLabel, explicitZone, hour24, impossible };
}
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?([2-9]\d{2})[\s.-]?(\d{4})/;
const EMAIL_SIMPLE_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;

/**
 * Inspect the conversation transcript & latest utterance to detect a confirmed
 * appointment with Don, along with callback time, phone, and email.
 */
export function extractAppointmentConfirmation(input: {
  transcript: string;
  lastUtterance: string;
  proposedSlots: [AppointmentSlot, AppointmentSlot];
  timeZone: string;
  defaultPhone?: string | null;
  existingEmail?: string | null;
}): ExtractedAppointment {
  const { transcript, lastUtterance, proposedSlots, timeZone, defaultPhone, existingEmail } = input;
  const zoneLabel = shortZoneLabel(timeZone || 'America/Chicago');
  const combined = `${transcript}\nThem: ${lastUtterance}`;

  // Extract phone & email from caller lines
  const callerText = combined
    .split('\n')
    .filter((l) => /^Them:/i.test(l.trim()))
    .map((l) => l.replace(/^Them:\s*/i, ''))
    .join(' ');
  const phoneMatch = callerText.match(PHONE_RE);
  const phone = phoneMatch ? `+1${phoneMatch[1]}${phoneMatch[2]}${phoneMatch[3]}` : (defaultPhone || null);
  const emailMatch = callerText.match(EMAIL_SIMPLE_RE);
  const email = emailMatch ? emailMatch[0].toLowerCase() : (existingEmail || null);

  // Check if Daniel already proposed slots or asked about a time
  const agentProposed = /\b(today at|tomorrow at|monday at|which (?:one|time) works|set (?:up|you up)|appointment|lock (?:that|it) in|don (?:call|reach) you)\b/i.test(transcript);

  const utt = lastUtterance.trim();
  const proposed = parseProposedCallbackTime(utt, timeZone || 'America/Chicago');
  const rawMatch = utt.match(TIME_EXPRESSION_RE);
  if (proposed && !proposed.impossible && (agentProposed || CONFIRM_YES_RE.test(utt) || /\b(at|tomorrow|today|am|pm|o'?clock|how about|what about)\b/i.test(utt))) {
    const raw = rawMatch ? rawMatch[0].replace(/\s+/g, ' ').trim() : '';
    const useRaw = raw && /\d/.test(raw) && /\b(?:am|pm|a\.m\.|p\.m\.)\b/i.test(raw);
    const label = useRaw ? (EXPLICIT_ZONE_RE.test(raw) ? raw : `${raw} ${proposed.zoneLabel}`) : proposed.label;
    return { confirmed: true, callbackAt: label, phone, email };
  }
  const timeMatch = utt.match(TIME_EXPRESSION_RE);
  if (timeMatch && (agentProposed || CONFIRM_YES_RE.test(utt) || /\b(at|tomorrow|today|am|pm|o'?clock)\b/i.test(utt))) {
    const raw = timeMatch[0].replace(/\s+/g, ' ').trim();
    const withZone = EXPLICIT_ZONE_RE.test(raw) ? raw : `${raw} ${zoneLabel}`;
    return { confirmed: true, callbackAt: withZone, phone, email };
  }

  if (agentProposed && CONFIRM_YES_RE.test(utt)) {
    if (/\b(second|2nd|later|afternoon|tomorrow)\b/i.test(utt) && !/\b(first|1st|today)\b/i.test(utt)) {
      return { confirmed: true, callbackAt: proposedSlots[1].label, phone, email };
    }
    if (/\b(first|1st|earlier|today|morning)\b/i.test(utt) || CONFIRM_YES_RE.test(utt)) {
      return { confirmed: true, callbackAt: proposedSlots[0].label, phone, email };
    }
  }

  return { confirmed: false, callbackAt: null, phone, email };
}

const REAL_SINGLE_WORD_GREETING_RE = /^(hello|hi|hey|yes|yeah|yep|yup|no|nope|speaking|yo|hola|good|morning|afternoon|thanks|thank|sure|okay|ok|alright|what|who|hold|wait|monday|tuesday|wednesday|thursday|friday|tomorrow|today)$/i;

/**
 * True when a transcript looks like ringback tone noise, single stray tokens,
 * numbers, or repeated-character tone artifacts (e.g. "0", "cé03", "towers",
 * ".", "BLEEEEEEEEEEEEEEEEEEEE") rather than real human speech.
 */
export function isRingbackOrToneJunk(text: string): boolean {
  const raw = text.trim();
  if (!raw) return true;
  if (/^beep[.!\s]*$/i.test(raw)) return false;
  // Pure punctuation or digits
  if (/^[^A-Za-z]+$/.test(raw)) return true;
  // Repeated-character tone noise (e.g. "BLEEEEEEEEEEEEEEEEEEEE")
  if (/([A-Za-z])\1{3,}/i.test(raw)) return true;
  const tokens = raw.split(/\s+/).filter(Boolean);
  if (tokens.length === 1) {
    const tok = tokens[0]!.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    if (!tok) return true;
    // Alphanumeric code / non-ASCII garble like "cé03" or "0"
    if (/\d/.test(tok) || /[^A-Za-z'’-]/.test(tok)) return true;
    if (REAL_SINGLE_WORD_GREETING_RE.test(tok)) return false;
    // Any other isolated single token (e.g. "towers") is treated as tone noise
    return true;
  }
  return false;
}

const SPOKEN_HOUR: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

function localParts(at: Date, timeZone: string): { year: number; month: number; day: number; weekday: number } {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });
  const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
  const weekdayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), weekday: weekdayMap[parts.weekday ?? ''] ?? 0 };
}

function zoneOffsetMs(at: Date, timeZone: string): number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - at.getTime();
}

function zonedLocalToDate(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset = zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess - offset);
}

function formatOffset(date: Date, timeZone: string): string {
  const offsetMin = Math.round(zoneOffsetMs(date, timeZone) / 60_000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  const local = localParts(date, timeZone);
  const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const tp = Object.fromEntries(timeFmt.formatToParts(date).map((x) => [x.type, x.value]));
  return `${local.year}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}T${tp.hour}:${tp.minute}:00${sign}${hh}:${mm}`;
}

/** Resolve a spoken callback time ("tomorrow at noon") to an ISO timestamp in the lead's local time zone. */
export function resolveCallbackTimestamp(
  text: string,
  at: Date,
  timeZone: string,
): { iso: string; spoken: string } | null {
  const t = text.toLowerCase();
  const dayMatch = t.match(/\b(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/);
  let hour: number | null = null;
  let minute = 0;
  let spokenTime = '';
  if (/\bnoon\b/.test(t)) { hour = 12; spokenTime = 'noon'; }
  else if (/\bmidnight\b/.test(t)) { hour = 0; spokenTime = 'midnight'; }
  else {
    const m = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\b/) || t.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(am|pm|o'?clock)?\b/);
    if (m) {
      const rawHour = /^\d/.test(m[1]!) ? Number(m[1]) : SPOKEN_HOUR[m[1]!]!;
      const meridiem = (m[3] || m[2] || '').replace(/\./g, '');
      hour = rawHour;
      if (m[2] && /^\d{2}$/.test(m[2]) && /^\d/.test(m[1]!)) minute = Number(m[2]);
      if (meridiem.startsWith('p') && hour < 12) hour += 12;
      if (meridiem.startsWith('a') && hour === 12) hour = 0;
      if (!meridiem && hour >= 1 && hour <= 7) hour += 12; // business callback default PM
      spokenTime = meridiem ? `${rawHour}${minute ? ':' + String(minute).padStart(2, '0') : ''} ${meridiem.startsWith('p') ? 'PM' : 'AM'}` : `${rawHour}${minute ? ':' + String(minute).padStart(2, '0') : ''}`;
    }
  }
  if (!dayMatch && hour === null) return null;
  const local = localParts(at, timeZone);
  let addDays = 0;
  const dayWord = dayMatch?.[1] ?? 'today';
  if (dayWord === 'tomorrow') addDays = 1;
  else if (dayWord !== 'today') {
    const names = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const target = names.indexOf(dayWord);
    addDays = (target - local.weekday + 7) % 7;
    if (addDays === 0) addDays = 7;
  }
  const base = new Date(Date.UTC(local.year, local.month - 1, local.day + addDays));
  const y = base.getUTCFullYear();
  const mo = base.getUTCMonth() + 1;
  const d = base.getUTCDate();
  const useHour = hour ?? 12;
  const instant = zonedLocalToDate(y, mo, d, useHour, minute, timeZone);
  const daySpoken = dayMatch ? dayWord : 'today';
  const spoken = spokenTime ? `${daySpoken} at ${spokenTime}` : daySpoken;
  return { iso: formatOffset(instant, timeZone), spoken };
}

const OFFICE_HOURS_LINE_RE = /\b(?:(?:regular|normal|office|business|store)\s+hours\s+(?:are|of)|(?:open|hours)\s+(?:monday|tuesday|wednesday|thursday|friday)\s+(?:through|thru|to|-)\s+(?:friday|saturday|sunday)|(?:monday|tuesday|wednesday|thursday|friday)\s+(?:through|thru|to)\s+(?:friday|saturday|sunday)|in\s+observance\s+of\s+(?:the\s+)?(?:christmas|holiday|thanksgiving|new\s+year))\b/i;

/** Extract a callback day mentioned by the caller (e.g. "Monday", "tomorrow"), ignoring recorded office hours. */
export function extractCallbackDay(text: string): string | null {
  if (OFFICE_HOURS_LINE_RE.test(text)) return null;
  const m = text.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+week)\b/i);
  if (!m) return null;
  const val = m[1]!.trim();
  return val.charAt(0).toUpperCase() + val.slice(1).toLowerCase();
}

const SHORT_GREETING_ONLY_RE = /^(hello|hi|hey|yes|yeah|yep|speaking|good morning|good afternoon|this is [a-z]+)[.!?,\s]*$/i;

/**
 * True when a human answered, Daniel started his opener or pitch, and the person
 * hung up before a real exchange (no substantive caller turns).
 */
export function isPickupHangupSession(session: SessionStatsRow): boolean {
  if (!session.answeredAt) return false;
  if (classifySessionVoicemail(session) !== null) return false;
  const outcome = (session.outcome ?? '').trim().toLowerCase();
  if (['voicemail', 'voicemail_no_message', 'appointment_set', 'interested', 'callback_requested', 'dnc', 'not_interested', 'wrong_contact', 'ivr', 'deposit_intent', 'quote_sent', 'closed'].includes(outcome)) {
    return false;
  }
  const transcript = (session.transcript ?? '').trim();
  if (!transcript) return false;
  const lines = transcript.split('\n').map((l) => l.trim()).filter(Boolean);
  const agentLines = lines.filter((l) => /^Agent:/i.test(l));
  if (agentLines.length === 0) return false;
  const callerLines = lines
    .filter((l) => /^Them:/i.test(l))
    .map((l) => l.replace(/^Them:\s*/i, '').trim())
    .filter(Boolean);
  if (callerLines.length === 0) return true;
  if (callerLines.length === 1) {
    const words = callerLines[0]!.split(/\s+/).filter(Boolean);
    if (words.length <= 4 && SHORT_GREETING_ONLY_RE.test(callerLines[0]!)) return true;
  }
  return false;
}

