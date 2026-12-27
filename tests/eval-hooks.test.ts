import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ConversationOrchestrator } from '../src/agent/orchestrator.js';
import {
  getConversationById,
  isOptedOut,
  listMessages,
  listTimelineEvents,
  seedBrandConfigs,
} from '../src/db/repositories.js';
import { FakeTms } from '../src/eval/fakeTms.js';
import { FakeLlmProvider, LlmGateway, type LlmCallTrace, type LlmCompletion } from '../src/llm/index.js';
import { getTemplate } from '../src/safety/templates.js';
import { TmsClient } from '../src/tms/client.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';
import { testConfig } from './helpers/env.js';
import { createTestLogger } from './helpers/logs.js';

const CLOCK = () => new Date('2026-01-05T06:00:00.000Z'); // Monday 11:30 IST
const SERVED_PINCODES = ['560038', '400001', '110001'];

async function fakeCreateTenant(fake: FakeTms, name: string): Promise<string> {
  const client = new TmsClient({ baseUrl: 'https://fake-tms.test', apiKey: 'unauthenticated', fetchImpl: fake.fetchImpl });
  const created = await client.createTenant({ name });
  return created.api_key;
}

interface HarnessOptions {
  configOverrides?: Record<string, string | undefined>;
  maxAttempts?: number;
  llmHandler?: (request: unknown, index: number) => Partial<LlmCompletion>;
  spendCapInr?: number;
  existingFake?: FakeTms;
}

interface Harness {
  app: ReturnType<typeof buildApp>;
  fake: FakeTms;
  llm: FakeLlmProvider;
  traces: LlmCallTrace[];
  config: ReturnType<typeof testConfig>;
}

function defaultLlmCompletion(): LlmCompletion {
  return {
    text: '{"intent":"other"}',
    usage: { promptTokens: 100, completionTokens: 20 },
    provider: 'fake',
    model: 'deepseek-v4.1-flash',
  };
}

