import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConversationOrchestrator } from '../src/agent/orchestrator.js';
import {
  countNdrCache,
  getConversationById,
  hashTenantKey,
  isOptedOut,
  listMessages,
  listTimelineEvents,
  recordOptOut,
  seedBrandConfigs,
} from '../src/db/repositories.js';
import { FakeTms } from '../src/eval/fakeTms.js';
import { FakeLlmProvider, LlmGateway } from '../src/llm/index.js';
import { TmsRateLimiter, type AcquireOptions } from '../src/tms/limiter.js';
import { createInviteAdapter, InviteChannelError, MockInviteAdapter } from '../src/worker/invites.js';
import { pollNdrEventsOnce } from '../src/worker/poller.js';
import { ReminderScheduler } from '../src/worker/scheduler.js';
import { startWorkers } from '../src/worker/index.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';
import { testConfig } from './helpers/env.js';
import { createTestLogger } from './helpers/logs.js';

class RecordingLimiter extends TmsRateLimiter {
  readonly acquired: Array<{ keyHash: string; priority: string | undefined }> = [];

  override acquire(keyHash: string, options: AcquireOptions = {}): Promise<void> {
    this.acquired.push({ keyHash, priority: options.priority });
    return super.acquire(keyHash, options);
  }
}

const T0 = new Date('2026-01-05T06:00:00.000Z');
const { logger } = createTestLogger('silent');

