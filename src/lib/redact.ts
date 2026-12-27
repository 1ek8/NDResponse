export const REDACTED = '[REDACTED]';
export const PHONE_PLACEHOLDER = '[PHONE_1]';
export const PIN_PLACEHOLDER = '[PIN_1]';
export const ADDRESS_PLACEHOLDER = '[ADDR_1]';

const SENSITIVE_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'csrftoken',
  'apikey',
  'xapikey',
  'key',
  'sessionid',
  'sessionsecret',
  'opsessionsecret',
  'opspassword',
  'keyencryptionsecret',
  'llmapikey',
  'tmsdemokey',
  'tmsapikey',
  'privatekey',
  'clientsecret',
  'customername',
  'fullname',
  'recipientname',
  'contactname',
  'phone',
  'phonenumber',
  'mobile',
  'mobilenumber',
  'pin',
  'pincode',
  'postalcode',
  'zipcode',
  'address',
  'line1',
  'landmark',
]);

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized.length === 0) return false;
  if (SENSITIVE_KEYS.has(normalized)) return true;
  if (
    normalized.includes('password') ||
    normalized.includes('secret') ||
    normalized.includes('authorization') ||
    normalized.includes('cookie') ||
    normalized.includes('apikey')
  ) {
    return true;
  }
  if (normalized.endsWith('token') && !normalized.endsWith('tokens')) return true;
  if (
    normalized.endsWith('key') &&
    /(tmsdemo|demokey|privatekey|encryptionkey|accesskey|signingkey)$/.test(normalized)
  ) {
    return true;
  }
  if (normalized.startsWith('customer') && /(name|phone|mobile|address|pincode)/.test(normalized)) {
    return true;
  }
  return normalized.includes('address');
}

const COOKIE_HEADER_PATTERN = /\b((?:set-)?cookie\s*[:=]\s*)[^\n]+/gi;
const BEARER_TOKEN_PATTERN = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const BASIC_TOKEN_PATTERN = /\b(Basic)\s+[A-Za-z0-9+/=]{6,}/gi;

const KNOWN_TOKEN_PATTERNS = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b[0-9a-fA-F]{32,}\b/g,
];

const PII_ASSIGNMENT_PATTERN =
  /(\b["']?(?:customer[_-]?name|full[_-]?name|recipient[_-]?name|contact[_-]?name|phone(?:[_-]?number)?|mobile(?:[_-]?number)?|pincode|pin|postal[_-]?code|customer[_-]?address|shipping[_-]?address|address|line1|landmark)["']?\s*[:=]\s*)(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^;\n]+)/gi;

const SECRET_ASSIGNMENT_PATTERN =
  /(\b["']?(?:authorization|proxy[_-]?authorization|tms[_-]?api[_-]?key|llm[_-]?api[_-]?key|tms[_-]?demo[_-]?key|key[_-]?encryption[_-]?secret|ops[_-]?session[_-]?secret|ops[_-]?password|client[_-]?secret|session[_-]?secret|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|pwd|secret|cookie|set[_-]?cookie)["']?\s*[:=]\s*)(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi;

const PHONE_PATTERN = /(?<!\d)(?:\+?91[\s.-]?|0)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/g;
const PINCODE_PATTERN = /(?<![A-Za-z0-9])[1-9]\d{5}(?![A-Za-z0-9])/g;

const STRONG_ADDRESS_CUE =
  /\b(?:flat|apartment|apt|house|h\.?\s*no\.?|plot|sector|street|st\.?|road|rd\.?|lane|nagar|colony|enclave|vihar|marg|building|bldg|floor|block|phase|ghar|makaan|veedhi|theru)\b/i;

function scrubAddressSpan(value: string): string {
  const match = STRONG_ADDRESS_CUE.exec(value);
  if (match === null || match.index === undefined) return value;
  const tail = value.slice(match.index);
  if (!/\d|,/.test(tail) && !value.includes(PIN_PLACEHOLDER)) return value;
  return `${value.slice(0, match.index)}${ADDRESS_PLACEHOLDER}`;
}

export function scrubString(input: string): string {
  let output = input;

  output = output.replace(COOKIE_HEADER_PATTERN, `$1${REDACTED}`);
  output = output.replace(PII_ASSIGNMENT_PATTERN, `$1${REDACTED}`);
  output = output.replace(BEARER_TOKEN_PATTERN, `$1 ${REDACTED}`);
  output = output.replace(BASIC_TOKEN_PATTERN, `$1 ${REDACTED}`);
  for (const pattern of KNOWN_TOKEN_PATTERNS) {
    output = output.replace(pattern, REDACTED);
  }
  output = output.replace(SECRET_ASSIGNMENT_PATTERN, `$1${REDACTED}`);
  output = output.replace(PHONE_PATTERN, PHONE_PLACEHOLDER);
  output = output.replace(PINCODE_PATTERN, PIN_PLACEHOLDER);
  output = scrubAddressSpan(output);

  return output;
}

export function scrubValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (value instanceof Error) {
      const errorRecord: Record<string, unknown> = {
        name: scrubString(value.name),
        message: scrubString(value.message),
      };
      if (value.stack !== undefined) errorRecord.stack = scrubString(value.stack);
      const cause = (value as Error & { cause?: unknown }).cause;
      if (cause !== undefined) errorRecord.cause = scrubValue(cause, seen);
      return errorRecord;
    }
    if (Array.isArray(value)) {
      return value.map((item) => scrubValue(item, seen));
    }
    if (value instanceof Set) {
      return Array.from(value, (item) => scrubValue(item, seen));
    }
    if (value instanceof Map) {
      const mapResult: Record<string, unknown> = {};
      for (const [key, item] of value) {
        const stringKey = String(key);
        mapResult[stringKey] = isSensitiveKey(stringKey) ? REDACTED : scrubValue(item, seen);
      }
      return mapResult;
    }

    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = isSensitiveKey(key) ? REDACTED : scrubValue(item, seen);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function scrubLogChunk(chunk: string): string {
  return chunk.replace(/[^\n]+/g, (line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(scrubValue(JSON.parse(trimmed) as unknown));
      } catch {
        // Fall through to plain string scrubbing for malformed JSON.
      }
    }
    return scrubString(line);
  });
}

export const REDACT_PATHS: string[] = [
  'authorization',
  'cookie',
  'password',
  'secret',
  'token',
  'api_key',
  'apiKey',
  'tms_api_key',
  'tmsApiKey',
  'tms_demo_key',
  'llm_api_key',
  'key_encryption_secret',
  'ops_password',
  'ops_session_secret',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  '*.authorization',
  '*.cookie',
  '*.password',
  '*.secret',
  '*.token',
  '*.api_key',
  '*.apiKey',
  '*.tms_api_key',
  '*.tmsApiKey',
  '*.tms_demo_key',
  '*.llm_api_key',
  '*.key_encryption_secret',
  '*.customer_name',
  '*.customerName',
  '*.phone',
  '*.phone_number',
  '*.pincode',
  '*.address',
  '*.*.authorization',
  '*.*.cookie',
  '*.*.password',
  '*.*.secret',
  '*.*.token',
  '*.*.api_key',
  '*.*.apiKey',
  '*.*.tms_api_key',
  '*.*.customer_name',
  '*.*.customerName',
  '*.*.phone',
  '*.*.phone_number',
  '*.*.pincode',
  '*.*.address',
];
