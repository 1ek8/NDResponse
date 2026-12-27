import type { SupportedLanguage } from '../config/brands.js';

const DEVANAGARI = /[\u0900-\u097F]/;
const TAMIL = /[\u0B80-\u0BFF]/;
const LATIN = /[A-Za-z]/;

export function hasDevanagari(text: string): boolean {
  return DEVANAGARI.test(text);
}

export function hasTamil(text: string): boolean {
  return TAMIL.test(text);
}

/**
 * Lightweight script expectations for the fixed four variants:
 * - hi must be Devanagari
 * - ta must be Tamil script
 * - en / hinglish must be Latin script (hinglish stays Roman-script Hindi; no transliteration layer)
 */
export function matchesScript(text: string, language: SupportedLanguage): boolean {
  if (text.trim().length === 0) return false;
  switch (language) {
    case 'hi':
      return hasDevanagari(text);
    case 'ta':
      return hasTamil(text);
    case 'en':
    case 'hinglish':
      return LATIN.test(text) && !hasDevanagari(text) && !hasTamil(text);
  }
}

const HINGLISH_HINTS = new Set([
  'hai', 'hain', 'nahi', 'nahin', 'haan', 'ha', 'kya', 'kaise', 'kaisa', 'mera', 'meri', 'mere',
  'aap', 'aapka', 'aapki', 'ghar', 'galat', 'sahi', 'kal', 'parso', 'chahiye', 'karo', 'karna',
  'kijiye', 'bhejo', 'bhejna', 'paas', 'mein', 'mat', 'bhai', 'sir', 'madam', 'dhanyavad',
  'kripya', 'wala', 'wali', 'thoda', 'abhi', 'baad', 'subah', 'shaam', 'raat', 'ke', 'ki', 'ka',
]);

export function looksLikeHinglish(text: string): boolean {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0);
  let hints = 0;
  for (const token of tokens) {
    if (HINGLISH_HINTS.has(token)) hints += 1;
  }
  return hints >= 1 && LATIN.test(text);
}

/**
 * Detect the reply variant from the current customer message, limited to the fixed four.
 * Native scripts win; otherwise Hinglish hints win; otherwise use the conversation fallback.
 */
export function detectLanguageVariant(
  text: string,
  fallback?: SupportedLanguage | null,
): SupportedLanguage {
  if (hasDevanagari(text)) return 'hi';
  if (hasTamil(text)) return 'ta';
  if (looksLikeHinglish(text)) return 'hinglish';
  if (fallback === 'en' || fallback === 'hinglish' || fallback === 'hi' || fallback === 'ta') {
    // If fallback is a native-script language but the customer wrote Latin text, use Hinglish.
    if (fallback === 'hi' || fallback === 'ta') return 'hinglish';
    return fallback;
  }
  return LATIN.test(text) ? 'en' : 'hinglish';
}
