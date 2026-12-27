import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ConversationOrchestrator } from '../src/agent/orchestrator.js';
import { hashTenantKey, seedBrandConfigs } from '../src/db/repositories.js';
import { FakeTms } from '../src/eval/fakeTms.js';
import { FakeLlmProvider, LlmGateway } from '../src/llm/index.js';
import { getTemplate } from '../src/safety/templates.js';
import { TmsClient } from '../src/tms/client.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';
import { testConfig } from './helpers/env.js';
import { createTestLogger } from './helpers/logs.js';

const T0 = new Date('2026-01-05T06:00:00.000Z'); // Monday 11:30 IST
const SERVED_PINCODES = ['560038', '400001'];

interface ConsoleHarness {
  app: ReturnType<typeof buildApp>;
  fake: FakeTms;
  orchestrator: ConversationOrchestrator;
  pool: pg.Pool;
  setNow: (date: Date) => void;
}

describe('ops console API', () => {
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

  async function makeConsole(options: { demoKey?: string | undefined; configOverrides?: Record<string, string | undefined> } = {}): Promise<ConsoleHarness> {
    let now = new Date(T0);
    const clock = () => now;
    const fake = new FakeTms({ now: clock, servedPincodes: SERVED_PINCODES });
    const env: Record<string, string | undefined> = {
      TMS_BASE_URL: 'https://fake.test',
      LLM_PROVIDER: 'fake',
      LLM_SPEND_CAP_INR: '500',
      EVAL_HOOKS_ENABLED: 'true',
      INFRA_COST_PER_CONVERSATION_INR: '2',
      ...options.configOverrides,
    };
    if (options.demoKey !== undefined) env.TMS_DEMO_KEY = options.demoKey;
    const config = testConfig(env);
    const llm = new FakeLlmProvider({ model: 'deepseek-v4.1-flash', defaultText: '{"intent":"other"}' });
    const gateway = new LlmGateway({ provider: llm, spendCapInr: 500 });
    const orchestrator = new ConversationOrchestrator({
      pool,
      config,
      llmGateway: gateway,
      tmsFetch: fake.fetchImpl,
      clock,
      retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1, maxTotalWaitMs: 10, jitter: () => 0, sleep: async () => undefined },
    });
    const app = buildApp({
      config,
      logger: createTestLogger('silent').logger,
      webDistDir: null,
      pool,
      orchestrator,
      llmGateway: gateway,
      tmsFetch: fake.fetchImpl,
      clock,
    });
    return { app, fake, orchestrator, pool, setNow: (date) => { now = date; } };
  }

  async function login(app: ReturnType<typeof buildApp>, password = 'NDR-rescue-2026-strong') {
    const response = await app.inject({ method: 'POST', url: '/api/console/login', payload: { password } });
    const setCookie = response.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    const cookie = (cookieHeader ?? '').split(';')[0] ?? '';
    const body = response.json() as { csrf_token?: string; authenticated?: boolean };
    return { response, cookie, csrf: body.csrf_token ?? '', setCookie: cookieHeader ?? '' };
  }

  async function createTenantKey(fake: FakeTms, name: string): Promise<string> {
    const client = new TmsClient({ baseUrl: 'https://fake.test', apiKey: 'none', fetchImpl: fake.fetchImpl });
    const created = await client.createTenant({ name });
    return created.api_key;
  }

  async function resolvedReattempt(
    h: ConsoleHarness,
    apiKey: string,
    attemptedOffsetSeconds: number,
    extra: Record<string, unknown> = {},
  ): Promise<{ conversationId: string; awb: string }> {
    const attemptedAt = new Date(T0.getTime() - attemptedOffsetSeconds * 1000).toISOString();
    const ndr = h.fake.addNdr(
      {
        reason_code: 'CUSTOMER_NOT_REACHABLE',
        preferred_language: 'en',
        brand: 'Wakefit',
        customer_name: 'Asha Verma',
        phone: '9876543210',
        attempted_at: attemptedAt,
        ...extra,
      },
      apiKey,
    );
    const started = await h.orchestrator.startConversationWithNdr({
      rawTmsKey: apiKey,
      ndr,
      startedVia: 'eval_hook',
    });
    await h.orchestrator.handleCustomerMessage(started.conversationId, 'Tomorrow morning works');
    await h.orchestrator.handleCustomerMessage(started.conversationId, 'Yes, correct');
    return { conversationId: started.conversationId, awb: ndr.awb };
  }

  it('authenticates with hardened cookie, CSRF protection, session expiry/revocation and login rate limit', async () => {
    const h = await makeConsole();
    try {
      expect((await h.app.inject({ method: 'GET', url: '/api/console/metrics' })).statusCode).toBe(401);
      expect((await h.app.inject({ method: 'GET', url: '/api/console/session' })).statusCode).toBe(401);

      const wrong = await h.app.inject({ method: 'POST', url: '/api/console/login', payload: { password: 'wrong-password-123' } });
      expect(wrong.statusCode).toBe(401);
      expect(wrong.body).not.toContain('wrong-password-123');
      expect(wrong.body).not.toContain('NDR-rescue-2026-strong');

      const ok = await login(h.app);
      expect(ok.response.statusCode).toBe(200);
      expect(ok.response.json()).toMatchObject({ authenticated: true, csrf_token: expect.any(String) });
      expect(ok.cookie).toMatch(/^ndr_ops_session=/);
      expect(ok.setCookie).toContain('HttpOnly');
      expect(ok.setCookie).toContain('Secure');
      expect(ok.setCookie).toMatch(/SameSite=Lax/i);
      expect(ok.setCookie).toContain('Path=/');

      const session = await h.app.inject({ method: 'GET', url: '/api/console/session', headers: { cookie: ok.cookie } });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toMatchObject({ authenticated: true, csrf_token: ok.csrf });
      expect(session.body).not.toContain(h.fake.defaultApiKey);

      // Tampered signature is rejected.
      const tampered = await h.app.inject({ method: 'GET', url: '/api/console/session', headers: { cookie: `${ok.cookie}tampered` } });
      expect(tampered.statusCode).toBe(401);

      // State-changing route requires CSRF token.
      const brandUpdate = { tone: 'formal', allowed_actions: ['reattempt'], languages: ['en'] };
      const noCsrf = await h.app.inject({
        method: 'PUT',
        url: `/api/console/brands/${encodeURIComponent('Wakefit')}`,
        headers: { cookie: ok.cookie },
        payload: brandUpdate,
      });
      expect(noCsrf.statusCode).toBe(403);
      const badCsrf = await h.app.inject({
        method: 'PUT',
        url: `/api/console/brands/${encodeURIComponent('Wakefit')}`,
        headers: { cookie: ok.cookie, 'x-csrf-token': 'not-the-token' },
        payload: brandUpdate,
      });
      expect(badCsrf.statusCode).toBe(403);
      const withCsrf = await h.app.inject({
        method: 'PUT',
        url: `/api/console/brands/${encodeURIComponent('Wakefit')}`,
        headers: { cookie: ok.cookie, 'x-csrf-token': ok.csrf },
        payload: brandUpdate,
      });
      expect(withCsrf.statusCode).toBe(200);

      // Logout revokes the session server-side and clears the cookie.
      const logout = await h.app.inject({
        method: 'POST',
        url: '/api/console/logout',
        headers: { cookie: ok.cookie, 'x-csrf-token': ok.csrf },
      });
      expect(logout.statusCode).toBe(200);
      expect(String(logout.headers['set-cookie'])).toContain('Max-Age=0');
      const afterLogout = await h.app.inject({ method: 'GET', url: '/api/console/session', headers: { cookie: ok.cookie } });
      expect(afterLogout.statusCode).toBe(401);

      // Login rate limiting (5/min per IP) blocks the 6th attempt in the window.
      h.app.services.loginRateLimiter.reset();
      for (let index = 0; index < 5; index += 1) {
        const attempt = await h.app.inject({ method: 'POST', url: '/api/console/login', payload: { password: 'wrong-password-123' } });
        expect(attempt.statusCode).toBe(401);
      }
      const blocked = await h.app.inject({ method: 'POST', url: '/api/console/login', payload: { password: 'NDR-rescue-2026-strong' } });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      await h.app.close();
    }
  });

  it('computes tenant-scoped metrics: 30-min contact %, agent-resolved %, TTR median/p90 and cost/rescue', async () => {
    const h = await makeConsole({ demoKey: 'fake-tms-key-0001' });
    try {
      const demoKey = h.fake.defaultApiKey;
      const demoHash = hashTenantKey(demoKey);
      const resolved: Array<{ conversationId: string; awb: string }> = [];
      for (const offset of [100, 200, 1900, 2000]) {
        resolved.push(await resolvedReattempt(h, demoKey, offset));
      }
      // Opt-out conversation (not within 30 min, counts as opt-out, never agent-resolved).
      const optNdr = h.fake.addNdr(
        {
          reason_code: 'CUSTOMER_NOT_REACHABLE',
          preferred_language: 'en',
          attempted_at: new Date(T0.getTime() - 4000 * 1000).toISOString(),
        },
        demoKey,
      );
      const optStarted = await h.orchestrator.startConversationWithNdr({ rawTmsKey: demoKey, ndr: optNdr });
      await h.orchestrator.handleCustomerMessage(optStarted.conversationId, 'STOP');
      // Address-issue conversation left pending.
      const addrNdr = h.fake.addNdr(
        {
          reason_code: 'ADDRESS_ISSUE',
          preferred_language: 'hi',
          brand: 'Plum',
          attempted_at: new Date(T0.getTime() - 4000 * 1000).toISOString(),
        },
        demoKey,
      );
      await h.orchestrator.startConversationWithNdr({ rawTmsKey: demoKey, ndr: addrNdr });

      // One LLM call cost entry for the demo tenant; 10 INR total.
      await pool.query(
        `INSERT INTO llm_calls (conversation_id, key_hash, purpose, provider, model, prompt_redacted, response_redacted,
           prompt_tokens, completion_tokens, cost_inr, latency_ms, guardrail_status, created_at)
         VALUES ($1, $2, 'intent', 'fake', 'deepseek-v4.1-flash', '[]'::jsonb, '{}', 100, 20, 10, 12, 'not_checked', $3)`,
        [resolved[0]?.conversationId ?? null, demoHash, T0.toISOString()],
      );

      // Another tenant with a resolved conversation must never mix into default demo metrics.
      const otherKey = await createTenantKey(h.fake, 'judge-isolated');
      const otherHash = hashTenantKey(otherKey);
      const otherResolved = await resolvedReattempt(h, otherKey, 50);
      await pool.query(
        `INSERT INTO llm_calls (conversation_id, key_hash, purpose, provider, model, prompt_redacted, response_redacted,
           prompt_tokens, completion_tokens, cost_inr, latency_ms, guardrail_status, created_at)
         VALUES ($1, $2, 'intent', 'fake', 'deepseek-v4.1-flash', '[]'::jsonb, '{}', 100, 20, 3, 10, 'not_checked', $3)`,
        [otherResolved.conversationId, otherHash, T0.toISOString()],
      );

      const auth = await login(h.app);
      const headers = { cookie: auth.cookie };

      const metricsRes = await h.app.inject({ method: 'GET', url: '/api/console/metrics', headers });
      expect(metricsRes.statusCode).toBe(200);
      const metrics = metricsRes.json() as Record<string, unknown> & {
        ttr: { median_seconds: number; p90_seconds: number; sample_size: number; fallback_count: number };
        cost_per_agent_resolved: Record<string, unknown>;
      };
      expect(metrics.tenant).toMatchObject({ key_hash: demoHash, source: 'demo' });
      expect(metrics).toMatchObject({
        total_ndrs: 6,
        total_conversations: 6,
        contacted: 6,
        contact_rate_pct: 100,
        contacted_within_30_min: 2,
        agent_resolved: 4,
        handoffs: 0,
        opt_outs: 1,
        llm_cost_inr: 10,
        llm_calls_count: 1,
        tms_write_failures: 0,
      });
      expect(metrics.contacted_within_30_min_pct).toBeCloseTo(33.3, 1);
      expect(metrics.agent_resolved_pct).toBeCloseTo(66.7, 1);
      expect(metrics.ttr).toEqual({ median_seconds: 1050, p90_seconds: 2000, sample_size: 4, fallback_count: 0 });
      expect(metrics.cost_per_agent_resolved).toMatchObject({
        llm_only_inr: 2.5,
        infra_assumption_inr: 12,
        loaded_inr: 5.5,
        agent_resolved_count: 4,
        infra_cost_per_conversation_inr: 2,
      });

      // Explicit tenant selector shows only the other tenant's data.
      const otherRes = await h.app.inject({ method: 'GET', url: `/api/console/metrics?tenant=${otherHash}`, headers });
      expect(otherRes.statusCode).toBe(200);
      const otherMetrics = otherRes.json() as Record<string, unknown>;
      expect(otherMetrics.tenant).toMatchObject({ key_hash: otherHash, source: 'explicit' });
      expect(otherMetrics).toMatchObject({
        total_ndrs: 1,
        total_conversations: 1,
        contacted_within_30_min: 1,
        contacted_within_30_min_pct: 100,
        agent_resolved: 1,
        agent_resolved_pct: 100,
        llm_cost_inr: 3,
      });
      expect((otherMetrics.ttr as { median_seconds: number }).median_seconds).toBe(50);
      expect((otherMetrics.cost_per_agent_resolved as { llm_only_inr: number }).llm_only_inr).toBe(3);

      const badTenant = await h.app.inject({ method: 'GET', url: '/api/console/metrics?tenant=not-a-hash', headers });
      expect(badTenant.statusCode).toBe(400);
    } finally {
      await h.app.close();
    }
  });

  it('requires an explicit tenant filter when no demo key is configured and accounts for TTR fallback', async () => {
    const h = await makeConsole({ demoKey: undefined });
    try {
      const auth = await login(h.app);
      const headers = { cookie: auth.cookie };
      const noTenant = await h.app.inject({ method: 'GET', url: '/api/console/metrics', headers });
      expect(noTenant.statusCode).toBe(400);
      expect(noTenant.json()).toEqual({ error: expect.stringContaining('tenant') });

      const key = h.fake.defaultApiKey;
      const keyHash = hashTenantKey(key);
      const resolved = await resolvedReattempt(h, key, 60);
      // Simulate missing attempted_at in NDR cache: TTR must fall back to conversation created_at and mark fallback_count.
      await pool.query("UPDATE ndr_cache SET attempted_at = NULL WHERE key_hash = $1 AND ndr_id = (SELECT ndr_id FROM conversations WHERE id = $2)", [keyHash, resolved.conversationId]);
      const ok = await h.app.inject({ method: 'GET', url: `/api/console/metrics?tenant=${keyHash}`, headers });
      expect(ok.statusCode).toBe(200);
      const body = ok.json() as { ttr: { sample_size: number; fallback_count: number; median_seconds: number } };
      expect(body.ttr.sample_size).toBe(1);
      expect(body.ttr.fallback_count).toBe(1);
      expect(body.ttr.median_seconds).toBeGreaterThanOrEqual(0);

      const tenants = await h.app.inject({ method: 'GET', url: '/api/console/tenants', headers });
      expect(tenants.statusCode).toBe(200);
      const list = (tenants.json() as { tenants: Array<{ key_hash: string; conversations: number; ndrs: number }> }).tenants;
      expect(list).toEqual([expect.objectContaining({ key_hash: keyHash, conversations: 1, ndrs: 1 })]);
      expect(tenants.body).not.toContain(key);
    } finally {
      await h.app.close();
    }
  });

  it('lists/filters conversations with tenant isolation and serves detail, timeline, takeover/messaging and resume', async () => {
    const h = await makeConsole({ demoKey: 'fake-tms-key-0001' });
    try {
      const demoKey = h.fake.defaultApiKey;
      const demoHash = hashTenantKey(demoKey);
      const resolved = await resolvedReattempt(h, demoKey, 120);
      const addrNdr = h.fake.addNdr({
        reason_code: 'ADDRESS_ISSUE',
        preferred_language: 'hi',
        brand: 'Plum',
        customer_name: 'Ravi Kumar',
        phone: '9123456780',
        city: 'Bengaluru',
        attempted_at: new Date(T0.getTime() - 300 * 1000).toISOString(),
      }, demoKey);
      const addrStarted = await h.orchestrator.startConversationWithNdr({ rawTmsKey: demoKey, ndr: addrNdr, startedVia: 'poller', inviteChannel: 'mock' });

      const otherKey = await createTenantKey(h.fake, 'judge-list');
      const otherHash = hashTenantKey(otherKey);
      const otherResolved = await resolvedReattempt(h, otherKey, 10, { brand: 'boAt' });

      // Give the resolved conversation a clean LLM trace; ensure no raw PII is stored in timeline payloads.
      await pool.query(
        `INSERT INTO llm_calls (conversation_id, key_hash, purpose, provider, model, prompt_redacted, response_redacted,
           prompt_tokens, completion_tokens, cost_inr, latency_ms, guardrail_status, created_at)
         VALUES ($1, $2, 'intent', 'fake', 'deepseek-v4.1-flash', $3::jsonb, '{"intent":"other"}', 100, 20, 0.5, 12, 'not_checked', $4)`,
        [
          resolved.conversationId,
          demoHash,
          JSON.stringify([{ role: 'user', content: 'Call [PHONE_1] for [NAME_1]' }]),
          T0.toISOString(),
        ],
      );

      const auth = await login(h.app);
      const headers = { cookie: auth.cookie };

      // Default demo tenant list only contains demo conversations.
      const all = await h.app.inject({ method: 'GET', url: '/api/console/conversations', headers });
      expect(all.statusCode).toBe(200);
      const allBody = all.json() as { conversations: Array<{ id: string; key_hash?: string; brand: string; reason_code: string; needs_human: boolean }>; total: number };
      expect(allBody.total).toBe(2);
      expect(allBody.conversations.map((c) => c.id).sort()).toEqual([resolved.conversationId, addrStarted.conversationId].sort());
      expect(allBody.conversations.some((c) => c.brand === 'boAt')).toBe(false);
      expect(allBody.conversations.every((c) => c.key_hash === undefined)).toBe(true);

      // Filters.
      const byReason = await h.app.inject({ method: 'GET', url: '/api/console/conversations?reason=ADDRESS_ISSUE', headers });
      expect((byReason.json() as { conversations: Array<{ id: string }> }).conversations.map((c) => c.id)).toEqual([addrStarted.conversationId]);
      const byOutcome = await h.app.inject({ method: 'GET', url: '/api/console/conversations?outcome=reattempt', headers });
      expect((byOutcome.json() as { conversations: Array<{ id: string }> }).conversations.map((c) => c.id)).toEqual([resolved.conversationId]);
      const byLanguage = await h.app.inject({ method: 'GET', url: '/api/console/conversations?language=hi', headers });
      expect((byLanguage.json() as { conversations: Array<{ id: string }> }).conversations.map((c) => c.id)).toEqual([addrStarted.conversationId]);
      const byAwb = await h.app.inject({ method: 'GET', url: `/api/console/conversations?awb=${encodeURIComponent(resolved.awb)}`, headers });
      expect((byAwb.json() as { total: number }).total).toBe(1);
      const byBrand = await h.app.inject({ method: 'GET', url: '/api/console/conversations?brand=Plum', headers });
      expect((byBrand.json() as { total: number }).total).toBe(1);
      const paged = await h.app.inject({ method: 'GET', url: '/api/console/conversations?page=1&page_size=1&sort=oldest', headers });
      const pagedBody = paged.json() as { conversations: Array<{ id: string }>; total: number; page: number; page_size: number };
      expect(pagedBody).toMatchObject({ total: 2, page: 1, page_size: 1 });
      expect(pagedBody.conversations).toHaveLength(1);
      expect(pagedBody.conversations[0]?.id).toBe(resolved.conversationId);

      // Explicit tenant filter shows the other tenant only.
      const otherList = await h.app.inject({ method: 'GET', url: `/api/console/conversations?tenant=${otherHash}`, headers });
      const otherListBody = otherList.json() as { conversations: Array<{ id: string }>; total: number };
      expect(otherListBody.total).toBe(1);
      expect(otherListBody.conversations[0]?.id).toBe(otherResolved.conversationId);
      // Cross-tenant detail/timeline/takeover are 404.
      const crossDetail = await h.app.inject({ method: 'GET', url: `/api/console/conversations/${otherResolved.conversationId}`, headers });
      expect(crossDetail.statusCode).toBe(404);
      const crossTimeline = await h.app.inject({ method: 'GET', url: `/api/console/conversations/${otherResolved.conversationId}/timeline`, headers });
      expect(crossTimeline.statusCode).toBe(404);
      const crossTakeover = await h.app.inject({
        method: 'POST',
        url: `/api/console/conversations/${otherResolved.conversationId}/takeover`,
        headers: { ...headers, 'x-csrf-token': auth.csrf },
      });
      expect(crossTakeover.statusCode).toBe(404);

      // Detail includes messages, ndr, timeline, writes, llm traces; timeline payloads stay redacted.
      const detailRes = await h.app.inject({ method: 'GET', url: `/api/console/conversations/${resolved.conversationId}`, headers });
      expect(detailRes.statusCode).toBe(200);
      const detail = detailRes.json() as {
        conversation: { id: string; status: string; outcomeAction: string; publicToken: string };
        ndr: { awb: string; customer: { phone: string } } | null;
        messages: Array<{ direction: string; sender: string }>;
        timeline: Array<{ type: string; payload: unknown }>;
        tms_writes: Array<{ action: string; status: string; attempts: number; idempotency_key: string }>;
        llm_calls: Array<{ prompt_redacted: unknown; cost_inr: number }>;
      };
      expect(detail.conversation).toMatchObject({ id: resolved.conversationId, status: 'closed', outcomeAction: 'reattempt' });
      expect(detail.ndr?.awb).toBe(resolved.awb);
      expect(detail.messages.map((m) => `${m.direction}:${m.sender}`)).toEqual([
        'out:agent',
        'in:customer',
        'out:agent',
        'in:customer',
        'out:agent',
      ]);
      expect(detail.tms_writes).toHaveLength(1);
      expect(detail.tms_writes[0]).toMatchObject({ action: 'reattempt', status: 'applied', attempts: 1 });
      expect(detail.tms_writes[0]?.idempotency_key).toMatch(/^[0-9a-f]{64}$/);
      expect(detail.llm_calls).toHaveLength(1);
      expect(detail.llm_calls[0]?.cost_inr).toBe(0.5);
      expect(detail.timeline.map((event) => event.type)).toEqual(expect.arrayContaining(['conversation_started', 'customer_message', 'tms_write_applied', 'outcome_committed']));
      const timelineJson = JSON.stringify(detail.timeline);
      expect(timelineJson).not.toContain('9876543210');
      expect(timelineJson).not.toContain('Asha Verma');
      expect(JSON.stringify(detail.llm_calls)).not.toMatch(/9876543210|Asha Verma/);

      const timelineRes = await h.app.inject({ method: 'GET', url: `/api/console/conversations/${resolved.conversationId}/timeline`, headers });
      expect(timelineRes.statusCode).toBe(200);
      expect((timelineRes.json() as { events: unknown[] }).events.length).toBe(detail.timeline.length);
      const shipmentTimeline = await h.app.inject({ method: 'GET', url: `/api/console/timeline?awb=${encodeURIComponent(resolved.awb)}`, headers });
      expect(shipmentTimeline.statusCode).toBe(200);
      expect((shipmentTimeline.json() as { events: unknown[] }).events.length).toBeGreaterThanOrEqual(detail.timeline.length);

      // Takeover, operator message, chat visibility, resume (pending confirmation cleared).
      const addrDetail = await h.app.inject({ method: 'GET', url: `/api/console/conversations/${addrStarted.conversationId}`, headers });
      const addrPublicToken = (addrDetail.json() as { conversation: { publicToken: string } }).conversation.publicToken;
      const take = await h.app.inject({
        method: 'POST',
        url: `/api/console/conversations/${resolved.conversationId}/takeover`,
        headers: { ...headers, 'x-csrf-token': auth.csrf },
      });
      expect(take.statusCode).toBe(200);
      expect((take.json() as { conversation: { mode: string } }).conversation.mode).toBe('human');

      // Customer chat turn in human mode is stored for ops, agent stays silent; hook returns [].
      const hookTurn = await h.app.inject({
        method: 'POST',
        url: `/api/eval/conversations/${resolved.conversationId}/messages`,
        payload: { text: 'Please call me back' },
      });
      expect(hookTurn.statusCode).toBe(200);
      expect(hookTurn.json()).toEqual({ messages: [] });

      const opMsgNoCsrf = await h.app.inject({
        method: 'POST',
        url: `/api/console/conversations/${resolved.conversationId}/messages`,
        headers,
        payload: { text: 'Ritu here from the desk' },
      });
      expect(opMsgNoCsrf.statusCode).toBe(403);
      const opMsg = await h.app.inject({
        method: 'POST',
        url: `/api/console/conversations/${resolved.conversationId}/messages`,
        headers: { ...headers, 'x-csrf-token': auth.csrf },
        payload: { text: 'Ritu here from the desk' },
      });
      expect(opMsg.statusCode).toBe(200);
      const chat = await h.app.inject({ method: 'GET', url: `/api/chat/${detail.conversation.publicToken}` });
      const chatMessages = (chat.json() as { messages: Array<{ sender: string; text: string }> }).messages;
      expect(chatMessages.some((m) => m.sender === 'human' && m.text === 'Ritu here from the desk')).toBe(true);
      expect(chatMessages.some((m) => m.sender === 'customer' && m.text === 'Please call me back')).toBe(true);

      const resume = await h.app.inject({
        method: 'POST',
        url: `/api/console/conversations/${resolved.conversationId}/resume`,
        headers: { ...headers, 'x-csrf-token': auth.csrf },
      });
      expect(resume.statusCode).toBe(200);
      expect((resume.json() as { conversation: { mode: string } }).conversation.mode).toBe('agent');

      // needs_human filter picks up human-mode / handoff / write_failed conversations.
      await h.orchestrator.takeOver(addrStarted.conversationId, 'ops');
      const needs = await h.app.inject({ method: 'GET', url: '/api/console/conversations?needs_human=true', headers });
      const needsBody = needs.json() as { conversations: Array<{ id: string; needs_human: boolean }> };
      expect(needsBody.conversations.map((c) => c.id)).toEqual([addrStarted.conversationId]);
      expect(needsBody.conversations[0]?.needs_human).toBe(true);
      expect(addrPublicToken.length).toBeGreaterThanOrEqual(43);
    } finally {
      await h.app.close();
    }
  });

  it('edits brand configs with safety-floor enforcement, versioning and new-conversation-only effect', async () => {
    const h = await makeConsole({ demoKey: 'fake-tms-key-0001' });
    try {
      const auth = await login(h.app);
      const headers = { cookie: auth.cookie, 'x-csrf-token': auth.csrf };
      const brandsRes = await h.app.inject({ method: 'GET', url: '/api/console/brands', headers });
      expect(brandsRes.statusCode).toBe(200);
      const brandsBody = brandsRes.json() as {
        brands: Array<{ brand: string; version: number; tone: string }>;
        tones: string[];
        configurable_actions: string[];
        policy_only_actions: string[];
        languages: string[];
        safety_floor: Record<string, boolean>;
      };
      expect(brandsBody.brands).toHaveLength(10);
      expect(brandsBody.configurable_actions).toEqual(['reattempt', 'address_update', 'prepaid']);
      expect(brandsBody.policy_only_actions).toEqual(['rto', 'opt_out']);
      expect(brandsBody.languages).toEqual(['en', 'hinglish', 'hi', 'ta']);
      expect(Object.values(brandsBody.safety_floor).every((value) => value === true)).toBe(true);

      const before = await h.orchestrator.startConversationWithNdr({
        rawTmsKey: h.fake.defaultApiKey,
        ndr: h.fake.addNdr({ brand: 'Wakefit', reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en' }),
      });
      expect(before.conversation.brandConfigVersion).toBe(1);

      // Disable prepaid and Hindi; new conversations get version 2 and restricted languages.
      const update = await h.app.inject({
        method: 'PUT',
        url: `/api/console/brands/${encodeURIComponent('Wakefit')}`,
        headers,
        payload: { tone: 'formal', allowed_actions: ['reattempt', 'address_update'], languages: ['en', 'hinglish'] },
      });
      expect(update.statusCode).toBe(200);
      const updated = (update.json() as { brand: { version: number; tone: string; allowed_actions: string[]; languages: string[] } }).brand;
      expect(updated).toMatchObject({ version: 2, tone: 'formal', allowed_actions: ['reattempt', 'address_update'], languages: ['en', 'hinglish'] });

      // Attempts to weaken the safety floor or inject non-configurable fields are rejected.
      const attempts: Array<Record<string, unknown>> = [
        { allowed_actions: ['rto'] },
        { allowed_actions: ['opt_out'] },
        { languages: ['fr'] },
        { tone: 'friendly', safety_floor: { stopOptOut: false } },
        { tone: 'evil' },
        { remember_compliance: true },
        { languages: [] },
        {},
      ];
      for (const payload of attempts) {
        const res = await h.app.inject({
          method: 'PUT',
          url: `/api/console/brands/${encodeURIComponent('Wakefit')}`,
          headers,
          payload,
        });
        expect(res.statusCode).toBe(422);
      }
      const unknownBrand = await h.app.inject({
        method: 'PUT',
        url: `/api/console/brands/${encodeURIComponent('Not A Brand')}`,
        headers,
        payload: { tone: 'formal' },
      });
      expect(unknownBrand.statusCode).toBe(404);

      // Existing conversation keeps its version-1 snapshot.
      const oldAfter = await h.app.inject({ method: 'GET', url: `/api/console/conversations/${before.conversationId}`, headers });
      expect((oldAfter.json() as { conversation: { brandConfigVersion: number; brandConfig: { languages: string[] } } }).conversation).toMatchObject({
        brandConfigVersion: 1,
      });

      // New Hindi-preferred conversation is restricted to allowed languages (hinglish fallback).
      const afterNdr = h.fake.addNdr({ brand: 'Wakefit', reason_code: 'COD_NOT_READY', preferred_language: 'hi' });
      const after = await h.orchestrator.startConversationWithNdr({ rawTmsKey: h.fake.defaultApiKey, ndr: afterNdr });
      expect(after.conversation.brandConfigVersion).toBe(2);
      expect(after.conversation.language).toBe('hinglish');
      expect(after.conversation.brandConfig.languages).toEqual(['en', 'hinglish']);
      // Prepaid disabled in v2: asking for prepaid routes to handoff without a TMS write.
      const prepaidTurn = await h.orchestrator.handleCustomerMessage(after.conversationId, 'I want to pay online prepaid');
      expect(prepaidTurn.status).toBe('handoff');
      expect(prepaidTurn.messages[0]?.text).toBe(getTemplate('hinglish', 'handoff'));
      expect(h.fake.timelineEvents(afterNdr.awb, 'PAYMENT_MODE_CHANGED')).toHaveLength(0);
    } finally {
      await h.app.close();
    }
  });
});
