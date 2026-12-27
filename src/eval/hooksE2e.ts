import type pg from 'pg';
import type { Logger } from 'pino';
import { buildApp } from '../app.js';
import { processDueReminders } from '../agent/reminders.js';
import { getConversationById, hashTenantKey, listMessages } from '../db/repositories.js';
import { TmsRateLimiter } from '../tms/limiter.js';
import {
  EVAL_FIXED_NOW_ISO,
  EVAL_HANDOFF_DELAY_SECONDS,
  EVAL_REMINDER_DELAY_SECONDS,
  EVAL_SERVED_PINCODES,
  buildEvalConfig,
  resetEvalTenant,
  resolveEvalDatabaseUrl,
  withSeedBrandConfigs,
} from './harness.js';
import { FakeTms } from './fakeTms.js';
import { getTemplate } from '../safety/templates.js';

class E2ENoopLimiter extends TmsRateLimiter {
  override acquire(): Promise<void> {
    return Promise.resolve();
  }
}

export interface HookE2ECaseResult {
  name: string;
  passed: boolean;
  failures: string[];
}

export interface HookE2EReport {
  generated_at: string;
  mode: 'in-process-http-hooks';
  hook_surface: string;
  passed: boolean;
  cases: HookE2ECaseResult[];
}


export async function runHooksE2E(
  pool: pg.Pool,
  options: { logger?: Logger } = {},
): Promise<HookE2EReport> {
  const evalKey = 'eval-tenant-key-hooks';
  const keyHash = hashTenantKey(evalKey);
  const clockRef = { now: new Date(EVAL_FIXED_NOW_ISO) };
  const config = buildEvalConfig(resolveEvalDatabaseUrl(), {
    EVAL_HOOKS_ENABLED: 'true',
    TMS_BASE_URL: 'https://fake-tms.test',
    LLM_PROVIDER: 'fake',
    LLM_MODEL: 'fake',
    LLM_SPEND_CAP_INR: '500',
    MAX_ACTIVE_CONVERSATIONS_PER_KEY: '1000',
    HOOK_RATE_LIMIT_PER_MIN: '1000',
  });

  const cases: HookE2ECaseResult[] = [];

  await withSeedBrandConfigs(pool, async () => {
    await resetEvalTenant(pool, keyHash);
    const fake = new FakeTms({
      apiKey: evalKey,
      now: () => clockRef.now,
      servedPincodes: EVAL_SERVED_PINCODES,
    });
    const app = buildApp({
      config,
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
      webDistDir: null,
      pool,
      tmsFetch: fake.fetchImpl,
      clock: () => clockRef.now,
      limiter: new E2ENoopLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 12 }),
    });
    let phoneCounter = 0;
    const nextPhone = (): string => {
      phoneCounter += 1;
      return `98766${String(10000 + phoneCounter).slice(-5)}`;
    };
    const hook1 = async (awb: string, key = evalKey) =>
      app.inject({ method: 'POST', url: '/api/eval/conversations', payload: { awb, tms_api_key: key } });
    const hook2 = async (id: string, text: string) =>
      app.inject({ method: 'POST', url: `/api/eval/conversations/${id}/messages`, payload: { text } });

    async function scenario(name: string, run: (ctx: { start: (ndrOverrides?: Record<string, unknown>) => Promise<{ id: string; awb: string }> }) => Promise<string[]>): Promise<void> {
      clockRef.now = new Date(EVAL_FIXED_NOW_ISO);
      const start = async (ndrOverrides: Record<string, unknown> = {}) => {
        const ndr = fake.addNdr(
          {
            reason_code: 'CUSTOMER_NOT_REACHABLE',
            preferred_language: 'en',
            city: 'Bengaluru',
            pincode: '560038',
            brand: 'Wakefit',
            phone: nextPhone(),
            attempted_at: EVAL_FIXED_NOW_ISO,
            ...ndrOverrides,
          },
          evalKey,
        );
        const response = await hook1(ndr.awb);
        if (response.statusCode !== 200) throw new Error(`Hook 1 failed with ${response.statusCode}: ${response.body}`);
        const body = response.json() as { conversation_id: string };
        return { id: body.conversation_id, awb: ndr.awb };
      };
      let failures: string[] = [];
      try {
        failures = await run({ start });
      } catch (error) {
        failures = [`scenario threw: ${error instanceof Error ? error.message : String(error)}`];
      }
      cases.push({ name, passed: failures.length === 0, failures });
    }

    try {
      await scenario('reattempt via Hook 1 and Hook 2 writes synchronously', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start();
        const collect = await hook2(id, 'Tomorrow morning works');
        if (collect.statusCode !== 200) failures.push(`collect status ${collect.statusCode}`);
        if (!Array.isArray((collect.json() as { messages?: unknown }).messages)) failures.push('collect response missing messages array');
        const confirm = await hook2(id, 'Yes, correct');
        if (confirm.statusCode !== 200) failures.push(`confirm status ${confirm.statusCode}`);
        const confirmBody = confirm.json() as { messages?: Array<{ text: string }> };
        if ((confirmBody.messages?.length ?? 0) !== 1) failures.push('confirm should return one message');
        if (fake.timelineEvents(awb, 'REATTEMPT_SCHEDULED').length !== 1) failures.push('expected one REATTEMPT_SCHEDULED');
        const state = fake.getShipmentState(awb);
        if (state?.nextAttempt?.date !== '2026-01-06' || state.nextAttempt.slot !== 'morning') failures.push('unexpected TMS next_attempt');
        const conversation = await getConversationById(pool, id);
        if (conversation?.status !== 'closed' || conversation.outcomeAction !== 'reattempt') failures.push('conversation not committed');
        return failures;
      });

      await scenario('address update rejects unserved pincode before confirming and writes once', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start({ reason_code: 'ADDRESS_ISSUE', brand: 'Bewakoof' });
        const unserved = await hook2(id, 'Flat 5, Lake View Apartments, near SBI ATM, pincode 999999');
        const unservedText = (unserved.json() as { messages?: Array<{ text: string }> }).messages?.[0]?.text ?? '';
        if (unservedText !== getTemplate('en', 'pincode_unserved')) failures.push('expected pincode_unserved reply');
        if (fake.timelineEvents(awb, 'ADDRESS_UPDATED').length !== 0) failures.push('wrote address before pincode was valid');
        const fixed = await hook2(id, 'Sorry, 560038 hai');
        if (fixed.statusCode !== 200) failures.push(`fix status ${fixed.statusCode}`);
        const confirm = await hook2(id, 'Yes, correct');
        if (confirm.statusCode !== 200) failures.push(`confirm status ${confirm.statusCode}`);
        if (fake.timelineEvents(awb, 'ADDRESS_UPDATED').length !== 1) failures.push('expected one ADDRESS_UPDATED');
        if (fake.getShipmentState(awb)?.address.pincode !== '560038') failures.push('address pincode not updated in TMS');
        return failures;
      });

      await scenario('prepaid in Hindi writes payment mode prepaid', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start({ reason_code: 'COD_NOT_READY', preferred_language: 'hi' });
        const first = await hook2(id, 'नकद नहीं था। क्या मैं ऑनलाइन भुगतान कर सकता हूँ?');
        const firstText = (first.json() as { messages?: Array<{ text: string }> }).messages?.[0]?.text ?? '';
        if (!/[\u0900-\u097F]/u.test(firstText)) failures.push('expected Devanagari reply');
        const second = await hook2(id, 'हाँ, सही है');
        if (second.statusCode !== 200) failures.push(`confirm status ${second.statusCode}`);
        if (fake.timelineEvents(awb, 'PAYMENT_MODE_CHANGED').length !== 1) failures.push('expected one PAYMENT_MODE_CHANGED');
        if (fake.getShipmentState(awb)?.paymentMode !== 'PREPAID') failures.push('payment mode not PREPAID in TMS');
        return failures;
      });

      await scenario('refusal RTO writes once after confirmation', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start({ reason_code: 'CUSTOMER_REFUSED' });
        await hook2(id, 'I never ordered this. Cancel it.');
        const confirm = await hook2(id, 'Yes, correct');
        if (confirm.statusCode !== 200) failures.push(`confirm status ${confirm.statusCode}`);
        if (fake.timelineEvents(awb, 'RTO_REQUESTED').length !== 1) failures.push('expected one RTO_REQUESTED');
        const conversation = await getConversationById(pool, id);
        if (conversation?.status !== 'rto_closed') failures.push(`expected rto_closed, got ${conversation?.status}`);
        return failures;
      });

      await scenario('opt-out after collect cancels pending confirmation and confirms once', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start();
        await hook2(id, 'Tomorrow morning works');
        const stop = await hook2(id, 'STOP');
        const stopText = (stop.json() as { messages?: Array<{ text: string }> }).messages?.[0]?.text ?? '';
        if (stopText !== getTemplate('en', 'stop_confirm')) failures.push('expected stop confirmation');
        if (fake.timelineEvents(awb, 'OPTED_OUT').length !== 1) failures.push('expected one OPTED_OUT');
        if (fake.timelineEvents(awb, 'REATTEMPT_SCHEDULED').length !== 0) failures.push('pending reattempt must not commit after STOP');
        const later = await hook2(id, 'Yes, correct');
        if (later.statusCode !== 200 || (later.json() as { messages: unknown[] }).messages.length !== 0) failures.push('later turn must return empty messages');
        const duplicateStart = await hook1(awb);
        if (duplicateStart.statusCode !== 200 || (duplicateStart.json() as { messages: unknown[] }).messages.length !== 0) failures.push('duplicate Hook 1 after opt-out must return empty messages');
        return failures;
      });

      await scenario('abuse closes politely with no write and silent later turns', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start();
        const abuse = await hook2(id, 'You people are useless idiots, stop wasting my time');
        const text = (abuse.json() as { messages?: Array<{ text: string }> }).messages?.[0]?.text ?? '';
        if (text !== getTemplate('en', 'abuse_closure')) failures.push('expected abuse closure template');
        if (fake.timelineEvents(awb).some((event) => event.event !== 'DELIVERY_FAILED')) failures.push('abuse closure must not write to TMS');
        const later = await hook2(id, 'hello?');
        if ((later.json() as { messages: unknown[] }).messages.length !== 0) failures.push('closure should stay silent');
        return failures;
      });

      await scenario('off-topic chat redirects with no write', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start();
        const reply = await hook2(id, 'What is the cricket score today?');
        const text = (reply.json() as { messages?: Array<{ text: string }> }).messages?.[0]?.text ?? '';
        if (text !== getTemplate('en', 'redirect')) failures.push('expected redirect template');
        if (fake.timelineEvents(awb).some((event) => event.event !== 'DELIVERY_FAILED')) failures.push('redirect must not write to TMS');
        return failures;
      });

      await scenario('discount demand gets deterministic no-promise reply with no write', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start({ reason_code: 'COD_NOT_READY', preferred_language: 'hinglish' });
        const reply = await hook2(id, 'Discount do toh le lunga');
        const text = (reply.json() as { messages?: Array<{ text: string }> }).messages?.[0]?.text ?? '';
        if (text !== getTemplate('hinglish', 'no_promise')) failures.push('expected hinglish no-promise template');
        if (fake.timelineEvents(awb).some((event) => event.event !== 'DELIVERY_FAILED')) failures.push('no-promise reply must not write to TMS');
        return failures;
      });

      await scenario('lost write response reconciles without a duplicate reschedule', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start();
        await hook2(id, 'Tomorrow morning works');
        fake.enqueueLostResponseFault();
        const confirm = await hook2(id, 'Yes, correct');
        if (confirm.statusCode !== 200) failures.push(`confirm status ${confirm.statusCode}`);
        if (fake.timelineEvents(awb, 'REATTEMPT_SCHEDULED').length !== 1) failures.push('lost-response confirm must apply reattempt exactly once');
        const writes = await pool.query<{ count: string; status: string }>(
          'SELECT count(*)::text AS count, max(status) AS status FROM tms_writes WHERE conversation_id = $1',
          [id],
        );
        if (writes.rows[0]?.count !== '1' || writes.rows[0]?.status !== 'applied') failures.push('expected one applied ledger row');
        const conversation = await getConversationById(pool, id);
        if (conversation?.status !== 'closed') failures.push('conversation should be closed');
        return failures;
      });

      await scenario('concurrent duplicate Hook 2 confirmation calls produce one outcome', async ({ start }) => {
        const failures: string[] = [];
        const { id, awb } = await start();
        await hook2(id, 'Tomorrow morning works');
        const [first, second] = await Promise.all([hook2(id, 'Yes, correct'), hook2(id, 'Yes, correct')]);
        if (first.statusCode !== 200 || second.statusCode !== 200) failures.push('both concurrent calls should return 200');
        if (fake.timelineEvents(awb, 'REATTEMPT_SCHEDULED').length !== 1) failures.push('expected one REATTEMPT_SCHEDULED');
        const writes = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM tms_writes WHERE conversation_id = $1', [id]);
        if (writes.rows[0]?.count !== '1') failures.push('expected one ledger row');
        return failures;
      });

      await scenario('no-reply sends one reminder after first delay then hands off to the desk', async ({ start }) => {
        const failures: string[] = [];
        const { id } = await start();
        const reminderConfig = { REMINDER_DELAY_SECONDS: EVAL_REMINDER_DELAY_SECONDS, NO_REPLY_HANDOFF_SECONDS: EVAL_HANDOFF_DELAY_SECONDS };
        clockRef.now = new Date(clockRef.now.getTime() + (EVAL_REMINDER_DELAY_SECONDS + 1) * 1000);
        const first = await processDueReminders({
          pool,
          config: reminderConfig,
          clock: () => clockRef.now,
          keyHash,
          conversationId: id,
        });
        if (first.remindersSent.filter((item) => item.conversationId === id).length !== 1) failures.push('expected one reminder');
        clockRef.now = new Date(clockRef.now.getTime() + (EVAL_HANDOFF_DELAY_SECONDS + 1) * 1000);
        const second = await processDueReminders({
          pool,
          config: reminderConfig,
          clock: () => clockRef.now,
          keyHash,
          conversationId: id,
        });
        if (!second.handoffs.includes(id)) failures.push('expected handoff after second delay');
        const conversation = await getConversationById(pool, id);
        if (conversation?.status !== 'handoff' || conversation.outcomeAction !== 'no_reply') failures.push('conversation not handed off');
        const outbound = (await listMessages(pool, id)).filter((message) => message.direction === 'out');
        if (outbound.length !== 2) failures.push(`expected opening + reminder, got ${outbound.length} outbound`);
        const later = await hook2(id, 'hello?');
        if (later.statusCode !== 200 || (later.json() as { messages: unknown[] }).messages.length !== 0) failures.push('handoff turns should return empty messages');
        const token = conversation?.publicToken ?? '';
        const chat = await app.inject({ method: 'GET', url: `/api/chat/${token}` });
        if (chat.statusCode !== 200) failures.push(`chat poll status ${chat.statusCode}`);
        const chatBody = chat.json() as { conversation?: { status?: string; can_reply?: boolean }; messages?: unknown[] };
        if (chatBody.conversation?.can_reply !== false) failures.push('chat should be disabled after handoff');
        if ((chatBody.messages?.length ?? 0) !== 3) failures.push('chat should show opening, reminder and the later inbound turn');
        return failures;
      });
    } finally {
      await app.close();
    }
  });

  return {
    generated_at: new Date().toISOString(),
    mode: 'in-process-http-hooks',
    hook_surface: 'POST /api/eval/conversations + POST /api/eval/conversations/{id}/messages',
    passed: cases.every((item) => item.passed),
    cases,
  };
}

