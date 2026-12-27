const STOP_PATTERNS: RegExp[] = [
  /^(?:please\s+)?stop(?:\s+please)?[\s.!]*$/i,
  /\bstop\s+(?:messaging|texting|contacting|sending|all)\b/i,
  /\bunsubscribe\b/i,
  /\bopt[\s-]?out\b/i,
  /\bremove\s+me\b/i,
  /\bdo\s+not\s+(?:message|text|contact|call|send)\b/i,
  /\bdon'?t\s+(?:message|text|contact|call|send)\b/i,
  /\bno\s+more\s+(?:messages|texts|calls)\b/i,
  /\b(?:mat|na)\s+(?:bhejo|bhejna|bhejiye|karo|kijiye|message\s+karo|text\s+karo)\b/i,
  /\bmessage\s+mat\s+karo\b/i,
  /\bband\s+karo\b/i,
  /\b(?:mujhe\s+)?(?:aur\s+)?message\s+nahi\b/i,
  /(?:^|\s)(?:स्टॉप|बंद\s+करो|मत\s+भेजो|मत\s+भेजिए|संदेश\s+मत\s+भेजो|और\s+संदेश\s+नहीं)(?:\s|$|[।,.!?])/u,
  /(?:^|\s)(?:நிறுத்து|நிறுத்துங்கள்|நிறுத்தவும்|அனுப்பாதீர்கள்|செய்தி\s+அனுப்பாதீர்கள்|வேண்டாம்\s+அனுப்ப)(?:\s|$|[.,!?])/u,
];

/**
 * Deterministic, fail-safe STOP/opt-out phrase detector for the four supported variants.
 * Conservative: clear opt-out phrases only, so "bus stop" style mentions do not opt out.
 */
export function detectStop(message: string): boolean {
  const normalized = message.normalize('NFC').trim();
  if (normalized.length === 0) return false;
  // Remove benign delivery phrases that contain the word "stop" before matching.
  const sanitized = normalized.replace(/\b(?:bus|auto|metro|train|traffic)\s+stop\b/gi, ' ');
  return isExactStopWord(sanitized) || STOP_PATTERNS.some((pattern) => pattern.test(sanitized));
}

export function isExactStopWord(message: string): boolean {
  return /^(?:please\s+)?(?:stop|unsubscribe|opt[\s-]?out|स्टॉप|நிறுத்து)(?:\s+please)?[\s.!]*$/i.test(
    message.trim(),
  );
}
