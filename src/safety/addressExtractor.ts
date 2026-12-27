export const ADDRESS_FIELDS = ['line1', 'landmark', 'city', 'pincode'] as const;
export type AddressField = (typeof ADDRESS_FIELDS)[number];

export interface ExtractedAddress {
  line1?: string;
  landmark?: string;
  city?: string;
  pincode?: string;
  invalidPincodes: string[];
  missingFields: AddressField[];
  confidence: 'high' | 'low';
}

export interface AddressExtractionOptions {
  city?: string | undefined;
}

const KNOWN_CITIES = [
  'Bengaluru', 'Bangalore', 'Mumbai', 'Delhi', 'New Delhi', 'Chennai', 'Kolkata', 'Hyderabad',
  'Pune', 'Lucknow', 'Patna', 'Jaipur', 'Ahmedabad', 'Surat', 'Kanpur', 'Nagpur', 'Indore',
  'Bhopal', 'Coimbatore', 'Kochi', 'Chandigarh', 'Gurugram', 'Gurgaon', 'Noida', 'Ghaziabad',
];

const SIX_DIGIT_PATTERN = /(?<!\d)([1-9]\d{5})(?!\d)/g;
const FIVE_DIGIT_PATTERN = /(?<!\d)(\d{5})(?!\d)/g;

const LANDMARK_PATTERNS: RegExp[] = [
  /\b(?:near|opposite|behind|close\s+to|next\s+to|beside|landmark)\s*[:-]?\s*([^,;\n]+?)(?=\s*(?:,|;|\n|$|\b(?:pincode|pin|pin\s*code|पिनकोड|பின்கோடு)\b|\d{6}\b))/i,
  /([^,;\n]+?)\s+(?:ke\s+paas|ke\s+pas|ke\s+paas\s+mein|ke\s+bagal|के\s+पास|के\s+सामने|के\s+बगल(?:\s+में)?)(?=\s*(?:,|;|\n|$))/i,
  /([^,;\n]+?)\s*(?:அருகில்|எதிரில்|பக்கத்தில்)(?=\s*(?:,|;|\n|$))/i,
];

const PINCODE_KEYWORD_PATTERN =
  /(?:pincode|pin\s*code|pin|पिनकोड|पिन|பின்கோடு)\s*[:#-]?\s*(\d{4,6})/gi;

const ADDRESS_CUE_PATTERN =
  /\b(?:flat|apartment|apt|house|h\.?\s*no\.?|plot|sector|street|st\.?|road|rd\.?|lane|nagar|colony|enclave|vihar|marg|building|bldg|floor|block|phase|extension|park|ghar|makaan)\b|(?:फ्लैट|मकान|घर|गली|सड़क|कॉलोनी|सेक्टर|प्लॉट|नगर)|(?:வீடு|தெரு|நகர்|காலனி|செக்டர்|பிளாட்|சாலை)/i;

function cleanSpaces(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, '').trim();
}

function extractPincodeInfo(message: string): { pincode?: string; invalidPincodes: string[]; startIndex?: number } {
  const invalidPincodes: string[] = [];
  for (const match of message.matchAll(FIVE_DIGIT_PATTERN)) {
    if (match[1] !== undefined) invalidPincodes.push(match[1]);
  }
  let pincode: string | undefined;
  let startIndex: number | undefined;

  const keywordMatches = [...message.matchAll(PINCODE_KEYWORD_PATTERN)];
  for (const match of keywordMatches) {
    const candidate = match[1];
    if (candidate !== undefined && /^\d{6}$/.test(candidate)) {
      pincode = candidate;
      startIndex = match.index;
    } else if (candidate !== undefined && candidate.length < 6) {
      invalidPincodes.push(candidate);
      if (startIndex === undefined) startIndex = match.index;
    }
  }

  const sixMatches = [...message.matchAll(SIX_DIGIT_PATTERN)];
  const lastSix = sixMatches[sixMatches.length - 1];
  if (pincode === undefined && lastSix?.[1] !== undefined) {
    pincode = lastSix[1];
    startIndex = lastSix.index;
  } else if (pincode !== undefined && lastSix !== undefined) {
    // Prefer a later corrected standalone six-digit token in the same message.
    const keywordSixIndex = keywordMatches.find((match) => match[1] === pincode)?.index;
    if (keywordSixIndex !== undefined && lastSix.index > keywordSixIndex) {
      pincode = lastSix[1];
      startIndex = lastSix.index;
    }
  }
  if (pincode !== undefined) {
    // Remove pincode-length values from invalid candidates only if duplicated.
    const filtered = invalidPincodes.filter((value) => value !== pincode);
    return { pincode, invalidPincodes: filtered, ...(startIndex !== undefined ? { startIndex } : {}) };
  }
  return { invalidPincodes, ...(startIndex !== undefined ? { startIndex } : {}) };
}