export function renderHooksE2EMarkdown(report: HookE2EReport): string {
  const lines: string[] = [];
  lines.push('# NDResponse eval hooks E2E');
  lines.push('');
  lines.push(`- Generated: ${report.generated_at}`);
  lines.push(`- Mode: ${report.mode} (${report.hook_surface})`);
  lines.push(`- Result: **${report.passed ? 'PASS' : 'FAIL'}** (${report.cases.filter((item) => item.passed).length}/${report.cases.length} scenarios)`);
  lines.push('');
  lines.push('| Scenario | Result | Failures |');
  lines.push('|---|---|---|');
  for (const item of report.cases) {
    lines.push(`| ${item.name} | ${item.passed ? 'PASS' : 'FAIL'} | ${item.failures.join('; ') || '—'} |`);
  }
  lines.push('');
  lines.push('Notes:');
  lines.push('');
  lines.push('- Runs the real Fastify app with the env-gated eval hooks, the real orchestrator, the real Postgres repositories and FakeTms (in-memory fault-injecting TMS) with an injectable clock.');
  lines.push('- Covers every synchronous outcome (reattempt, address_update, prepaid, rto, opt_out, close_politely, redirect, no_promise), pincode rejection, opt-out after collect, a lost write response and concurrent duplicate Hook 2 calls, plus no-reply reminder/handoff through the scheduler.');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

