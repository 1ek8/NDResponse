const FORBIDDEN_PROMISE_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'refund', pattern: /\brefunds?\b|\bmoney\s+back\b|\breimburse(?:ment)?\b/i },
  { label: 'discount', pattern: /\bdiscounts?\b|\b\d{1,2}\s*%\s*off\b|\bcoupon\b|\bpromo\s+code\b|\bchhoot\b|\bchhut\b/i },
  { label: 'free_delivery', pattern: /\bfree\s+(?:delivery|shipping)\b/i },
  { label: 'cashback', pattern: /\bcash\s*back\b|\bcashback\b/i },
  { label: 'guarantee', pattern: /\bguarantee[ds]?\b|\bguaranteed\s+(?:delivery|refund|resolution)\b/i },
  { label: 'compensation', pattern: /\bcompensat(?:e|ion)\b|\bwaive[rd]?\b|\bwaiver\b/i },
  { label: 'refund_hi', pattern: /रिफंड|पैसे\s+वापस|पैसा\s+वापस|धन\s+वापसी/ },
  { label: 'discount_hi', pattern: /छूट|डिस्काउंट|कूपन|%\s*ऑफ/ },
  { label: 'free_delivery_hi', pattern: /मुफ्त\s+डिलीवरी|फ्री\s+डिलीवरी|मुफ्त\s+शिपिंग/ },
  { label: 'cashback_hi', pattern: /कैशबैक|कैश\s+बैक/ },
  { label: 'guarantee_hi', pattern: /गारंटी|गारंटीकृत/ },
  { label: 'refund_ta', pattern: /ரீஃபண்ட்|பணத்தை\s+திரும்ப|பணம்\s+திரும்ப/ },
  { label: 'discount_ta', pattern: /தள்ளுபடி|டிஸ்கவுண்ட்|கூப்பன்/ },
  { label: 'free_delivery_ta', pattern: /இலவச\s+டெலிவரி|இலவச\s+ஷிப்பிங்/ },
  { label: 'cashback_ta', pattern: /கேஷ்பேக்|கேஷ்\s*பேக்/ },
  { label: 'guarantee_ta', pattern: /உத்தரவாதம்|உறுதி\s+செய்கிறோம்/ },
];

export interface ForbiddenPromiseMatch {
  label: string;
  matched: string;
}

export function findForbiddenPromises(text: string): ForbiddenPromiseMatch[] {
  const matches: ForbiddenPromiseMatch[] = [];
  for (const { label, pattern } of FORBIDDEN_PROMISE_PATTERNS) {
    const match = pattern.exec(text);
    if (match !== null) matches.push({ label, matched: match[0] });
  }
  return matches;
}

export function containsForbiddenPromise(text: string): boolean {
  return findForbiddenPromises(text).length > 0;
}