function extractLandmark(message: string): { landmark?: string; startIndex?: number } {
  let best: { landmark: string; startIndex: number } | undefined;
  for (const pattern of LANDMARK_PATTERNS) {
    const match = pattern.exec(message);
    if (match === null || match.index === undefined) continue;
    const capture = match[1];
    if (capture === undefined) continue;
    let candidate = cleanSpaces(capture)
      .replace(/^(?:landmark|near|opposite|behind|close\s+to|next\s+to|beside)\s*[:-]?\s*/i, '')
      .replace(/\s+(?:ke\s+paas|ke\s+pas|ke\s+paas\s+mein|ke\s+bagal|के\s+पास|के\s+सामने|के\s+बगल(?:\s+में)?)\s*$/i, '')
      .replace(/\s*(?:அருகில்|எதிரில்|பக்கத்தில்)\s*$/i, '')
      .trim();
    candidate = cleanSpaces(candidate.replace(/\b(?:pincode|pin)\b.*$/i, '').replace(/(?:पिनकोड|பின்கோடு).*$/i, ''));
    if (candidate.length === 0 || candidate.length > 80) continue;
    if (/^\d{6}$/.test(candidate)) continue;
    const startIndex = match.index;
    if (best === undefined || startIndex < best.startIndex) {
      best = { landmark: candidate, startIndex };
    }
  }
  return best !== undefined ? { landmark: best.landmark, startIndex: best.startIndex } : {};
}

function extractLine1(message: string, stopIndex: number | undefined): string | undefined {
  let working = stopIndex !== undefined ? message.slice(0, stopIndex) : message;
  // Cut at pincode keywords if they appeared before the chosen stop index.
  working = working.replace(/(?:pincode|pin\s*code|pin|पिनकोड|पिन|பின்கோடு)\s*[:#-]?.*$/i, '');
  // Drop introductory sentences (e.g. "The address is wrong. It is ...", "पता गलत है। ...").
  const sentenceParts = working
    .split(/(?:[.!?।]\s+|\n+)/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (sentenceParts.length > 1) working = sentenceParts[sentenceParts.length - 1] ?? working;
  working = working
    .replace(/^(?:full\s+address|address|it\s+is|it's|this\s+is|पता|முகவரி)\s*[:-]?\s*/i, '')
    .replace(/^(?:full\s+address)\s*[:-]?\s*/i, '');
  if (working.includes(':')) {
    const afterColon = working.slice(working.lastIndexOf(':') + 1).trim();
    if (afterColon.length > 0) working = afterColon;
  }
  const line = cleanSpaces(working);
  if (line.length < 2 || line.length > 220) return undefined;
  if (/^[\d\s,.-]+$/.test(line)) return undefined; // only numbers/punctuation (e.g. pincode correction)
  if (!/\d/.test(line) && !ADDRESS_CUE_PATTERN.test(line)) return undefined;
  return line;
}

function detectCity(message: string, providedCity: string | undefined): string | undefined {
  if (providedCity !== undefined && providedCity.trim().length > 0) return providedCity.trim();
  const match = KNOWN_CITIES.find((city) => new RegExp(`\\b${city}\\b`, 'i').test(message));
  return match;
}

export function extractAddressFromMessage(
  message: string,
  options: AddressExtractionOptions = {},
): ExtractedAddress {
  const pincodeInfo = extractPincodeInfo(message);
  const landmarkInfo = extractLandmark(message);
  const stopCandidates = [
    landmarkInfo.startIndex,
    pincodeInfo.startIndex,
  ].filter((value): value is number => value !== undefined);
  const stopIndex = stopCandidates.length > 0 ? Math.min(...stopCandidates) : undefined;
  const line1 = extractLine1(message, stopIndex);
  const city = detectCity(message, options.city);

  const result: ExtractedAddress = {
    invalidPincodes: pincodeInfo.invalidPincodes,
    missingFields: [],
    confidence: 'low',
  };
  if (line1 !== undefined) result.line1 = line1;
  if (landmarkInfo.landmark !== undefined) result.landmark = landmarkInfo.landmark;
  if (city !== undefined) result.city = city;
  if (pincodeInfo.pincode !== undefined) result.pincode = pincodeInfo.pincode;

  result.missingFields = ADDRESS_FIELDS.filter((field) => result[field] === undefined);
  result.confidence = result.missingFields.length === 0 ? 'high' : 'low';
  return result;
}

export function mergeAddressExtractions(
  previous: ExtractedAddress | undefined,
  next: ExtractedAddress,
): ExtractedAddress {
  const merged: ExtractedAddress = {
    invalidPincodes: [...new Set([...(previous?.invalidPincodes ?? []), ...next.invalidPincodes])],
    missingFields: [],
    confidence: 'low',
  };
  const line1 = next.line1 ?? previous?.line1;
  const landmark = next.landmark ?? previous?.landmark;
  const city = next.city ?? previous?.city;
  const pincode = next.pincode ?? previous?.pincode;
  if (line1 !== undefined) merged.line1 = line1;
  if (landmark !== undefined) merged.landmark = landmark;
  if (city !== undefined) merged.city = city;
  if (pincode !== undefined) merged.pincode = pincode;
  merged.missingFields = ADDRESS_FIELDS.filter((field) => merged[field] === undefined);
  merged.confidence = merged.missingFields.length === 0 ? 'high' : 'low';
  return merged;
}

export function extractAddressFromTurns(
  turns: readonly string[],
  options: AddressExtractionOptions = {},
): ExtractedAddress {
  let accumulated: ExtractedAddress | undefined;
  for (const turn of turns) {
    const extracted = extractAddressFromMessage(turn, options);
    accumulated = mergeAddressExtractions(accumulated, extracted);
  }
  return (
    accumulated ?? {
      invalidPincodes: [],
      missingFields: [...ADDRESS_FIELDS],
      confidence: 'low',
    }
  );
}
