import { describe, expect, it } from 'vitest';
import { REDACTED } from '../src/lib/redact.js';
import { createLogger } from '../src/lib/logger.js';
import { createMemoryDestination, createTestLogger } from './helpers/logs.js';

describe('structured logger', () => {
  it('emits structured JSON with service, level, timestamp, and message', () => {
    const { logger, memory } = createTestLogger('info');

    logger.info({ request_id: 'req-1', route: '/healthz', status: 200 }, 'request completed');

    const lines = memory.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      service: 'ndresponse',
      level: 'info',
      msg: 'request completed',
      request_id: 'req-1',
      route: '/healthz',
      status: 200,
    });
    expect(typeof lines[0]?.time).toBe('string');
    expect(String(lines[0]?.time)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('redacts secrets and PII from structured fields, nested fields, and message strings', () => {
    const { logger, memory } = createTestLogger('info');

    logger.info(
      {
        tms_api_key: 'tms-secret-key-1234567890',
        customer_name: 'Asha Verma',
        phone: '+91 98765 43210',
        pincode: '110016',
        address: 'Flat 4B, Green Park, New Delhi',
        nested: {
          authorization: 'Bearer abcdef1234567890',
          cookie: 'session=raw-cookie-value',
          safe_field: 'visible',
        },
        message_with_pii: 'Deliver to Flat 4B, Green Park, New Delhi 110016',
        safe_field: 'keep me',
      },
      'hook body handled for 9876543210',
    );

    const text = memory.text();
    for (const raw of [
      'tms-secret-key-1234567890',
      'Asha',
      '9876543210',
      '98765',
      '110016',
      'Flat 4B',
      'Green Park',
      'abcdef1234567890',
      'raw-cookie-value',
    ]) {
      expect(text).not.toContain(raw);
    }
    expect(text).toContain(REDACTED);
    expect(text).toContain('visible');
    expect(text).toContain('keep me');

    const parsed = memory.lines()[0] as Record<string, unknown>;
    expect(parsed.tms_api_key).toBe(REDACTED);
    expect(parsed.customer_name).toBe(REDACTED);
    expect(parsed.safe_field).toBe('keep me');
    expect((parsed.nested as Record<string, unknown>).authorization).toBe(REDACTED);
    expect((parsed.nested as Record<string, unknown>).safe_field).toBe('visible');
  });

  it('applies Pino redaction paths to common request/header shapes', () => {
    const memory = createMemoryDestination();
    const logger = createLogger({ level: 'info', destination: memory.stream });

    logger.info(
      {
        req: { headers: { authorization: 'Bearer header-secret', cookie: 'session=secret' } },
        headers: { 'x-api-key': 'header-api-key-secret' },
        res: { headers: { 'set-cookie': 'ops_session=secret' } },
      },
      'headers check',
    );

    const text = memory.text();
    expect(text).not.toMatch(/header-secret|session=secret|header-api-key-secret|ops_session=secret/);
    expect(text).toContain(REDACTED);
  });

  it('honours the configured log level', () => {
    const { logger, memory } = createTestLogger('warn');

    logger.debug({ detail: 'debug' }, 'debug message');
    logger.info({ detail: 'info' }, 'info message');
    logger.warn({ detail: 'warn' }, 'warn message');
    logger.error({ detail: 'error' }, 'error message');

    const messages = memory.lines().map((line) => line.msg);
    expect(messages).toEqual(['warn message', 'error message']);
  });

  it('scrubs secrets and PII inside error objects before serialization', () => {
    const { logger, memory } = createTestLogger('error');

    logger.error(
      { err: new Error('failed for +91 98765 43210 with key sk_live_abcdefghij123456') },
      'operation failed',
    );

    const text = memory.text();
    expect(text).not.toMatch(/9876543210|98765|sk_live_abcdefghij123456/);
    expect(memory.lines()[0]?.err).toMatchObject({
      type: 'Error',
      message: 'failed for [PHONE_1] with key [REDACTED]',
    });
  });
});
