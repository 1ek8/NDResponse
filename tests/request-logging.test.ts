import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { testConfig } from './helpers/env.js';
import { createTestLogger } from './helpers/logs.js';

function setupApp() {
  const { logger, memory } = createTestLogger('debug');
  const app = buildApp({ config: testConfig(), logger, webDistDir: null });
  return { app, memory };
}

describe('request logging middleware', () => {
  it('assigns a request id, returns it in x-request-id, and logs request metadata', async () => {
    const { app, memory } = setupApp();
    app.get('/__test/echo', async () => ({ ok: true }));

    try {
      const response = await app.inject({ method: 'GET', url: '/__test/echo' });

      expect(response.statusCode).toBe(200);
      const requestId = response.headers['x-request-id'];
      expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      expect(memory.lines()).toHaveLength(1);
      const completion = memory.lines()[0];
      expect(completion).toMatchObject({
        request_id: requestId,
        method: 'GET',
        route: '/__test/echo',
        status: 200,
      });
      expect(typeof completion?.latency_ms).toBe('number');
      expect(Number(completion?.latency_ms)).toBeGreaterThanOrEqual(0);
    } finally {
      await app.close();
    }
  });

  it('does not trust a client-supplied request id header', async () => {
    const { app, memory } = setupApp();
    app.get('/__test/echo', async () => ({ ok: true }));

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/__test/echo',
        headers: { 'x-request-id': 'client-forged-id' },
      });

      const requestId = response.headers['x-request-id'];
      expect(requestId).not.toBe('client-forged-id');
      expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      const completion = memory.lines().find((line) => line.msg === 'request completed');
      expect(completion?.request_id).toBe(requestId);
      expect(memory.text()).not.toContain('client-forged-id');
    } finally {
      await app.close();
    }
  });

  it('never logs hook request bodies, TMS keys, cookies, auth headers, or PII', async () => {
    const { app, memory } = setupApp();
    app.post('/api/eval/conversations', async (request) => {
      request.log.info(
        { conversation_id: 'conv-1', key_hash_prefix: 'abcd1234' },
        'conversation started',
      );
      return { conversation_id: 'conv-1', messages: [{ text: 'Namaste' }] };
    });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/eval/conversations',
        headers: {
          authorization: 'Bearer request-auth-secret-123456',
          cookie: 'ops_session=session-secret-123',
          'x-api-key': 'header-key-secret-123',
          'x-request-id': '../../forged',
        },
        payload: {
          awb: 'DLVTESTAWB12345',
          tms_api_key: 'tms-key-super-secret-987654',
          customer_name: 'Asha Verma',
          phone: '+91 98765 43210',
          address: 'Flat 4B, Green Park, New Delhi 110016',
        },
      });

      expect(response.statusCode).toBe(200);
      const text = memory.text();
      for (const raw of [
        'request-auth-secret-123456',
        'session-secret-123',
        'header-key-secret-123',
        'tms-key-super-secret-987654',
        'Asha',
        '9876543210',
        '98765',
        'Flat 4B',
        'Green Park',
        'New Delhi',
        '110016',
        'DLVTESTAWB12345',
        '../../forged',
      ]) {
        expect(text).not.toContain(raw);
      }
      expect(text).not.toMatch(/authorization/i);
      expect(text).not.toMatch(/cookie/i);

      const lines = memory.lines();
      expect(lines).toHaveLength(2);
      const started = lines.find((line) => line.msg === 'conversation started');
      expect(started).toMatchObject({
        conversation_id: 'conv-1',
        key_hash_prefix: 'abcd1234',
      });
      expect(typeof started?.request_id).toBe('string');

      const completion = lines.find((line) => line.msg === 'request completed');
      expect(completion).toMatchObject({
        request_id: started?.request_id,
        method: 'POST',
        route: '/api/eval/conversations',
        status: 200,
      });
      expect(response.headers['x-request-id']).toBe(started?.request_id);
    } finally {
      await app.close();
    }
  });

  it('logs scrubbed error details and returns a generic 500 without leaking error text', async () => {
    const { app, memory } = setupApp();
    app.get('/__test/fail', async () => {
      throw new Error('failed for phone +91 98765 43210 with key sk_live_abcdefghij123456');
    });

    try {
      const response = await app.inject({ method: 'GET', url: '/__test/fail' });

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ error: 'Internal Server Error' });

      const text = memory.text();
      expect(text).not.toMatch(/9876543210|98765|sk_live_abcdefghij123456/);

      const lines = memory.lines();
      const failed = lines.find((line) => line.msg === 'request failed');
      expect(failed).toMatchObject({
        method: 'GET',
        route: '/__test/fail',
        status: 500,
        err: { name: 'Error' },
      });
      expect(typeof failed?.request_id).toBe('string');

      const completed = lines.find((line) => line.msg === 'request completed');
      expect(completed).toMatchObject({
        request_id: failed?.request_id,
        status: 500,
        route: '/__test/fail',
      });
    } finally {
      await app.close();
    }
  });

  it('logs unmatched routes with a fixed route label instead of raw URLs', async () => {
    const { app, memory } = setupApp();

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/unknown/secret-token-in-path?tms_api_key=query-secret-123',
      });

      expect(response.statusCode).toBe(404);
      const text = memory.text();
      expect(text).not.toContain('secret-token-in-path');
      expect(text).not.toContain('query-secret-123');

      const completion = memory.lines().find((line) => line.msg === 'request completed');
      expect(completion).toMatchObject({ method: 'GET', route: 'unmatched', status: 404 });
    } finally {
      await app.close();
    }
  });
});
