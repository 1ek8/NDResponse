import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ConversationOrchestrator } from '../src/agent/orchestrator.js';
import { getConversationById, seedBrandConfigs } from '../src/db/repositories.js';
import { FakeTms } from '../src/eval/fakeTms.js';
import { FakeLlmProvider, LlmGateway } from '../src/llm/index.js';
import { getTemplate } from '../src/safety/templates.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';
import { testConfig } from './helpers/env.js';
import { createTestLogger } from './helpers/logs.js';

const CLOCK = () => new Date('2026-01-05T06:00:00.000Z');

describe('customer chat channel (/api/chat/:token)', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = await createMigratedTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateDomainTables(pool);
    await seedBrandConfigs(pool);
  });

  async function makeChat() {
    const fake = new FakeTms({ now: CLOCK, servedPincodes: ['560038'] });
    const config = testConfig({ TMS_BASE_URL: 'https://fake.test', LLM_PROVIDER: 'fake', EVAL_HOOKS_ENABLED: 'true' });
    const llm = new FakeLlmProvider({ model: 'deepseek-v4.1-flash', defaultText: '{"intent":"other"}' });
    const gateway = new LlmGateway({ provider: llm, spendCapInr: 500 });
    const orchestrator = new ConversationOrchestrator({
      pool,
      config,
      llmGateway: gateway,
      tmsFetch: fake.fetchImpl,
      clock: CLOCK,
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, maxTotalWaitMs: 10, jitter: () => 0, sleep: async () => undefined },
    });
    const app = buildApp({
      config,
      logger: createTestLogger('silent').logger,
      webDistDir: null,
      pool,
      orchestrator,
      llmGateway: gateway,
      tmsFetch: fake.fetchImpl,
      clock: CLOCK,
    });
    return { app, fake, orchestrator, config };
  }

  async function startConversation(orchestrator: ConversationOrchestrator, fake: FakeTms, overrides = {}) {
    const ndr = fake.addNdr({
      reason_code: 'CUSTOMER_NOT_REACHABLE',
      preferred_language: 'en',
      brand: 'Wakefit',
      phone: '9876543210',
      customer_name: 'Asha Verma',
      ...overrides,
    });
    const started = await orchestrator.startConversationWithNdr({
      rawTmsKey: fake.defaultApiKey,
      ndr,
      startedVia: 'poller',
      inviteChannel: 'mock',
    });
    return { ndr, started };
  }

  it('returns a chat-safe projection by public token and 404 for invalid/unknown tokens', async () => {
    const { app, fake, orchestrator } = await makeChat();
    try {
      const { started } = await startConversation(orchestrator, fake, { preferred_language: 'hi' });
      const token = started.conversation.publicToken;
      expect(token.length).toBeGreaterThanOrEqual(43);

      const response = await app.inject({ method: 'GET', url: `/api/chat/${token}` });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        conversation: Record<string, unknown>;
        messages: Array<Record<string, unknown>>;
      };
      expect(Object.keys(body.conversation).sort()).toEqual([
        'brand',
        'can_reply',
        'id',
        'language',
        'mode',
        'reason_code',
        'status',
      ]);
      expect(body.conversation).toMatchObject({
        brand: 'Wakefit',
        language: 'hi',
        mode: 'agent',
        status: 'awaiting_customer',
        can_reply: true,
      });
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0]).toMatchObject({ sender: 'agent', direction: 'out' });
      expect(Object.keys(body.messages[0] ?? {}).sort()).toEqual(['created_at', 'direction', 'id', 'sender', 'text']);
      expect(response.body).not.toContain(token);
      expect(response.body).not.toContain(fake.defaultApiKey);
      expect(response.body).not.toContain(started.conversation.keyHash);

      expect((await app.inject({ method: 'GET', url: '/api/chat/not-a-real-token' })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/api/chat/${'a'.repeat(43)}` })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/chat/${'a'.repeat(43)}/messages`, payload: { text: 'hi' } })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('delivers customer messages synchronously and exposes the updated thread on polling', async () => {
    const { app, fake, orchestrator } = await makeChat();
    try {
      const { ndr, started } = await startConversation(orchestrator, fake);
      const token = started.conversation.publicToken;

      const invalid = await app.inject({ method: 'POST', url: `/api/chat/${token}/messages`, payload: { text: '   ' } });
      expect(invalid.statusCode).toBe(422);
      const invalidType = await app.inject({ method: 'POST', url: `/api/chat/${token}/messages`, payload: { text: 42 } });
      expect(invalidType.statusCode).toBe(422);

      const collect = await app.inject({
        method: 'POST',
        url: `/api/chat/${token}/messages`,
        payload: { text: 'Tomorrow morning works' },
      });
      expect(collect.statusCode).toBe(200);
      expect((collect.json() as { messages: Array<{ text: string }> }).messages).toHaveLength(1);
      const confirm = await app.inject({
        method: 'POST',
        url: `/api/chat/${token}/messages`,
        payload: { text: 'Yes, correct' },
      });
      expect(confirm.statusCode).toBe(200);
      expect(fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);

      const polled = await app.inject({ method: 'GET', url: `/api/chat/${token}` });
      expect(polled.statusCode).toBe(200);
      const body = polled.json() as { conversation: { status: string; can_reply: boolean }; messages: Array<{ sender: string; direction: string; text: string }> };
      expect(body.conversation).toMatchObject({ status: 'closed', can_reply: false });
      expect(body.messages.map((message) => `${message.direction}:${message.sender}`)).toEqual([
        'out:agent',
        'in:customer',
        'out:agent',
        'in:customer',
        'out:agent',
      ]);
      expect(body.messages[0]?.text.length).toBeGreaterThan(0);
      expect(JSON.stringify(body)).not.toContain('9876543210');
      expect(JSON.stringify(body)).not.toContain('Asha Verma');

      // Chat endpoint cannot be used to bypass Hook rate limits or server-side routing.
      const badJson = await app.inject({
        method: 'POST',
        url: `/api/chat/${token}/messages`,
        payload: 'not-json',
        headers: { 'content-type': 'application/json' },
      });
      expect(badJson.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('shows operator messages, stores human-mode customer turns and disables reply after opt-out', async () => {
    const { app, fake, orchestrator } = await makeChat();
    try {
      const { started } = await startConversation(orchestrator, fake);
      const id = started.conversationId;
      const token = started.conversation.publicToken;
      await orchestrator.takeOver(id, 'ops');
      const humanTurn = await app.inject({
        method: 'POST',
        url: `/api/chat/${token}/messages`,
        payload: { text: 'Can someone call me?' },
      });
      expect(humanTurn.statusCode).toBe(200);
      expect(humanTurn.json()).toEqual({ messages: [] });
      await orchestrator.sendOperatorMessage(id, 'Hi, Ritu here from the desk.');

      const polled = await app.inject({ method: 'GET', url: `/api/chat/${token}` });
      const body = polled.json() as { conversation: { mode: string; can_reply: boolean }; messages: Array<{ sender: string; text: string }> };
      expect(body.conversation).toMatchObject({ mode: 'human', can_reply: true });
      expect(body.messages.at(-1)).toMatchObject({ sender: 'human', text: 'Hi, Ritu here from the desk.' });

      await orchestrator.resume(id, 'ops');
      const stop = await app.inject({
        method: 'POST',
        url: `/api/chat/${token}/messages`,
        payload: { text: 'STOP' },
      });
      expect(stop.statusCode).toBe(200);
      expect((stop.json() as { messages: Array<{ text: string }> }).messages[0]?.text).toBe(getTemplate('en', 'stop_confirm'));
      const afterStop = await app.inject({ method: 'GET', url: `/api/chat/${token}` });
      expect((afterStop.json() as { conversation: { status: string; can_reply: boolean } }).conversation).toMatchObject({
        status: 'opted_out',
        can_reply: false,
      });
      const later = await app.inject({
        method: 'POST',
        url: `/api/chat/${token}/messages`,
        payload: { text: 'hello again' },
      });
      expect(later.statusCode).toBe(200);
      expect(later.json()).toEqual({ messages: [] });
      expect((await getConversationById(pool, id))?.status).toBe('opted_out');
    } finally {
      await app.close();
    }
  });

  it('rate-limits chat sends and reads per token without affecting other conversations', async () => {
    const { app, fake, orchestrator } = await makeChat();
    try {
      const a = await startConversation(orchestrator, fake);
      const b = await startConversation(orchestrator, fake);
      const tokenA = a.started.conversation.publicToken;
      const tokenB = b.started.conversation.publicToken;
      for (let index = 0; index < 30; index += 1) {
        expect(app.services.chatSendRateLimiter.check(`send:${tokenA}`).allowed).toBe(true);
      }
      const blocked = await app.inject({
        method: 'POST',
        url: `/api/chat/${tokenA}/messages`,
        payload: { text: 'hello' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
      expect(blocked.json()).toEqual({ error: expect.any(String) });
      const other = await app.inject({
        method: 'POST',
        url: `/api/chat/${tokenB}/messages`,
        payload: { text: 'hello' },
      });
      expect(other.statusCode).toBe(200);

      for (let index = 0; index < 180; index += 1) {
        expect(app.services.chatReadRateLimiter.check(`read:${tokenB}`).allowed).toBe(true);
      }
      const readBlocked = await app.inject({ method: 'GET', url: `/api/chat/${tokenB}` });
      expect(readBlocked.statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });
});
