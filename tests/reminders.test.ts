import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConversationOrchestrator } from '../src/agent/orchestrator.js';
import { processDueReminders } from '../src/agent/reminders.js';
import { FakeTms } from '../src/eval/fakeTms.js';
import {
  getConversationById,
  listMessages,
  listTimelineEvents,
  recordOptOut,
  seedBrandConfigs,
} from '../src/db/repositories.js';
import { getTemplate } from '../src/safety/templates.js';
import { testConfig } from './helpers/env.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';

const REMINDER_DELAY_SECONDS = 15 * 60;
const HANDOFF_DELAY_SECONDS = 30 * 60;

describe('reminder and no-reply handoff scheduler', () => {
  let pool: pg.Pool;
  let fake: FakeTms;
  let now: Date;
  let orchestrator: ConversationOrchestrator;

  beforeAll(async () => {
    pool = await createMigratedTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateDomainTables(pool);
    await seedBrandConfigs(pool);
    now = new Date('2026-01-05T06:00:00.000Z');
    fake = new FakeTms({ now: () => now, servedPincodes: ['560038'] });
    orchestrator = new ConversationOrchestrator({
      pool,
      config: testConfig({ TMS_BASE_URL: 'https://fake-tms.test' }),
      tmsFetch: fake.fetchImpl,
      clock: () => now,
    });
  });

  async function startConversation() {
    const ndr = fake.addNdr({
      reason_code: 'CUSTOMER_NOT_REACHABLE',
      preferred_language: 'hi',
      city: 'Mumbai',
      phone: '9876543210',
    });
    return orchestrator.startConversationWithNdr({ rawTmsKey: fake.defaultApiKey, ndr, startedVia: 'poller', inviteChannel: 'mock' });
  }

  function advance(seconds: number): void {
    now = new Date(now.getTime() + seconds * 1000);
  }

  it('sends exactly one reminder after 15 min, then hands off 30 min later, with no duplicate sends', async () => {
    const started = await startConversation();
    const id = started.conversationId;

    advance(14 * 60);
    expect(await processDueReminders({ pool, config: { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS }, clock: () => now })).toEqual({
      remindersSent: [],
      handoffs: [],
      optedOutSkipped: [],
    });

    advance(60);
    const first = await processDueReminders({ pool, config: { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS }, clock: () => now });
    expect(first.remindersSent).toHaveLength(1);
    expect(first.remindersSent[0]?.conversationId).toBe(id);
    expect(first.remindersSent[0]?.text).toBe(getTemplate('hi', 'reminder'));
    expect(first.handoffs).toEqual([]);

    const afterReminder = await getConversationById(pool, id);
    expect(afterReminder?.reminderCount).toBe(1);
    expect(afterReminder?.status).toBe('awaiting_customer');
    expect(afterReminder?.outcomeAction).toBeNull();
    expect((await listMessages(pool, id)).filter((message) => message.direction === 'out')).toHaveLength(2);

    // Calling again at the same time must not send a second reminder.
    const duplicate = await processDueReminders({ pool, config: { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS }, clock: () => now });
    expect(duplicate.remindersSent).toEqual([]);

    advance(29 * 60);
    const beforeHandoff = await processDueReminders({ pool, config: { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS }, clock: () => now });
    expect(beforeHandoff).toEqual({ remindersSent: [], handoffs: [], optedOutSkipped: [] });

    advance(60);
    const handoff = await processDueReminders({ pool, config: { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS }, clock: () => now });
    expect(handoff.remindersSent).toEqual([]);
    expect(handoff.handoffs).toEqual([id]);

    const afterHandoff = await getConversationById(pool, id);
    expect(afterHandoff?.status).toBe('handoff');
    expect(afterHandoff?.outcomeAction).toBe('no_reply');
    expect((await listMessages(pool, id)).filter((message) => message.direction === 'out')).toHaveLength(2);
    const events = await listTimelineEvents(pool, id);
    expect(events.filter((event) => event.type === 'reminder_sent')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'handoff_no_reply')).toHaveLength(1);

    advance(60 * 60);
    const later = await processDueReminders({ pool, config: { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS }, clock: () => now });
    expect(later).toEqual({ remindersSent: [], handoffs: [], optedOutSkipped: [] });
  });

  it('cancels reminders when the customer replies before the delay', async () => {
    const started = await startConversation();
    advance(5 * 60);
    const reply = await orchestrator.handleCustomerMessage(started.conversationId, 'कल सुबह भेज दीजिए');
    expect(reply.status).toBe('awaiting_confirm');

    advance(10 * 60);
    const result = await processDueReminders({ pool, config: { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS }, clock: () => now });
    expect(result.remindersSent).toEqual([]);
    const messages = await listMessages(pool, started.conversationId);
    expect(messages.filter((message) => message.sender === 'agent' && message.textRaw === getTemplate('hi', 'reminder'))).toHaveLength(0);
  });

  it('re-checks opt-out immediately before sending and skips opted-out customers', async () => {
    const started = await startConversation();
    await recordOptOut(pool, { keyHash: started.conversation.keyHash, phone: '9876543210', awb: started.conversation.awb });
    advance(16 * 60);
    const result = await processDueReminders({ pool, config: { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS }, clock: () => now });
    expect(result.remindersSent).toEqual([]);
    expect(result.optedOutSkipped).toEqual([started.conversationId]);
    const conv = await getConversationById(pool, started.conversationId);
    expect(conv?.status).toBe('opted_out');
    const messages = await listMessages(pool, started.conversationId);
    expect(messages.filter((message) => message.textRaw === getTemplate('hi', 'reminder'))).toHaveLength(0);
  });

  it('claims due conversations with row locks so concurrent schedulers send one reminder', async () => {
    const started = await startConversation();
    advance(16 * 60);
    const config = { REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: HANDOFF_DELAY_SECONDS };
    const [first, second] = await Promise.all([
      processDueReminders({ pool, config, clock: () => now }),
      processDueReminders({ pool, config, clock: () => now }),
    ]);
    const totalSent = first.remindersSent.length + second.remindersSent.length;
    expect(totalSent).toBe(1);
    const outbound = (await listMessages(pool, started.conversationId)).filter((message) => message.direction === 'out');
    expect(outbound).toHaveLength(2);
  });
});
