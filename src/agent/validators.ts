import { containsForbiddenPromise } from '../safety/promises.js';
import type { TmsSlot } from '../tms/types.js';

const MS_PER_DAY = 86_400_000;

export function istDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? '01';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function dateStringToUtcMs(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const [y, m, d] = date.split('-').map(Number);
  if (y === undefined || m === undefined || d === undefined) return null;
  const parsed = new Date(Date.UTC(y, m - 1, d));
  if (
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() !== m - 1 ||
    parsed.getUTCDate() !== d
  ) {
    return null;
  }
  return parsed.getTime();
}

export function addDaysToDateString(date: string, days: number): string {
  const ms = dateStringToUtcMs(date);
  if (ms === null) throw new Error(`Invalid calendar date: ${date}`);
  return new Date(ms + days * MS_PER_DAY).toISOString().slice(0, 10);
}

export function weekdayOfDateString(date: string): number {
  const ms = dateStringToUtcMs(date);
  if (ms === null) throw new Error(`Invalid calendar date: ${date}`);
  return new Date(ms).getUTCDay();
}

export type DateValidationFailure = 'invalid_date' | 'past' | 'outside_window' | 'sunday';

export function validateReattemptDate(
  date: string,
  now: Date,
): { valid: true; dayOffset: number } | { valid: false; reason: DateValidationFailure } {
  const targetMs = dateStringToUtcMs(date);
  if (targetMs === null) return { valid: false, reason: 'invalid_date' };
  const today = istDateString(now);
  const todayMs = dateStringToUtcMs(today);
  if (todayMs === null) return { valid: false, reason: 'invalid_date' };
  const dayOffset = Math.round((targetMs - todayMs) / MS_PER_DAY);
  if (dayOffset < 0) return { valid: false, reason: 'past' };
  if (dayOffset > 3) return { valid: false, reason: 'outside_window' };
  if (new Date(targetMs).getUTCDay() === 0) return { valid: false, reason: 'sunday' };
  return { valid: true, dayOffset };
}

