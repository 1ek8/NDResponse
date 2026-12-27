import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConversationOrchestrator } from '../src/agent/orchestrator.js';
import { listTimelineEvents, seedBrandConfigs } from '../src/db/repositories.js';
import { FakeTms, type FakeTmsReadBackExposure } from '../src/eval/fakeTms.js';
import {
  buildAddressPayload,
  buildPrepaidPayload,
  buildReattemptPayload,
  buildRtoPayload,
  canonicalOutcomePayload,
  executeTmsWrite,
  normalizeOutcomePayload,
  WritebackValidationError,
} from '../src/writeback/adapters.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';
import { testConfig } from './helpers/env.js';
import { TmsClient } from '../src/tms/client.js';

const CLOCK = new Date('2026-01-05T06:00:00.000Z'); // Monday 11:30 IST
const SERVED_PINCODES = ['560038', '400001'];

describe('write-back outcome adapters', () => {
  it('builds and validates reattempt payloads against the IST window and Sunday rule', () => {
    expect(buildReattemptPayload({ date: '2026-01-06', slot: 'MORNING' }, CLOCK)).toEqual({
      date: '2026-01-06',
      slot: 'morning',
    });
    expect(buildReattemptPayload({ date: '2026-01-05', slot: 'evening', note: '  call   ahead ' }, CLOCK)).toEqual({
      date: '2026-01-05',
      slot: 'evening',
      note: 'call ahead',
    });
    expect(() => buildReattemptPayload({ date: '2026-01-11', slot: 'morning' }, new Date('2026-01-08T06:00:00.000Z'))).toThrow(/sunday/);
    expect(() => buildReattemptPayload({ date: '2026-01-04', slot: 'morning' }, CLOCK)).toThrow(/past/);
    expect(() => buildReattemptPayload({ date: '2026-01-09', slot: 'morning' }, CLOCK)).toThrow(/outside_window/);
    expect(() => buildReattemptPayload({ date: '2026-01-06', slot: 'night' }, CLOCK)).toThrow(WritebackValidationError);
    expect(() => buildReattemptPayload({ date: 20260106, slot: 'morning' }, CLOCK)).toThrow(WritebackValidationError);
    // Window is evaluated at commit time, not at collection time.
    expect(() => normalizeOutcomePayload('reattempt', { date: '2026-01-05', slot: 'morning' }, new Date('2026-01-06T06:00:00.000Z'))).toThrow(/past/);
  });

  it('builds address, prepaid, rto and opt-out payloads and rejects malformed fields', () => {
    expect(
      buildAddressPayload({
        line1: ' Flat 302,  Shanti Apartments ',
        landmark: ' near SBI ATM ',
        city: ' Bengaluru ',
        pincode: '560038',
      }),
    ).toEqual({
      line1: 'Flat 302, Shanti Apartments',
      landmark: 'near SBI ATM',
      city: 'Bengaluru',
      pincode: '560038',
    });
    expect(() => buildAddressPayload({ line1: '', landmark: 'ATM', city: 'Pune', pincode: '411001' })).toThrow(/line1/);
    expect(() => buildAddressPayload({ line1: 'Plot 1', landmark: '', city: 'Pune', pincode: '411001' })).toThrow(/landmark/);
    expect(() => buildAddressPayload({ line1: 'Plot 1', landmark: 'ATM', city: '', pincode: '411001' })).toThrow(/city/);
    expect(() => buildAddressPayload({ line1: 'Plot 1', landmark: 'ATM', city: 'Pune', pincode: '41101' })).toThrow(/pincode/);
    expect(buildPrepaidPayload({ mode: 'prepaid' })).toEqual({ mode: 'prepaid' });
    expect(buildPrepaidPayload({})).toEqual({ mode: 'prepaid' });
    expect(() => buildPrepaidPayload({ mode: 'cod' })).toThrow(WritebackValidationError);
    expect(buildRtoPayload({ reason: ' Customer  refused ' })).toEqual({ reason: 'Customer refused' });
    expect(buildRtoPayload({})).toEqual({ reason: 'Customer refused delivery' });
    expect(normalizeOutcomePayload('opt_out', {}, CLOCK)).toEqual({});
  });

  it('produces stable canonical JSON independent of key order and whitespace', () => {
    const a = canonicalOutcomePayload(buildReattemptPayload({ date: '2026-01-06', slot: 'morning', note: 'call  ahead' }, CLOCK));
    const b = canonicalOutcomePayload({ slot: 'morning', note: 'call ahead', date: '2026-01-06' });
    expect(a).toBe(b);
    expect(a).toBe('{"date":"2026-01-06","note":"call ahead","slot":"morning"}');
  });

  it('routes each action to the matching typed TMS wrapper with the supplied idempotency key', async () => {
    const fake = new FakeTms({ now: () => CLOCK, servedPincodes: SERVED_PINCODES });
    const ndr = fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE' });
    const client = new TmsClient({ baseUrl: 'https://fake.test', apiKey: fake.defaultApiKey, fetchImpl: fake.fetchImpl });
    await executeTmsWrite(
      client,
      ndr.awb,
      'reattempt',
      buildReattemptPayload({ date: '2026-01-06', slot: 'morning' }, CLOCK),
      { idempotencyKey: 'idem-reattempt' },
    );
    await executeTmsWrite(
      client,
      ndr.awb,
      'address_update',
      buildAddressPayload({ line1: 'Flat 1', landmark: 'Near ATM', city: 'Bengaluru', pincode: '560038' }),
      { idempotencyKey: 'idem-address' },
    );
    await executeTmsWrite(client, ndr.awb, 'prepaid', buildPrepaidPayload({}), { idempotencyKey: 'idem-prepaid' });
    expect(fake.getShipmentState(ndr.awb)).toMatchObject({
      nextAttempt: { date: '2026-01-06', slot: 'morning' },
      paymentMode: 'PREPAID',
      address: { line1: 'Flat 1', city: 'Bengaluru', pincode: '560038' },
    });
    await executeTmsWrite(client, ndr.awb, 'rto', buildRtoPayload({ reason: 'Refused' }), { idempotencyKey: 'idem-rto' });
    expect(fake.timelineEvents(ndr.awb).map((event) => event.event)).toEqual([
      'DELIVERY_FAILED',
      'REATTEMPT_SCHEDULED',
      'ADDRESS_UPDATED',
      'PAYMENT_MODE_CHANGED',
      'RTO_REQUESTED',
    ]);
    expect(fake.requests.every((request) => request.hasAuthorization)).toBe(true);
  });
});