describe('worker: poller, invite adapter and reminder scheduler', () => {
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

  function makeOrchestrator(fake: FakeTms, clock: () => Date, overrides: Record<string, string | undefined> = {}) {
    const config = testConfig({ TMS_BASE_URL: 'https://fake.test', TMS_DEMO_KEY: fake.defaultApiKey, ...overrides });
    const llm = new FakeLlmProvider({ model: 'deepseek-v4.1-flash', defaultText: '{"intent":"other"}' });
    const gateway = new LlmGateway({ provider: llm, spendCapInr: 500 });
    const orchestrator = new ConversationOrchestrator({
      pool,
      config,
      llmGateway: gateway,
      tmsFetch: fake.fetchImpl,
      clock,
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, maxTotalWaitMs: 10, jitter: () => 0, sleep: async () => undefined },
    });
    return { config, orchestrator };
  }

  it('polls all pages with poll-priority limiter tokens and caches NDRs without auto-starting when disabled', async () => {
    const clock = () => T0;
    const fake = new FakeTms({ apiKey: 'poll-key-1', seedCount: 120, now: clock });
    const { config, orchestrator } = makeOrchestrator(fake, clock, { AUTO_START_NDRS: 'false' });
    const limiter = new RecordingLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 12 });
    const result = await pollNdrEventsOnce({ pool, config, orchestrator, limiter, rawTmsKey: fake.defaultApiKey, tmsFetch: fake.fetchImpl, clock, logger });
    expect(result).toMatchObject({
      fetched: 120,
      cached: 120,
      started: 0,
      skippedExisting: 0,
      skippedOptOut: 0,
      capacityReached: false,
      errorCode: null,
    });
    const keyHash = hashTenantKey(fake.defaultApiKey);
    expect(await countNdrCache(pool, keyHash)).toBe(120);
    const pageRequests = fake.requests.filter((request) => request.path === '/v1/ndr');
    expect(pageRequests).toHaveLength(3);
    expect(pageRequests.map((request) => request.search)).toEqual([
      '?status=open&page=1&per_page=50',
      '?status=open&page=2&per_page=50',
      '?status=open&page=3&per_page=50',
    ]);
    expect(limiter.acquired.length).toBe(3);
    expect(limiter.acquired.every((entry) => entry.keyHash === keyHash && entry.priority === 'poll')).toBe(true);
    const state = await pool.query<{ last_ndr_count: number; last_error: string | null; last_polled_at: Date | null }>(
      'SELECT last_ndr_count, last_error, last_polled_at FROM poller_state WHERE key_hash = $1',
      [keyHash],
    );
    expect(state.rows[0]).toMatchObject({ last_ndr_count: 120, last_error: null });
    expect(state.rows[0]?.last_polled_at).toBeInstanceOf(Date);
    const convs = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM conversations');
    expect(convs.rows[0]?.count).toBe('0');
  });

  it('auto-starts opted-in NDRs, sends mock invites with timestamps, skips opted-out phones and dedupes repeats', async () => {
    const clock = () => T0;
    const fake = new FakeTms({ apiKey: 'poll-key-2', now: clock, servedPincodes: ['560038'] });
    const first = fake.addNdr({ brand: 'Wakefit', phone: '9000000001', preferred_language: 'en' });
    const opted = fake.addNdr({ brand: 'Plum', phone: '9000000002', preferred_language: 'hi' });
    const third = fake.addNdr({ brand: 'boAt', phone: '9000000003', preferred_language: 'ta' });
    const { config, orchestrator } = makeOrchestrator(fake, clock, { AUTO_START_NDRS: 'true', INVITE_CHANNEL: 'mock' });
    const keyHash = hashTenantKey(fake.defaultApiKey);
    await recordOptOut(pool, { keyHash, phone: opted.customer.phone, awb: 'SOME-OTHER-AWB' });
    const limiter = new TmsRateLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 12 });
    const inviteAdapter = new MockInviteAdapter(logger);
    const result = await pollNdrEventsOnce({
      pool,
      config,
      orchestrator,
      limiter,
      rawTmsKey: fake.defaultApiKey,
      tmsFetch: fake.fetchImpl,
      clock,
      logger,
      inviteAdapter,
    });
    expect(result).toMatchObject({ fetched: 3, cached: 3, started: 2, skippedExisting: 0, skippedOptOut: 1, capacityReached: false });
    const rows = await pool.query<{
      id: string;
      awb: string;
      invite_channel: string | null;
      invite_sent_at: Date | null;
      first_contacted_at: Date | null;
      started_via: string;
      status: string;
    }>('SELECT id, awb, invite_channel, invite_sent_at, first_contacted_at, started_via, status FROM conversations ORDER BY created_at, awb');
    expect(rows.rows.map((row) => row.awb).sort()).toEqual([first.awb, third.awb].sort());
    for (const row of rows.rows) {
      expect(row).toMatchObject({ invite_channel: 'mock', started_via: 'poller', status: 'awaiting_customer' });
      expect(row.invite_sent_at).toBeInstanceOf(Date);
      expect(row.first_contacted_at).toBeInstanceOf(Date);
      const events = await listTimelineEvents(pool, row.id);
      const types = events.map((event) => event.type);
      expect(types).toEqual(expect.arrayContaining(['conversation_started', 'opening_sent', 'invite_sent']));
      const inviteEvent = events.find((event) => event.type === 'invite_sent');
      expect(inviteEvent?.payloadRedacted).toMatchObject({ channel: 'mock', mock_message_id: expect.any(String) });
      const outbound = (await listMessages(pool, row.id)).filter((message) => message.direction === 'out');
      expect(outbound).toHaveLength(1);
    }
    expect(await isOptedOut(pool, { keyHash, phone: opted.customer.phone })).toBe(true);
    expect((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM conversations WHERE awb = $1', [opted.awb])).rows[0]?.count).toBe('0');

    // Second poll: everything deduped, no new messages/timeline events.
    const eventsBefore = (await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM timeline_events')).rows[0]?.count;
    const messagesBefore = (await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM messages')).rows[0]?.count;
    const again = await pollNdrEventsOnce({
      pool,
      config,
      orchestrator,
      limiter,
      rawTmsKey: fake.defaultApiKey,
      tmsFetch: fake.fetchImpl,
      clock,
      logger,
      inviteAdapter,
    });
    expect(again).toMatchObject({ fetched: 3, cached: 3, started: 0, skippedExisting: 2, skippedOptOut: 1 });
    expect((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM conversations')).rows[0]?.count).toBe('2');
    expect((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM timeline_events')).rows[0]?.count).toBe(eventsBefore);
    expect((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM messages')).rows[0]?.count).toBe(messagesBefore);
  });

  it('stops auto-starting once the active-conversation cap is reached while still caching NDRs', async () => {
    const clock = () => T0;
    const fake = new FakeTms({ apiKey: 'poll-key-3', now: clock });
    fake.addNdr({});
    fake.addNdr({});
    fake.addNdr({});
    const { config, orchestrator } = makeOrchestrator(fake, clock, {
      AUTO_START_NDRS: 'true',
      MAX_ACTIVE_CONVERSATIONS_PER_KEY: '1',
      INVITE_CHANNEL: 'mock',
    });
    const limiter = new TmsRateLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 12 });
    const result = await pollNdrEventsOnce({ pool, config, orchestrator, limiter, rawTmsKey: fake.defaultApiKey, tmsFetch: fake.fetchImpl, clock, logger });
    expect(result).toMatchObject({ fetched: 3, cached: 3, started: 1, capacityReached: true });
    expect(await countNdrCache(pool, hashTenantKey(fake.defaultApiKey))).toBe(3);
    expect((await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM conversations')).rows[0]?.count).toBe('1');
  });

  it('returns an empty pass without a key and rejects unsupported invite channels', async () => {
    const clock = () => T0;
    const fake = new FakeTms({ apiKey: 'poll-key-4', seedCount: 2, now: clock });
    const { config, orchestrator } = makeOrchestrator(fake, clock);
    const limiter = new TmsRateLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 12 });
    const result = await pollNdrEventsOnce({ pool, config, orchestrator, limiter, clock, logger });
    expect(result).toEqual({
      fetched: 0,
      cached: 0,
      started: 0,
      skippedExisting: 0,
      skippedOptOut: 0,
      capacityReached: false,
      errorCode: null,
    });
    expect(() => createInviteAdapter('sms')).toThrow(InviteChannelError);
    expect(createInviteAdapter('mock').channel).toBe('mock');
  });

  it('sends one reminder then hands off via the scheduler and is safe to run repeatedly', async () => {
    let now = new Date(T0);
    const clock = () => now;
    const fake = new FakeTms({ apiKey: 'sched-key', now: clock });
    const ndr = fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' });
    const config = testConfig({ TMS_BASE_URL: 'https://fake.test', TMS_DEMO_KEY: fake.defaultApiKey });
    const orchestrator = new ConversationOrchestrator({
      pool,
      config,
      tmsFetch: fake.fetchImpl,
      clock,
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, maxTotalWaitMs: 10, jitter: () => 0, sleep: async () => undefined },
    });
    const started = await orchestrator.startConversationWithNdr({ rawTmsKey: fake.defaultApiKey, ndr, startedVia: 'poller', inviteChannel: 'mock' });
    const runs: Array<{ reminders: number; handoffs: number }> = [];
    const scheduler = new ReminderScheduler({
      pool,
      config: { REMINDER_DELAY_SECONDS: 900, NO_REPLY_HANDOFF_SECONDS: 1800 },
      clock,
      logger,
      intervalMs: 10,
      onRun: (result) => runs.push({ reminders: result.remindersSent.length, handoffs: result.handoffs.length }),
    });
    now = new Date(now.getTime() + 901 * 1000);
    scheduler.start();
    const deadline = Date.now() + 500;
    while (runs.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    scheduler.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs.reduce((sum, run) => sum + run.reminders, 0)).toBe(1);
    const afterReminder = await getConversationById(pool, started.conversationId);
    expect(afterReminder?.reminderCount).toBe(1);
    const outbound = (await listMessages(pool, started.conversationId)).filter((message) => message.direction === 'out');
    expect(outbound).toHaveLength(2);

    now = new Date(now.getTime() + 1801 * 1000);
    const handoff = await scheduler.runOnce();
    expect(handoff.handoffs).toEqual([started.conversationId]);
    const final = await getConversationById(pool, started.conversationId);
    expect(final?.status).toBe('handoff');
    expect(final?.outcomeAction).toBe('no_reply');
    expect((await scheduler.runOnce()).handoffs).toEqual([]);
    expect((await listMessages(pool, started.conversationId)).filter((message) => message.direction === 'out').length).toBe(2);
  });

  it('startWorkers wires the poller and scheduler and stops both cleanly', async () => {
    const clock = () => T0;
    const fake = new FakeTms({ apiKey: 'worker-key', seedCount: 1, now: clock });
    const { config, orchestrator } = makeOrchestrator(fake, clock, { AUTO_START_NDRS: 'true', INVITE_CHANNEL: 'mock' });
    const limiter = new TmsRateLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 12 });
    const handle = startWorkers({
      pool,
      config,
      orchestrator,
      limiter,
      logger,
      clock,
      tmsFetch: fake.fetchImpl,
      pollerIntervalMs: 25,
      schedulerIntervalMs: 25,
    });
    try {
      expect(handle.poller).not.toBeNull();
      const keyHash = hashTenantKey(fake.defaultApiKey);
      const deadline = Date.now() + 1000;
      let conversations = 0;
      let states = 0;
      while (Date.now() < deadline) {
        const row = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM conversations WHERE key_hash = $1', [keyHash]);
        conversations = Number(row.rows[0]?.count ?? '0');
        const stateRow = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM poller_state WHERE key_hash = $1', [keyHash]);
        states = Number(stateRow.rows[0]?.count ?? '0');
        if (conversations === 1 && states === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(conversations).toBe(1);
      expect(states).toBe(1);
    } finally {
      await handle.stop();
      await handle.stop();
    }
  });
});
