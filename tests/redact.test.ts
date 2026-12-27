import { describe, expect, it } from 'vitest';
import {
  ADDRESS_PLACEHOLDER,
  PHONE_PLACEHOLDER,
  PIN_PLACEHOLDER,
  REDACTED,
  isSensitiveKey,
  scrubLogChunk,
  scrubString,
  scrubValue,
} from '../src/lib/redact.js';

describe('sensitive key detection', () => {
  it.each([
    'authorization',
    'Authorization',
    'tms_api_key',
    'tms-api-key',
    'tmsApiKey',
    'TMS_API_KEY',
    'TMS_DEMO_KEY',
    'LLM_API_KEY',
    'OPS_PASSWORD',
    'keyEncryptionSecret',
    'OPS_SESSION_SECRET',
    'set-cookie',
    'access_token',
    'x-api-key',
    'customer_name',
    'customerName',
    'phone',
    'phone_number',
    'pincode',
    'address_line1',
    'landmark',
  ])('treats %s as sensitive', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    'key_hash',
    'key_hash_prefix',
    'idempotency_key',
    'prompt_tokens',
    'completion_tokens',
    'route',
    'status',
    'request_id',
    'msg',
    'name',
  ])('does not redact non-sensitive operational field %s', (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });
});

describe('scrubString', () => {
  it('leaves ordinary operational text unchanged', () => {
    const text = 'request 123e4567-e89b-12d3-a456-426614174000 completed with status 200 in 15ms';
    expect(scrubString(text)).toBe(text);
    expect(scrubString('order 12345 confirmed')).toBe('order 12345 confirmed');
  });

  it.each([
    '+91 98765 43210',
    '9876543210',
    '98765-43210',
    '+919876543210',
    '098765 43210',
  ])('scrubs Indian phone number %s', (phone) => {
    const result = scrubString(`Call ${phone} now`);
    expect(result).not.toMatch(/98765|43210/);
    expect(result).toContain(PHONE_PLACEHOLDER);
  });

  it.each(['110016', '560001', '201301'])('scrubs standalone 6-digit pincode %s', (pincode) => {
    const result = scrubString(`deliver to pincode ${pincode}.`);
    expect(result).not.toContain(pincode);
    expect(result).toContain(PIN_PLACEHOLDER);
  });

  it('scrubs bearer tokens, basic auth, JWTs, and prefixed API tokens', () => {
    const inputs = [
      'Authorization: Bearer abcdef1234567890',
      'Authorization: Basic dXNlcjpwYXNzd29yZA==',
      'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh1234',
      'key sk_live_abcdefghij123456',
      'key sk-proj-abcdefghijklmnop1234',
      'token ghp_abcdefghijklmnopqrstuvwxyz1234567890',
      'token github_pat_abcdefghijklmnopqrstuv_1234567890',
      'slack xoxb-1234567890-abcdef',
      'google AIzaSyA1234567890abcdefghijklmnop',
      'aws AKIAABCDEFGHIJKLMNOP',
      'hash 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ];

    for (const input of inputs) {
      const result = scrubString(input);
      expect(result).toContain(REDACTED);
      expect(result).not.toMatch(/abcdef1234567890|dXNlcjpwYXNzd29yZA|eyJhbGci|sk_live|sk-proj|ghp_|github_pat|xoxb-|AIzaSy|AKIAABC|0123456789abcdef/);
    }
  });

  it('scrubs sensitive assignments in plain and JSON-like text', () => {
    const inputs = [
      'tms_api_key=super-secret-tms-key-123',
      'password=hunter2hunter2',
      '{"tms_api_key":"super-secret-tms-key-123","status":"ok"}',
      'KEY_ENCRYPTION_SECRET=abcdef0123456789',
      'api_key: secret-value-123',
    ];

    for (const input of inputs) {
      const result = scrubString(input);
      expect(result).toContain(REDACTED);
      expect(result).not.toMatch(/super-secret-tms-key-123|hunter2hunter2|abcdef0123456789|secret-value-123/);
    }
  });

  it('scrubs customer names, phones, pincodes, and address text in assignments', () => {
    expect(scrubString('customer_name=Asha Verma')).toBe(`customer_name=${REDACTED}`);
    expect(scrubString('customer_name=Asha Verma, awb=DLV123')).not.toContain('Asha');
    expect(scrubString('phone=+91 98765 43210')).not.toContain('98765');
    expect(scrubString('pincode: 110016')).not.toContain('110016');
  });

  it('scrubs an address span and its landmark', () => {
    const result = scrubString('Deliver to Flat 4B, Green Park, New Delhi 110016, near Metro Station');
    expect(result).toBe(`Deliver to ${ADDRESS_PLACEHOLDER}`);
    expect(result).not.toMatch(/Flat 4B|Green Park|New Delhi|110016|Metro Station/);
  });

  it('scrubs cookie headers without leaving session fragments behind', () => {
    const result = scrubString('Cookie: ops_session=session-secret-123; other=extra-secret-456');
    expect(result).toBe(`Cookie: ${REDACTED}`);
    expect(result).not.toMatch(/session-secret-123|extra-secret-456/);
  });

  it('is idempotent on already scrubbed values', () => {
    const inputs = [
      'Authorization: Bearer abcdef1234567890 phone +91 98765 43210',
      '{"customer_name":"Asha Verma","awb":"DLV123"}',
      '{"tms_api_key":"super-secret-key-123","status":"ok"}',
      'Cookie: ops_session=session-secret-123; other=extra-secret-456',
      'Deliver to Flat 4B, Green Park, New Delhi 110016, near Metro Station',
      'llm-api-key: llm-secret-value-123',
    ];
    for (const input of inputs) {
      const once = scrubString(input);
      expect(scrubString(once)).toBe(once);
    }
  });
});

describe('scrubValue', () => {
  it('redacts sensitive keys and scrubs PII in nested values without mutating input', () => {
    const input = {
      request_id: 'req-1',
      authorization: 'Bearer secret-token',
      tms_api_key: 'raw-tms-key',
      nested: {
        cookie: 'session=raw',
        phone: '+91 98765 43210',
        pincode: '110016',
        customer_name: 'Asha Verma',
        safe: 'ok',
      },
      phones: ['9876543210', 'safe text'],
      message: 'call 9876543210 at Flat 4B, Green Park, 110016',
      key_hash: 'abcd1234',
      key_hash_prefix: 'abcd1234',
      prompt_tokens: 12,
      completion_tokens: 4,
      idempotency_key: 'idem-key-123',
    };
    const snapshot = JSON.stringify(input);

    const output = scrubValue(input) as Record<string, unknown>;
    const nested = output.nested as Record<string, unknown>;

    expect(output.request_id).toBe('req-1');
    expect(output.authorization).toBe(REDACTED);
    expect(output.tms_api_key).toBe(REDACTED);
    expect(nested.cookie).toBe(REDACTED);
    expect(nested.phone).toBe(REDACTED);
    expect(nested.pincode).toBe(REDACTED);
    expect(nested.customer_name).toBe(REDACTED);
    expect(nested.safe).toBe('ok');
    expect(output.phones).toEqual([PHONE_PLACEHOLDER, 'safe text']);
    expect(output.message).not.toMatch(/9876543210|Flat 4B|Green Park/);
    expect(output.key_hash).toBe('abcd1234');
    expect(output.key_hash_prefix).toBe('abcd1234');
    expect(output.prompt_tokens).toBe(12);
    expect(output.completion_tokens).toBe(4);
    expect(output.idempotency_key).toBe('idem-key-123');
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('handles circular references, errors, dates, maps, and sets', () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;

    const result = scrubValue(circular) as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(result.self).toBe('[Circular]');

    const error = new Error('failed for 9876543210 with key sk_live_abcdefghij123456');
    const scrubbedError = scrubValue(error) as Record<string, unknown>;
    expect(scrubbedError.name).toBe('Error');
    expect(String(scrubbedError.message)).not.toMatch(/9876543210|sk_live_abcdefghij123456/);
    expect(String(scrubbedError.stack)).not.toMatch(/9876543210|sk_live_abcdefghij123456/);

    expect(scrubValue(new Date('2026-12-27T00:00:00.000Z'))).toBe('2026-12-27T00:00:00.000Z');
    expect(scrubValue(new Map([['phone', '9876543210']]))).toEqual({ phone: REDACTED });
    expect(scrubValue(new Set(['9876543210', 'ok']))).toEqual([PHONE_PLACEHOLDER, 'ok']);
  });
});

describe('scrubLogChunk', () => {
  it('scrubs JSON log lines and falls back to string scrubbing for non-JSON lines', () => {
    const jsonLine = `${JSON.stringify({
      level: 'info',
      msg: 'call 9876543210',
      tms_api_key: 'raw-key',
      nested: { authorization: 'Bearer abcdef123456' },
    })}\n`;
    const scrubbedJson = scrubLogChunk(jsonLine);
    expect(scrubbedJson).not.toMatch(/9876543210|raw-key|abcdef123456/);
    expect(scrubbedJson.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(scrubbedJson) as Record<string, unknown>;
    expect(parsed.tms_api_key).toBe(REDACTED);
    expect(parsed.msg).toBe(`call ${PHONE_PLACEHOLDER}`);

    expect(scrubLogChunk('plain line for 9876543210\n')).toBe(`plain line for ${PHONE_PLACEHOLDER}\n`);
  });
});