interface Harness {
  pool: pg.Pool;
  fake: FakeTms;
  orchestrator: ConversationOrchestrator;
}

async function makeHarness(readBackExposure: FakeTmsReadBackExposure): Promise<Harness> {
  const pool = await createMigratedTestPool();
  await truncateDomainTables(pool);
  await seedBrandConfigs(pool);
  const fake = new FakeTms({ now: () => CLOCK, servedPincodes: SERVED_PINCODES, readBackExposure });
  const orchestrator = new ConversationOrchestrator({
    pool,
    config: testConfig({ TMS_BASE_URL: 'https://fake-tms.test' }),
    tmsFetch: fake.fetchImpl,
    clock: () => CLOCK,
    retry: {
      maxAttempts: 1,
      baseDelayMs: 1,
      maxDelayMs: 1,
      maxTotalWaitMs: 10,
      jitter: () => 0,
      sleep: async () => undefined,
    },
  });
  return { pool, fake, orchestrator };
}

async function prepareReattempt(h: Harness) {
  const ndr = h.fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE', preferred_language: 'en', city: 'Bengaluru' });
  const started = await h.orchestrator.startConversationWithNdr({ rawTmsKey: h.fake.defaultApiKey, ndr, startedVia: 'eval_hook' });
  const collected = await h.orchestrator.handleCustomerMessage(started.conversationId, 'Tomorrow morning works');
  expect(collected.status).toBe('awaiting_confirm');
  return { ndr, id: started.conversationId };
}