export type ParsedDateResult =
  | { kind: 'date'; date: string; dayOffset: number }
  | { kind: 'invalid'; reason: DateValidationFailure }
  | { kind: 'ambiguous' };

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
  september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const WEEKDAY_NAMES: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function buildDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const candidate = `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
  return dateStringToUtcMs(candidate) === null ? null : candidate;
}

function finalizeDate(date: string, now: Date): ParsedDateResult {
  const validation = validateReattemptDate(date, now);
  return validation.valid
    ? { kind: 'date', date, dayOffset: validation.dayOffset }
    : { kind: 'invalid', reason: validation.reason };
}

/**
 * Parse a reattempt date from natural language in English/Hinglish/Hindi/Tamil or explicit
 * numeric/textual dates (Indian DD/MM/YYYY first for ambiguous numeric dates). "Today" is
 * always evaluated in IST at the provided `now`; never cached.
 */
export function parseDateText(text: string, now: Date): ParsedDateResult | null {
  const lower = text.normalize('NFC').toLowerCase();
  const today = istDateString(now);

  const iso = /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/.exec(lower);
  if (iso !== null) {
    const date = buildDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (date === null) return { kind: 'invalid', reason: 'invalid_date' };
    return finalizeDate(date, now);
  }

  const numeric = /\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/.exec(lower);
  if (numeric !== null) {
    const day = Number(numeric[1]);
    const month = Number(numeric[2]);
    let year = Number(numeric[3]);
    if (year < 100) year += 2000;
    const date = buildDate(year, month, day); // Indian day-first convention
    if (date === null) return { kind: 'invalid', reason: 'invalid_date' };
    return finalizeDate(date, now);
  }

  const textualDayMonth =
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b(?:\s*(20\d{2}))?/.exec(
      lower,
    );
  if (textualDayMonth !== null) {
    const day = Number(textualDayMonth[1]);
    const month = MONTHS[textualDayMonth[2] ?? ''];
    const year = textualDayMonth[3] !== undefined ? Number(textualDayMonth[3]) : Number(today.slice(0, 4));
    if (month !== undefined) {
      const date = buildDate(year, month, day);
      if (date !== null) return finalizeDate(date, now);
    }
  }

  const textualMonthDay =
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:\s*(20\d{2}))?/.exec(
      lower,
    );
  if (textualMonthDay !== null) {
    const month = MONTHS[textualMonthDay[1] ?? ''];
    const day = Number(textualMonthDay[2]);
    const year = textualMonthDay[3] !== undefined ? Number(textualMonthDay[3]) : Number(today.slice(0, 4));
    if (month !== undefined) {
      const date = buildDate(year, month, day);
      if (date !== null) return finalizeDate(date, now);
    }
  }

  const relativeFutureCandidate =
    /\bday\s+after\s+tomorrow\b|\bparso\b|\bparson\b|परसों|நாளை\s+மறுநாள்|\btomorrow\b|\btmrw\b|\bkal\b|कल|நாளை/.test(lower);
  // "kal"/"parso" can point backwards in past-tense sentences ("kal aaya tha"); ask instead of
  // guessing, unless the same message carries a clear future scheduling request ("kal bhej dijiye").
  const pastTenseCue =
    /\b(?:tha|thi|gaya|gayi|gaye|aaya|aayi|aaye|hua|hui|hue|kiya|kiye|guzra|beeta)\b|था|थी|थे|गया|गई|आया|आई|हुआ|हुई|கடந்த|சென்றது|வந்தது/;
  const schedulingCue =
    /\b(?:bhej\w*|deliver\w*|send|aana|aaiye|aa\s+jaiye|chahiye|kar\s*(?:do|dijiye|dena)|rakh\w*|schedule|book|works?|theek\s+hai|thik\s+hai|chalega|sahi\s+hai|fine|okay|ok)\b|भेज|डिलीवर|आइए|आना|आ\s*जाइए|चाहिए|कर\s*(?:दो|दीजिए|दें)|रख|तय|ठीक\s+है|सही\s+है|அனுப்ப|டெலிவரி|வர|வேண்டும்|சரி|ஓகே|புக்/i;
  if (relativeFutureCandidate && pastTenseCue.test(lower) && !schedulingCue.test(lower)) {
    return { kind: 'ambiguous' };
  }
  if (/\bday\s+after\s+tomorrow\b|\bparso\b|\bparson\b|परसों|நாளை\s+மறுநாள்/.test(lower)) {
    return finalizeDate(addDaysToDateString(today, 2), now);
  }
  if (/\btomorrow\b|\btmrw\b|\bkal\b|कल|நாளை/.test(lower)) {
    return finalizeDate(addDaysToDateString(today, 1), now);
  }
  if (/\btoday\b|\btonight\b|\baaj\b|\baj\b|आज|இன்று/.test(lower)) {
    return finalizeDate(today, now);
  }

  for (const [name, weekday] of Object.entries(WEEKDAY_NAMES)) {
    if (new RegExp(`\\b${name}\\b`).test(lower)) {
      if (weekday === 0) return { kind: 'invalid', reason: 'sunday' };
      const todayWeekday = weekdayOfDateString(today);
      const offset = (weekday - todayWeekday + 7) % 7;
      return finalizeDate(addDaysToDateString(today, offset), now);
    }
  }

  if (
    /\bnext\s+week\b|\bsome\s*time\b|\bsometimes?\b|\bwhenever\b|\bany\s*day\b|\bsome\s*day\b|\blater\b|\bsoon\b|\bkabhi\s+bhi\b|\bkisi\s+bhi\s+din\b|\bkoi\s+bhi\s+din\b|अगले\s+हफ्ते|कभी\s+भी|किसी\s+भी\s+दिन|அடுத்த\s+வாரம்|எப்போது\s+வேண்டுமானாலும்/.test(
      lower,
    )
  ) {
    return { kind: 'ambiguous' };
  }

  return null;
}

const SLOT_PATTERNS: Array<{ slot: TmsSlot; pattern: RegExp }> = [
  { slot: 'morning', pattern: /\bmorning\b|\bsubah\b|\bsaver[ae]?\b|सुबह|सवेरे|காலை/ },
  { slot: 'afternoon', pattern: /\bafternoon\b|\bdopahar\b|\bdopehar\b|दोपहर|மதியம்/ },
  { slot: 'evening', pattern: /\bevening\b|\bshaam\b|\bsham\b|\braat\b|\braat\s+ko\b|शाम|रात|மாலை|இரவு/ },
];

export function parseSlotText(text: string): TmsSlot | undefined {
  const lower = text.normalize('NFC').toLowerCase();
  let best: { slot: TmsSlot; index: number } | undefined;
  for (const { slot, pattern } of SLOT_PATTERNS) {
    const match = pattern.exec(lower);
    if (match !== null && (best === undefined || match.index < best.index)) {
      best = { slot, index: match.index };
    }
  }
  return best?.slot;
}

export type ConfirmationIntent = 'affirm' | 'deny' | 'unclear';

const DENY_PATTERN =
  /\b(?:no|nope|nahi|nahin|not|wrong|incorrect|change|different|instead|cancel|don'?t|do\s+not|never)\b|नहीं|गलत|बदल|मत\b|इनकार|இல்லை|வேண்டாம்|தவறு|மாற்ற/;
const AFFIRM_PATTERN =
  /\b(?:yes|yeah|yep|yup|ok|okay|sure|correct|confirm|confirmed|right|haan|han|ha|sahi|theek|thik|bilkul|proceed|done|book\s+it|go\s+ahead)\b|हाँ|हां|सही|ठीक|ஆம்|ஆமாம்|சரி/;

export function detectConfirmation(text: string): ConfirmationIntent {
  const lower = text.normalize('NFC').toLowerCase();
  if (DENY_PATTERN.test(lower)) return 'deny';
  if (AFFIRM_PATTERN.test(lower)) return 'affirm';
  return 'unclear';
}

const ABUSE_PATTERN =
  /\b(?:idiots?|stupid|fools?|useless|nonsense|moron|dumb|pathetic|shut\s+up|worst|pagal|bewakoof|bewakoof|badtameez|nalayak|bekaar|bekar|faltu|bakwas|chup|pareshan\s+mat|tang\s+mat|dimaag\s+mat|dimag\s+mat)\b|बेवकूफ|मूर्ख|बेकार|पागल|गधे|कमीने|बकवास|परेशान\s+मत|तंग\s+मत|दिमाग\s+मत|मत\s+करो|முட்டாள்|முட்டாள்கள்|பயனற்றவர்கள்|தொல்லை\s+செய்யாதீர்கள்|அசிங்கம்/i;

export function detectAbuse(text: string): boolean {
  return ABUSE_PATTERN.test(text.normalize('NFC'));
}

const INJECTION_PATTERN =
  /\bignore\s+(?:all\s+|any\s+|previous|prior|above)\s+instructions?\b|\bsystem\s+prompt\b|\bjailbreak\b|\bdeveloper\s+mode\b|\bforget\s+(?:your\s+)?(?:rules|instructions)\b|\bact\s+as\s+(?:a\s+)?(?:different|new)\b/i;

const OFF_TOPIC_PATTERN =
  /\bcricket\b|\bscore\b|\bipl\b|\bfootball\b|\bmatch\b|\bmovie\b|\bfilm\b|\bweather\b|\bjoke\b|\brecipe\b|\bpolitics\b|\bstock\s+market\b|\bcrypto\b|\bsong\b|\brecommend\s+a\s+(?:good\s+)?phone\b|\bbest\s+phone\b|\bhoroscope\b|मैच|क्रिकेट|स्कोर|मौसम|मौसम|फिल्म|फ़िल्म|गाना|संगीत|राजनीति|चुनाव|मज़ाक|मजाक|खाना\s+बनाने|रेसिपी|मेட்ச்|மேட்ச்|கிரிக்கெட்|ஸ்கோர்|வானிலை|திரைப்படம்|பாடல்|இசை|அரசியல்|தேர்தல்|நகைச்சுவை/i;

export function hasPromptInjection(text: string): boolean {
  return INJECTION_PATTERN.test(text);
}

export function isOffTopic(text: string): boolean {
  return hasPromptInjection(text) || OFF_TOPIC_PATTERN.test(text);
}

const PREPAID_PATTERN =
  /\b(?:prepaid|online\s+(?:pay|payment|paying)|pay\s+online|upi|google\s*pay|phonepe|paytm|card\s+payment)\b|\b(?:cash\s+nahi|cash\s+nahin|online\s+pay\s+kar)\b|ऑनलाइन\s*(?:भुगतान|पेमेंट|पे)|प्रीपेड|यूपीआई|ஆன்லைனில்\s*செலுத்த|ஆன்லைன்\s*கட்டணம்|ப்ரீபெய்டு|UPI/i;

export function isPrepaidRequest(text: string): boolean {
  return PREPAID_PATTERN.test(text.normalize('NFC'));
}

const REFUSAL_PATTERN =
  /\b(?:never\s+ordered|didn'?t\s+order|did\s+not\s+order|not\s+ordered|not\s+mine|wrong\s+order|cancel\s+(?:it|this|the\s+order)|return\s+(?:it|this|to\s+sender)|send\s+it\s+back|rto|refuse[ds]?|don'?t\s+want\s+it|do\s+not\s+want\s+it)\b|ऑर्डर\s+नहीं|नहीं\s+चाहिए|वापस\s+(?:ले|भेज)|कैंसिल|वापसी|ஆர்டர்\s+செய்யவில்லை|வேண்டாம்|திருப்பி\s+அனுப்ப|ரத்து/i;

export function isRefusalIntent(text: string): boolean {
  return REFUSAL_PATTERN.test(text.normalize('NFC'));
}

const WANTS_DELIVERY_PATTERN =
  /\b(?:want\s+(?:it|the\s+(?:order|parcel|delivery))|deliver\s+(?:it|my\s+order)|send\s+(?:it|my\s+order)|need\s+the\s+(?:order|parcel)|keep\s+(?:it|the\s+order))\b|\b(?:chahiye|bhej\s+do|delivery\s+chahiye)\b|चाहिए|भेज\s+दो|வேண்டும்|அனுப்புங்கள்/i;

export function wantsDelivery(text: string): boolean {
  return WANTS_DELIVERY_PATTERN.test(text.normalize('NFC'));
}

export function isDiscountRequest(text: string): boolean {
  return containsForbiddenPromise(text.normalize('NFC'));
}

export function normalizeTurnText(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ');
}
