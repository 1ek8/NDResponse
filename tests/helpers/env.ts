import { loadConfig, type AppConfig } from '../../src/config/env.js';

export const TEST_KEY_BASE64 = Buffer.from(
  Array.from({ length: 32 }, (_, index) => (index * 7 + 3) % 256),
).toString('base64');

export const TEST_KEY_HEX = Buffer.from(
  Array.from({ length: 32 }, (_, index) => (index * 7 + 3) % 256),
).toString('hex');

export function validTestEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: 'postgres://ndresponse:ndresponse_local_dev@localhost:5432/ndresponse_test',
    KEY_ENCRYPTION_SECRET: TEST_KEY_BASE64,
    OPS_SESSION_SECRET: 's3ss10n-9f2c-4b7a-8e1d-6a0f3c5b2d9e-7a1c',
    OPS_PASSWORD: 'NDR-rescue-2026-strong',
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig(validTestEnv(overrides));
}