describe('write-back commit pipeline through the orchestrator', () => {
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

  async function ledgerRows() {
    const result = await pool.query<{
      action: string;
      status: string;
      attempts: number;
      idempotency_key: string;
      payload: Record<string, unknown>;
    }>('SELECT action, status, attempts, idempotency_key, payload FROM tms_writes ORDER BY id');
    return result.rows;
  }

  it('lost response + full read-back exposure confirms the reattempt without replaying the write', async () => {
    const h = await makeHarness('full');
    try {
      const { ndr, id } = await prepareReattempt(h);
      const requestsBefore = h.fake.requests.length;
      h.fake.enqueueLostResponseFault();
      const result = await h.orchestrator.handleCustomerMessage(id, 'Yes, correct');
      expect(result.status).toBe('closed');
      expect(result.messages[0]?.text).not.toMatch(/failed|could not|desk/i);
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
      expect(h.fake.getShipmentState(ndr.awb)?.nextAttempt).toEqual({ date: '2026-01-06', slot: 'morning' });
      const writeRequests = h.fake.requests
        .slice(requestsBefore)
        .filter((request) => request.method === 'POST' && request.path.endsWith('/reattempt'));
      expect(writeRequests).toHaveLength(1);
      const readBackRequests = h.fake.requests
        .slice(requestsBefore)
        .filter((request) => request.method === 'GET' && request.path.includes('/shipments/'));
      expect(readBackRequests.length).toBeGreaterThanOrEqual(1);
      const rows = await ledgerRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe('applied');
      expect(rows[0]?.attempts).toBe(1);
      const events = await listTimelineEvents(pool, id);
      const applied = events.find((event) => event.type === 'tms_write_applied');
      expect(applied?.payloadRedacted).toMatchObject({
        action: 'reattempt',
        reconciliation_method: 'read_back',
        idempotency_key_hash_prefix: expect.any(String),
      });
      const types = events.map((event) => event.type);
      expect(types).toEqual(expect.arrayContaining(['customer_message', 'reattempt_confirmation_requested', 'tms_write_attempt', 'tms_write_applied', 'outcome_committed', 'agent_message']));
      expect(types.indexOf('customer_message')).toBeLessThan(types.indexOf('tms_write_applied'));
      expect(types.indexOf('tms_write_applied')).toBeLessThan(types.indexOf('outcome_committed'));
      // A second click / duplicate confirmation can never produce a second write.
      const again = await h.orchestrator.handleCustomerMessage(id, 'Yes, correct');
      expect(again.messages).toEqual(result.messages);
      expect(await ledgerRows()).toHaveLength(1);
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
    } finally {
      await h.pool.end();
    }
  });

  it('lost response + minimal read-back falls back to same-key replay and applies once', async () => {
    const h = await makeHarness('minimal');
    try {
      const { ndr, id } = await prepareReattempt(h);
      const requestsBefore = h.fake.requests.length;
      h.fake.enqueueLostResponseFault();
      const result = await h.orchestrator.handleCustomerMessage(id, 'Yes, correct');
      expect(result.status).toBe('closed');
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
      const postWrites = h.fake.requests
        .slice(requestsBefore)
        .filter((request) => request.method === 'POST' && request.path.endsWith('/reattempt'));
      expect(postWrites).toHaveLength(2);
      const rows = await ledgerRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: 'reattempt', status: 'applied', attempts: 2 });
      const events = await listTimelineEvents(pool, id);
      const applied = events.find((event) => event.type === 'tms_write_applied');
      expect(applied?.payloadRedacted).toMatchObject({ reconciliation_method: 'same_key_replay' });
    } finally {
      await h.pool.end();
    }
  });

  it('lost response + failed read-backs still reconciles by same-key replay', async () => {
    const h = await makeHarness('full');
    try {
      const { ndr, id } = await prepareReattempt(h);
      h.fake.enqueueLostResponseFault();
      // Two read-back attempts fail with 5xx before the same-key replay succeeds.
      h.fake.enqueueHttpFault(500, { error: { code: 'INTERNAL', message: 'timeout' } });
      h.fake.enqueueHttpFault(500, { error: { code: 'INTERNAL', message: 'timeout' } });
      const result = await h.orchestrator.handleCustomerMessage(id, 'Yes, correct');
      expect(result.status).toBe('closed');
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
      const rows = await ledgerRows();
      expect(rows[0]).toMatchObject({ status: 'applied', attempts: 2 });
      const events = await listTimelineEvents(pool, id);
      expect(events.find((event) => event.type === 'tms_write_applied')?.payloadRedacted).toMatchObject({
        reconciliation_method: 'same_key_replay',
      });
    } finally {
      await h.pool.end();
    }
  });

  it('address update lost response never trusts read-back (landmark unexposed) and replays same key once', async () => {
    const h = await makeHarness('full');
    try {
      const ndr = h.fake.addNdr({ reason_code: 'ADDRESS_ISSUE', preferred_language: 'en', city: 'Bengaluru' });
      const started = await h.orchestrator.startConversationWithNdr({ rawTmsKey: h.fake.defaultApiKey, ndr });
      const collected = await h.orchestrator.handleCustomerMessage(
        started.conversationId,
        'Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038',
      );
      expect(collected.status).toBe('awaiting_confirm');
      h.fake.enqueueLostResponseFault();
      const confirmed = await h.orchestrator.handleCustomerMessage(started.conversationId, 'Yes, correct');
      expect(confirmed.status).toBe('closed');
      expect(h.fake.timelineEvents(ndr.awb, 'ADDRESS_UPDATED')).toHaveLength(1);
      expect(h.fake.getShipmentState(ndr.awb)?.address).toEqual({
        line1: 'Flat 302, Shanti Apartments, Sector 21',
        city: 'Bengaluru',
        pincode: '560038',
      });
      const rows = await ledgerRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: 'address_update', status: 'applied', attempts: 2 });
      const events = await listTimelineEvents(pool, started.conversationId);
      expect(events.find((event) => event.type === 'tms_write_applied')?.payloadRedacted).toMatchObject({
        action: 'address_update',
        reconciliation_method: 'same_key_replay',
      });
      const outcome = events.find((event) => event.type === 'outcome_committed');
      expect(outcome?.payloadRedacted).toMatchObject({ action: 'address_update' });
      // No raw address/PII in timeline payloads.
      expect(JSON.stringify(events)).not.toContain('Shanti Apartments');
    } finally {
      await h.pool.end();
    }
  });

  it('opt-out lost response still applies opt-out once in TMS and remains fail-safe', async () => {
    const h = await makeHarness('full');
    try {
      const ndr = h.fake.addNdr({ reason_code: 'COD_NOT_READY', preferred_language: 'en', city: 'Pune' });
      const started = await h.orchestrator.startConversationWithNdr({ rawTmsKey: h.fake.defaultApiKey, ndr });
      h.fake.enqueueLostResponseFault();
      const result = await h.orchestrator.handleCustomerMessage(started.conversationId, 'STOP');
      expect(result.status).toBe('opted_out');
      expect(result.messages).toHaveLength(1);
      expect(h.fake.getShipmentState(ndr.awb)?.optedOut).toBe(true);
      expect(h.fake.timelineEvents(ndr.awb, 'OPTED_OUT')).toHaveLength(1);
      const rows = await ledgerRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: 'opt_out', status: 'applied' });
      const later = await h.orchestrator.handleCustomerMessage(started.conversationId, 'hello?');
      expect(later).toEqual({ messages: [], status: 'opted_out' });
      expect(h.fake.timelineEvents(ndr.awb, 'OPTED_OUT')).toHaveLength(1);
    } finally {
      await h.pool.end();
    }
  });

  it('concurrent confirmations produce one committed outcome and one ledger row', async () => {
    const h = await makeHarness('full');
    try {
      const { ndr, id } = await prepareReattempt(h);
      const results = await Promise.all([
        h.orchestrator.handleCustomerMessage(id, 'Yes, correct'),
        h.orchestrator.handleCustomerMessage(id, 'Yes, correct'),
        h.orchestrator.handleCustomerMessage(id, 'Yes, correct'),
      ]);
      expect(results.every((result) => result.status === 'closed')).toBe(true);
      expect(await ledgerRows()).toHaveLength(1);
      expect(h.fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
      const events = await listTimelineEvents(pool, id);
      expect(events.filter((event) => event.type === 'outcome_committed')).toHaveLength(1);
    } finally {
      await h.pool.end();
    }
  });
});
