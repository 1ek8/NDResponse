import { describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig } from '../src/config/env.js';
import { TEST_KEY_HEX, validTestEnv } from './helpers/env.js';

describe('environment configuration', () => {
  it('accepts a valid environment and applies safe defaults', () => {
    const config = loadConfig(validTestEnv());

    expect(config.NODE_ENV).toBe('development');
    expect(config.PORT).toBe(3000);
    expect(config.LOG_LEVEL).toBe('info');
    expect(config.REPLICA_COUNT).toBe(1);
    expect(config.WORKER_ENABLED).toBe(false);
    expect(config.EVAL_HOOKS_ENABLED).toBe(false);
    expect(config.INVITE_CHANNEL).toBe('mock');
    expect(config.POLL_BUDGET_RPM).toBe(12);
    expect(config.AUTO_START_NDRS).toBe(false);
    expect(config.LLM_PROVIDER).toBe('fake');
    expect(config.LLM_SPEND_CAP_INR).toBe(500);
    expect(config.INFRA_COST_PER_CONVERSATION_INR).toBe(0);
    expect(config.HOOK_RATE_LIMIT_PER_MIN).toBe(30);
    expect(config.HOOK_MAX_BODY_KB).toBe(16);
    expect(config.MAX_ACTIVE_CONVERSATIONS_PER_KEY).toBe(25);
    expect(config.TMS_BASE_URL).toBe('https://d2fx6o52qv8n2b.cloudfront.net');
  });

  it('parses explicit optional values', () => {
    const config = loadConfig(
      validTestEnv({
        NODE_ENV: 'production',
        PORT: '8080',
        LOG_LEVEL: 'debug',
        WORKER_ENABLED: 'true',
        EVAL_HOOKS_ENABLED: 'true',
        AUTO_START_NDRS: 'true',
        POLL_BUDGET_RPM: '10',
        INVITE_CHANNEL: 'mock',
        EVAL_GOLD_PATH: 'eval/data/custom.jsonl',
        LLM_API_KEY: 'test-key-placeholder',
      }),
    );

    expect(config.NODE_ENV).toBe('production');
    expect(config.PORT).toBe(8080);
    expect(config.LOG_LEVEL).toBe('debug');
    expect(config.WORKER_ENABLED).toBe(true);
    expect(config.EVAL_HOOKS_ENABLED).toBe(true);
    expect(config.AUTO_START_NDRS).toBe(true);
    expect(config.POLL_BUDGET_RPM).toBe(10);
    expect(config.EVAL_GOLD_PATH).toBe('eval/data/custom.jsonl');
    expect(config.LLM_API_KEY).toBe('test-key-placeholder');
  });

  it('requires database, key encryption, session, and console password values', () => {
    for (const key of ['DATABASE_URL', 'KEY_ENCRYPTION_SECRET', 'OPS_SESSION_SECRET', 'OPS_PASSWORD']) {
      expect(() => loadConfig(validTestEnv({ [key]: undefined }))).toThrow(ConfigValidationError);
      expect(() => loadConfig(validTestEnv({ [key]: undefined }))).toThrow(new RegExp(key));
    }
  });

  it('accepts a 64-character hex key encryption secret', () => {
    const config = loadConfig(validTestEnv({ KEY_ENCRYPTION_SECRET: TEST_KEY_HEX }));
    expect(config.KEY_ENCRYPTION_SECRET).toBe(TEST_KEY_HEX);
  });

  it('rejects malformed or wrong-length key encryption secrets', () => {
    const shortBase64 = Buffer.alloc(31, 9).toString('base64');
    const longHex = 'a'.repeat(66);
    for (const secret of ['', shortBase64, longHex, 'not-base64!!', 'replace-me-with-32-byte-secret']) {
      expect(() => loadConfig(validTestEnv({ KEY_ENCRYPTION_SECRET: secret }))).toThrow(
        /KEY_ENCRYPTION_SECRET/,
      );
    }
  });

  it('rejects short, default, placeholder, and low-variety console passwords', () => {
    for (const password of [
      'short-pass',
      'password1234',
      'replace-me-with-strong-password',
      'placeholder-password-123',
      'aaaaaaaaaaaa',
      '123456789012',
      ' NDR-rescue-2026-strong',
    ]) {
      expect(() => loadConfig(validTestEnv({ OPS_PASSWORD: password }))).toThrow(/OPS_PASSWORD/);
    }
  });

  it('rejects short, placeholder, and low-variety session secrets', () => {
    for (const secret of [
      'too-short',
      'replace-me-with-at-least-32-random-characters',
      'a'.repeat(40),
      'your-session-secret-here-0123456789abcdef',
    ]) {
      expect(() => loadConfig(validTestEnv({ OPS_SESSION_SECRET: secret }))).toThrow(
        /OPS_SESSION_SECRET/,
      );
    }
  });

  it('rejects any replica count other than 1', () => {
    expect(loadConfig(validTestEnv({ REPLICA_COUNT: '1' })).REPLICA_COUNT).toBe(1);
    for (const value of ['0', '2', '-1', 'abc', '1.5']) {
      expect(() => loadConfig(validTestEnv({ REPLICA_COUNT: value }))).toThrow(/REPLICA_COUNT/);
    }
  });

  it('rejects invalid database URLs and base URLs', () => {
    for (const url of ['', 'not-a-url', 'mysql://localhost/db', 'http://localhost:5432/db']) {
      expect(() => loadConfig(validTestEnv({ DATABASE_URL: url }))).toThrow(/DATABASE_URL/);
    }
    for (const url of ['not-a-url', 'ftp://example.test']) {
      expect(() => loadConfig(validTestEnv({ TMS_BASE_URL: url }))).toThrow(/TMS_BASE_URL/);
    }
  });

  it('rejects invalid booleans and out-of-range numeric settings', () => {
    expect(() => loadConfig(validTestEnv({ WORKER_ENABLED: 'yes' }))).toThrow(/WORKER_ENABLED/);
    expect(() => loadConfig(validTestEnv({ PORT: '70000' }))).toThrow(/PORT/);
    expect(() => loadConfig(validTestEnv({ PORT: 'abc' }))).toThrow(/PORT/);
    expect(() => loadConfig(validTestEnv({ POLL_BUDGET_RPM: '31' }))).toThrow(/POLL_BUDGET_RPM/);
    expect(() => loadConfig(validTestEnv({ HOOK_MAX_BODY_KB: '0' }))).toThrow(/HOOK_MAX_BODY_KB/);
    expect(() => loadConfig(validTestEnv({ LLM_SPEND_CAP_INR: '-1' }))).toThrow(
      /LLM_SPEND_CAP_INR/,
    );
    expect(() => loadConfig(validTestEnv({ LLM_PROVIDER: 'unknown' }))).toThrow(/LLM_PROVIDER/);
  });

  it('does not echo invalid secret values in the error message', () => {
    let message = '';
    try {
      loadConfig(validTestEnv({ OPS_PASSWORD: 'tiny' }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toMatch(/OPS_PASSWORD/);
    expect(message).not.toContain('tiny');
  });
});
