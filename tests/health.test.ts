import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { testConfig } from './helpers/env.js';
import { createTestLogger } from './helpers/logs.js';

describe('GET /healthz', () => {
  it('returns 200 with only a status field and no secrets', async () => {
    const app = buildApp({
      config: testConfig(),
      logger: createTestLogger('silent').logger,
      webDistDir: null,
    });
    try {
      const response = await app.inject({ method: 'GET', url: '/healthz' });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.json()).toEqual({ status: 'ok' });
      expect(response.body).not.toContain(testConfig().OPS_PASSWORD);
      expect(response.body).not.toContain(testConfig().KEY_ENCRYPTION_SECRET);
    } finally {
      await app.close();
    }
  });

  it('returns 404 for unknown routes', async () => {
    const app = buildApp({
      config: testConfig(),
      logger: createTestLogger('silent').logger,
      webDistDir: null,
    });
    try {
      const response = await app.inject({ method: 'GET', url: '/does-not-exist' });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