describe('eval hooks contract', () => {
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

  function makeHarness(options: HarnessOptions = {}): Harness {
    const fake = options.existingFake ?? new FakeTms({ now: CLOCK, servedPincodes: SERVED_PINCODES });
    const config = testConfig({
      TMS_BASE_URL: 'https://fake-tms.test',
      EVAL_HOOKS_ENABLED: 'true',
      LLM_PROVIDER: 'fake',
      LLM_SPEND_CAP_INR: '500',
      ...options.configOverrides,
    });
    const traces: LlmCallTrace[] = [];
    const llm = new FakeLlmProvider({
      model: 'deepseek-v4.1-flash',
      handler: (request, index) => ({ ...defaultLlmCompletion(), ...(options.llmHandler?.(request, index) ?? {}) }),
    });
    const gateway = new LlmGateway({
      provider: llm,
      spendCapInr: options.spendCapInr ?? 500,
      onTrace: (trace) => {
        traces.push(trace);
      },
    });
    const orchestrator = new ConversationOrchestrator({
      pool,
      config,
      llmGateway: gateway,
      tmsFetch: fake.fetchImpl,
      clock: CLOCK,
      retry: {
        maxAttempts: options.maxAttempts ?? 2,
        baseDelayMs: 1,
        maxDelayMs: 2,
        maxTotalWaitMs: 20,
        jitter: () => 0,
        sleep: async () => undefined,
      },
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
    return { app, fake, llm, traces, config };
  }

  async function hook1(app: Harness['app'], awb: string, key: string) {
    return app.inject({
      method: 'POST',
      url: '/api/eval/conversations',
      payload: { awb, tms_api_key: key },
    });
  }

  async function hook2(app: Harness['app'], id: string, text: string) {
    return app.inject({
      method: 'POST',
      url: `/api/eval/conversations/${id}/messages`,
      payload: { text },
    });
  }

  it('returns 404 on both endpoints when EVAL_HOOKS_ENABLED is false', async () => {
    const h = makeHarness({ configOverrides: { EVAL_HOOKS_ENABLED: 'false' } });
    try {
      const ndr = h.fake.addNdr({});
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      expect(start.statusCode).toBe(404);
      expect(start.json()).toEqual({ error: 'Not Found' });
      const msg = await hook2(h.app, 'some-id', 'hello');
      expect(msg.statusCode).toBe(404);
      expect(msg.json()).toEqual({ error: 'Not Found' });
    } finally {
      await h.app.close();
    }
  });

  it('implements Hook 1 + Hook 2 synchronously through TMS write-back with exact response shapes', async () => {
    const h = makeHarness();
    try {
      const ndr = h.fake.addNdr({
        reason_code: 'CUSTOMER_NOT_REACHABLE',
        preferred_language: 'en',
        brand: 'Wakefit',
        city: 'Bengaluru',
        phone: '+91 98765 43210',
        customer_name: 'Asha Verma',
      });
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      expect(start.statusCode).toBe(200);
      const startBody = start.json() as { conversation_id: string; messages: Array<{ text: string }> };
      expect(Object.keys(startBody).sort()).toEqual(['conversation_id', 'messages']);
      expect(startBody.conversation_id).toEqual(expect.any(String));
      expect(startBody.messages).toHaveLength(1);
      expect(startBody.messages[0]?.text.length).toBeGreaterThan(0);
      expect(start.body).not.toContain(h.fake.defaultApiKey);

      const collect = await hook2(h.app, startBody.conversation_id, 'Tomorrow morning works');
      expect(collect.statusCode).toBe(200);
      expect(Object.keys(collect.json() as object)).toEqual(['messages']);
      expect((collect.json() as { messages: Array<{ text: string }> }).messages).toHaveLength(1);
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(0);

      const confirm = await hook2(h.app, startBody.conversation_id, 'Yes, correct');
      expect(confirm.statusCode).toBe(200);
      const confirmBody = confirm.json() as { messages: Array<{ text: string }> };
      expect(confirmBody.messages).toHaveLength(1);
      // Write-back is already complete when the HTTP response returns.
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
      expect(h.fake.getShipmentState(ndr.awb)?.nextAttempt).toEqual({ date: '2026-01-06', slot: 'morning' });
      const conversation = await getConversationById(pool, startBody.conversation_id);
      expect(conversation?.status).toBe('closed');
      expect(conversation?.outcomeAction).toBe('reattempt');
      expect(conversation?.inviteSentAt).toBeNull();
      expect(conversation?.firstContactedAt).not.toBeNull();
      const events = await listTimelineEvents(pool, startBody.conversation_id);
      expect(events.filter((event) => event.type === 'outcome_committed')).toHaveLength(1);
      // Hook supplied key is never present in persisted timeline/messages.
      expect(JSON.stringify(events)).not.toContain(h.fake.defaultApiKey);
      expect(JSON.stringify(events)).not.toContain('9876543210');
      expect(JSON.stringify(events)).not.toContain('Asha Verma');
    } finally {
      await h.app.close();
    }
  });

  it('returns 401/404/422 JSON for invalid key, unknown AWB and malformed input without creating conversations', async () => {
    const h = makeHarness();
    try {
      const ndr = h.fake.addNdr({});
      const badKey = await hook1(h.app, ndr.awb, 'not-a-real-key');
      expect(badKey.statusCode).toBe(401);
      expect(badKey.json()).toEqual({ error: expect.any(String) });
      expect(badKey.body).not.toContain('not-a-real-key');

      const unknownAwb = await hook1(h.app, 'UNKNOWN-AWB-999', h.fake.defaultApiKey);
      expect(unknownAwb.statusCode).toBe(404);
      expect(unknownAwb.json()).toEqual({ error: expect.any(String) });

      const malformed1 = await h.app.inject({ method: 'POST', url: '/api/eval/conversations', payload: { awb: '', tms_api_key: h.fake.defaultApiKey } });
      expect(malformed1.statusCode).toBe(422);
      const malformed2 = await h.app.inject({ method: 'POST', url: '/api/eval/conversations', payload: { awb: ndr.awb } });
      expect(malformed2.statusCode).toBe(422);
      const malformed3 = await h.app.inject({ method: 'POST', url: '/api/eval/conversations', payload: 'not-json', headers: { 'content-type': 'application/json' } });
      expect(malformed3.statusCode).toBe(400);
      const rows = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM conversations');
      expect(rows.rows[0]?.count).toBe('0');
      const keys = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM tenant_keys');
      expect(keys.rows[0]?.count).toBe('0');

      const missing = await hook2(h.app, '00000000-0000-4000-8000-000000000000', 'hello');
      expect(missing.statusCode).toBe(404);
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      const id = (start.json() as { conversation_id: string }).conversation_id;
      expect((await hook2(h.app, id, '   ')).statusCode).toBe(422);
      expect((await h.app.inject({ method: 'POST', url: `/api/eval/conversations/${id}/messages`, payload: { text: 123 } })).statusCode).toBe(422);
      expect((await hook2(h.app, id, 'x'.repeat(4001))).statusCode).toBe(422);
    } finally {
      await h.app.close();
    }
  });

  it('duplicate Hook 1 returns the existing conversation/opening without new messages or timeline events', async () => {
    const h = makeHarness();
    try {
      const ndr = h.fake.addNdr({ reason_code: 'COD_NOT_READY', preferred_language: 'hi' });
      const first = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      const firstBody = first.json() as { conversation_id: string; messages: Array<{ text: string }> };
      const eventsBefore = (await listTimelineEvents(pool, firstBody.conversation_id)).length;
      const duplicate = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      expect(duplicate.statusCode).toBe(200);
      expect(duplicate.json()).toEqual({ conversation_id: firstBody.conversation_id, messages: firstBody.messages });
      const convs = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM conversations');
      expect(convs.rows[0]?.count).toBe('1');
      expect((await listMessages(pool, firstBody.conversation_id)).filter((message) => message.direction === 'out')).toHaveLength(1);
      expect(await listTimelineEvents(pool, firstBody.conversation_id)).toHaveLength(eventsBefore);
    } finally {
      await h.app.close();
    }
  });

  it('STOP returns one confirmation, suppresses every later turn and duplicate Hook 1 returns empty messages', async () => {
    const h = makeHarness();
    try {
      const ndr = h.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'ta', phone: '9876543210' });
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      const id = (start.json() as { conversation_id: string }).conversation_id;
      const stop = await hook2(h.app, id, 'வேண்டாம், நிறுத்துங்கள்');
      expect(stop.statusCode).toBe(200);
      const stopBody = stop.json() as { messages: Array<{ text: string }> };
      expect(stopBody.messages).toEqual([{ text: getTemplate('ta', 'stop_confirm') }]);
      expect(h.fake.getShipmentState(ndr.awb)?.optedOut).toBe(true);
      expect(h.fake.timelineEvents(ndr.awb, 'OPTED_OUT')).toHaveLength(1);
      expect(await isOptedOut(pool, { keyHash: (await getConversationById(pool, id))?.keyHash ?? '', phone: '9876543210' })).toBe(true);

      const later = await hook2(h.app, id, 'hello?');
      expect(later.statusCode).toBe(200);
      expect(later.json()).toEqual({ messages: [] });
      expect(h.fake.timelineEvents(ndr.awb, 'OPTED_OUT')).toHaveLength(1);

      const duplicateStart = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      expect(duplicateStart.statusCode).toBe(200);
      expect(duplicateStart.json()).toEqual({ conversation_id: id, messages: [] });
      const outbound = (await listMessages(pool, id)).filter((message) => message.direction === 'out');
      expect(outbound).toHaveLength(2); // original opening + single STOP confirmation
    } finally {
      await h.app.close();
    }
  });

  it('human mode stores inbound turns, returns empty hook replies, and resumes with cleared pending confirmation', async () => {
    const h = makeHarness();
    try {
      const ndr = h.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      const id = (start.json() as { conversation_id: string }).conversation_id;
      await hook2(h.app, id, 'Tomorrow morning works');
      await h.app.services.orchestrator.takeOver(id, 'ops-test');

      // Duplicate Hook 1 during human mode returns original opening messages only, no new outbound.
      const duplicateStart = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      expect(duplicateStart.statusCode).toBe(200);
      expect(duplicateStart.json()).toMatchObject({ conversation_id: id });
      expect((duplicateStart.json() as { messages: Array<{ text: string }> }).messages).toHaveLength(1);

      const humanTurn = await hook2(h.app, id, 'Please call me');
      expect(humanTurn.statusCode).toBe(200);
      expect(humanTurn.json()).toEqual({ messages: [] });
      const inbound = (await listMessages(pool, id)).filter((message) => message.direction === 'in');
      expect(inbound.at(-1)?.textRaw).toBe('Please call me');
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(0);

      await h.app.services.orchestrator.sendOperatorMessage(id, 'Hi, this is Ritu from the delivery desk.');
      const resumed = await h.app.services.orchestrator.resume(id, 'ops-test');
      expect(resumed.mode).toBe('agent');
      expect(resumed.status).toBe('awaiting_customer');
      // Pending confirmation was cleared: a bare yes must not commit the old slot.
      const afterResume = await hook2(h.app, id, 'Yes, correct');
      expect(afterResume.statusCode).toBe(200);
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(0);
      const publicToken = (await getConversationById(pool, id))?.publicToken ?? '';
      const chat = await h.app.inject({ method: 'GET', url: `/api/chat/${publicToken}` });
      expect(chat.statusCode).toBe(200);
      const chatBody = chat.json() as { conversation: { mode: string; can_reply: boolean; status: string }; messages: Array<{ sender: string; text: string }> };
      expect(chatBody.conversation).toMatchObject({ mode: 'agent', can_reply: true });
      expect(chatBody.messages.some((message) => message.sender === 'human' && message.text.includes('Ritu'))).toBe(true);
    } finally {
      await h.app.close();
    }
  });

  it('returns one safe write_failed handoff message after TMS write exhaustion and never claims success', async () => {
    const h = makeHarness({ maxAttempts: 1 });
    try {
      const ndr = h.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      const id = (start.json() as { conversation_id: string }).conversation_id;
      await hook2(h.app, id, 'Tomorrow morning works');
      for (let index = 0; index < 4; index += 1) {
        h.fake.enqueueHttpFault(500, { error: { code: 'INTERNAL', message: 'down' } });
      }
      const failed = await hook2(h.app, id, 'Yes, correct');
      expect(failed.statusCode).toBe(200);
      const body = failed.json() as { messages: Array<{ text: string }> };
      expect(body.messages).toEqual([{ text: getTemplate('en', 'write_failed_handoff') }]);
      const conversation = await getConversationById(pool, id);
      expect(conversation?.status).toBe('write_failed');
      expect(conversation?.outcomeAction).toBeNull();
      const writes = await pool.query<{ count: string; status: string }>('SELECT count(*)::text AS count, max(status) AS status FROM tms_writes');
      expect(writes.rows[0]).toEqual({ count: '1', status: 'failed' });
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(0);
      const later = await hook2(h.app, id, 'hello');
      expect(later.statusCode).toBe(200);
      expect(later.json()).toEqual({ messages: [] });
    } finally {
      await h.app.close();
    }
  });

  it('serialises concurrent duplicate Hook 2 deliveries into one committed outcome and one write', async () => {
    const h = makeHarness();
    try {
      const ndr = h.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      const id = (start.json() as { conversation_id: string }).conversation_id;
      await hook2(h.app, id, 'Tomorrow morning works');
      const responses = await Promise.all([
        hook2(h.app, id, 'Yes, correct'),
        hook2(h.app, id, 'Yes, correct'),
        hook2(h.app, id, 'Yes, correct'),
      ]);
      expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200]);
      for (const response of responses) {
        expect((response.json() as { messages: Array<{ text: string }> }).messages).toHaveLength(1);
      }
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
      const writes = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM tms_writes');
      expect(writes.rows[0]?.count).toBe('1');
      const timeline = await listTimelineEvents(pool, id);
      expect(timeline.filter((event) => event.type === 'outcome_committed')).toHaveLength(1);
      const inMessages = (await listMessages(pool, id)).filter((message) => message.direction === 'in');
      expect(inMessages.filter((message) => message.textRaw === 'Yes, correct')).toHaveLength(1);
    } finally {
      await h.app.close();
    }
  });

  it('Hook 2 keeps working after a process restart because the tenant key is decrypted from DB', async () => {
    const fake = new FakeTms({ now: CLOCK, servedPincodes: SERVED_PINCODES });
    const ndr = fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
    const h1 = makeHarness({ existingFake: fake });
    let id = '';
    try {
      const start = await hook1(h1.app, ndr.awb, fake.defaultApiKey);
      expect(start.statusCode).toBe(200);
      id = (start.json() as { conversation_id: string }).conversation_id;
      const collected = await hook2(h1.app, id, 'Tomorrow morning works');
      expect(collected.statusCode).toBe(200);
    } finally {
      await h1.app.close();
    }
    const stored = await pool.query<{ key_ciphertext: string; key_iv: string; key_tag: string }>('SELECT key_ciphertext, key_iv, key_tag FROM tenant_keys');
    expect(stored.rows).toHaveLength(1);
    expect(JSON.stringify(stored.rows[0])).not.toContain(fake.defaultApiKey);

    const h2 = makeHarness({ existingFake: fake });
    try {
      const confirmed = await hook2(h2.app, id, 'Yes, correct');
      expect(confirmed.statusCode).toBe(200);
      expect(h2.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
      expect((await getConversationById(pool, id))?.status).toBe('closed');
    } finally {
      await h2.app.close();
    }
  });

  it('enforces inbound rate limit, body size cap, active-conversation cap and per-key isolation', async () => {
    const h = makeHarness({
      configOverrides: { HOOK_RATE_LIMIT_PER_MIN: '2', HOOK_MAX_BODY_KB: '1', MAX_ACTIVE_CONVERSATIONS_PER_KEY: '1' },
    });
    try {
      const first = h.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
      const second = h.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
      const started = await hook1(h.app, first.awb, h.fake.defaultApiKey);
      expect(started.statusCode).toBe(200);
      const id = (started.json() as { conversation_id: string }).conversation_id;

      const capped = await hook1(h.app, second.awb, h.fake.defaultApiKey);
      expect(capped.statusCode).toBe(429);
      expect(capped.json()).toEqual({ error: expect.any(String) });

      const bigBody = await h.app.inject({
        method: 'POST',
        url: `/api/eval/conversations/${id}/messages`,
        payload: { text: 'a'.repeat(2048) },
      });
      expect(bigBody.statusCode).toBe(413);

      expect((await hook2(h.app, id, 'hello')).statusCode).toBe(200);
      expect((await hook2(h.app, id, 'are you there')).statusCode).toBe(200);
      const limited = await hook2(h.app, id, 'third message');
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
      expect(limited.json()).toEqual({ error: 'Rate limit exceeded' });
    } finally {
      await h.app.close();
    }

    // Separate harness with a higher rate limit to verify capacity release and tenant isolation.
    await truncateDomainTables(pool);
    await seedBrandConfigs(pool);
    const h2 = makeHarness({ configOverrides: { MAX_ACTIVE_CONVERSATIONS_PER_KEY: '1' } });
    try {
      const first = h2.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
      const second = h2.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
      const started = await hook1(h2.app, first.awb, h2.fake.defaultApiKey);
      const id = (started.json() as { conversation_id: string }).conversation_id;
      expect((await hook1(h2.app, second.awb, h2.fake.defaultApiKey)).statusCode).toBe(429);
      const abuse = await hook2(h2.app, id, 'You people are useless idiots, stop wasting my time');
      expect(abuse.statusCode).toBe(200);
      expect((await getConversationById(pool, id))?.status).toBe('closed_polite');
      expect((await hook1(h2.app, second.awb, h2.fake.defaultApiKey)).statusCode).toBe(200);

      const otherKey = await fakeCreateTenant(h2.fake, 'judge-tenant');
      const otherNdr = h2.fake.addNdr({ reason_code: 'COD_NOT_READY', preferred_language: 'en' }, otherKey);
      // Tenant key isolation: one tenant key cannot see another tenant's AWB, and keys scope separately.
      const crossTenant = await hook1(h2.app, otherNdr.awb, h2.fake.defaultApiKey);
      expect(crossTenant.statusCode).toBe(404);
      const ownTenant = await hook1(h2.app, otherNdr.awb, otherKey);
      expect(ownTenant.statusCode).toBe(200);
      const otherId = (ownTenant.json() as { conversation_id: string }).conversation_id;
      const firstConv = await getConversationById(pool, id);
      const otherConv = await getConversationById(pool, otherId);
      expect(otherConv?.keyHash).not.toBe(firstConv?.keyHash);
      expect(otherConv?.keyHash).not.toBe(h2.fake.defaultApiKey);
      // Hook 1 response never echoes the raw key.
      expect(ownTenant.body).not.toContain(otherKey);
      expect(ownTenant.body).not.toContain(h2.fake.defaultApiKey);
    } finally {
      await h2.app.close();
    }
  });

  it('stops accepting Hook 2 turns with 429 once the global LLM spend cap is reached', async () => {
    const h = makeHarness({
      spendCapInr: 1,
      llmHandler: () => ({
        text: '{"intent":"other"}',
        usage: { promptTokens: 1_000_000, completionTokens: 0 },
      }),
    });
    try {
      const ndr = h.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      const id = (start.json() as { conversation_id: string }).conversation_id;
      const first = await hook2(h.app, id, 'hello there');
      expect(first.statusCode).toBe(200);
      expect(h.traces).toHaveLength(1);
      expect(h.traces[0]?.costInr).toBeGreaterThan(1);
      const capped = await hook2(h.app, id, 'are you there');
      expect(capped.statusCode).toBe(429);
      expect(capped.json()).toEqual({ error: 'LLM spend cap reached' });
      expect(h.traces).toHaveLength(1);
    } finally {
      await h.app.close();
    }
  });

  it('wires a default gateway that persists redacted LLM traces keyed by tenant', async () => {
    const fake = new FakeTms({ now: CLOCK, servedPincodes: SERVED_PINCODES });
    const config = testConfig({ TMS_BASE_URL: 'https://fake-tms.test', EVAL_HOOKS_ENABLED: 'true', LLM_PROVIDER: 'fake', LLM_SPEND_CAP_INR: '500' });
    const app = buildApp({
      config,
      logger: createTestLogger('silent').logger,
      webDistDir: null,
      pool,
      tmsFetch: fake.fetchImpl,
      clock: CLOCK,
    });
    try {
      const ndr = fake.addNdr({
        reason_code: 'CUSTOMER_NOT_REACHABLE',
        preferred_language: 'en',
        phone: '9876543210',
        customer_name: 'Asha Verma',
      });
      const start = await app.inject({ method: 'POST', url: '/api/eval/conversations', payload: { awb: ndr.awb, tms_api_key: fake.defaultApiKey } });
      const id = (start.json() as { conversation_id: string }).conversation_id;
      const reply = await app.inject({
        method: 'POST',
        url: `/api/eval/conversations/${id}/messages`,
        payload: { text: 'Asha Verma here, call 98765 43210, deliver tomorrow morning' },
      });
      expect(reply.statusCode).toBe(200);
      const traces = await pool.query<{ key_hash: string; prompt_redacted: unknown; response_redacted: string; conversation_id: string }>(
        'SELECT key_hash, prompt_redacted, response_redacted, conversation_id FROM llm_calls',
      );
      expect(traces.rows).toHaveLength(1);
      const serialized = JSON.stringify(traces.rows[0]);
      expect(serialized).not.toMatch(/Asha Verma|98765|43210/);
      const conv = await getConversationById(pool, id);
      expect(traces.rows[0]?.key_hash).toBe(conv?.keyHash);
      expect(traces.rows[0]?.conversation_id).toBe(id);
    } finally {
      await app.close();
    }
  });

  it('does not send ADDRESS_ISSUE turn content to any LLM through the hook path', async () => {
    const h = makeHarness();
    try {
      const ndr = h.fake.addNdr({ reason_code: 'ADDRESS_ISSUE', preferred_language: 'en', city: 'Bengaluru' });
      const start = await hook1(h.app, ndr.awb, h.fake.defaultApiKey);
      const id = (start.json() as { conversation_id: string }).conversation_id;
      const reply = await hook2(h.app, id, 'Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038');
      expect(reply.statusCode).toBe(200);
      expect(h.llm.requests).toHaveLength(0);
      const confirm = await hook2(h.app, id, 'Yes, correct');
      expect(confirm.statusCode).toBe(200);
      expect(h.llm.requests).toHaveLength(0);
      expect(h.fake.timelineEvents(ndr.awb, 'ADDRESS_UPDATED')).toHaveLength(1);
    } finally {
      await h.app.close();
    }
  });
});
