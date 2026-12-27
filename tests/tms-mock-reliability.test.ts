import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeTms } from '../src/eval/fakeTms.js';
import {
  TmsClient,
  TmsServerError,
  TmsValidationError,
  TmsWriteLedger,
  canReadBackConfirmWrite,
  collectNdrEvents,
  executeIdempotentWrite,
  withTmsRetry,
} from '../src/tms/index.js';
import { createMigratedTestPool, truncateTmsWrites } from './helpers/db.js';

describe('TMS reliability with fault-injecting FakeTms', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Real fetch must not be called in reliability tests');
    });
  });

  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('collects all 2,000 NDRs across 40 pages using TmsClient + FakeTms', async () => {
    const fake = new FakeTms({ seedCount: 2000, now: () => new Date('2026-01-08T06:00:00.000Z') });
    const client = new TmsClient({
      baseUrl: 'https://fake-tms.test',
      apiKey: fake.defaultApiKey,
      fetchImpl: fake.fetchImpl,
    });

    const events = await collectNdrEvents(client, { status: 'open', perPage: 50 });

    expect(events).toHaveLength(2000);
    expect(new Set(events.map((event) => event.ndr_id)).size).toBe(2000);
    expect(fake.requests.filter((request) => request.path === '/v1/ndr')).toHaveLength(40);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('honours 429 Retry-After and retries 5xx errors through the retry layer', async () => {
    const fake = new FakeTms({ now: () => new Date('2026-01-08T06:00:00.000Z') });
    const ndr = fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE' });
    const client = new TmsClient({
      baseUrl: 'https://fake-tms.test',
      apiKey: fake.defaultApiKey,
      fetchImpl: fake.fetchImpl,
    });
    fake.enqueueRateLimit(2);
    fake.enqueueHttpFault(500, { error: { code: 'INTERNAL', message: 'Upstream timeout' } });

    const sleep = vi.fn(async () => undefined);
    const logs: Array<{ attempt: number; waitMs: number; errorCode: string | undefined }> = [];
    const shipment = await withTmsRetry(() => client.getShipment(ndr.awb), {
      maxAttempts: 3,
      baseDelayMs: 100,
      jitter: () => 0,
      sleep,
      onAttempt: (entry) => logs.push({ attempt: entry.attempt, waitMs: entry.waitMs, errorCode: entry.errorCode }),
    });

    expect(shipment.awb).toBe(ndr.awb);
    expect(sleep.mock.calls).toEqual([[2000], [200]]);
    expect(logs.map((entry) => entry.errorCode)).toEqual(['RATE_LIMITED', 'SERVER', undefined]);
    expect(fake.pendingFaults()).toBe(0);
  });

  it('distinguishes pincode unserved (200 serviceable:false) from transient 5xx failures', async () => {
    const fake = new FakeTms({ servedPincodes: ['560038'] });
    const client = new TmsClient({
      baseUrl: 'https://fake-tms.test',
      apiKey: fake.defaultApiKey,
      fetchImpl: fake.fetchImpl,
    });

    const served = await client.checkPincode('560038');
    expect(served.serviceable).toBe(true);

    const unserved = await client.checkPincode('999999');
    expect(unserved).toEqual({ pincode: '999999', valid: true, serviceable: false });

    fake.enqueueHttpFault(500, { error: { code: 'INTERNAL', message: 'Upstream timeout' } });
    await expect(client.checkPincode('560038')).rejects.toBeInstanceOf(TmsServerError);

    fake.enqueueHttpFault(500, { error: { code: 'INTERNAL', message: 'Upstream timeout' } });
    const recovered = await withTmsRetry(() => client.checkPincode('560038'), {
      maxAttempts: 2,
      baseDelayMs: 10,
      jitter: () => 0,
      sleep: async () => undefined,
    });
    expect(recovered.serviceable).toBe(true);
  });

  it('rejects unserviceable address writes and accepts served pincodes', async () => {
    const fake = new FakeTms({ servedPincodes: ['560038'] });
    const ndr = fake.addNdr({ reason_code: 'ADDRESS_ISSUE' });
    const client = new TmsClient({
      baseUrl: 'https://fake-tms.test',
      apiKey: fake.defaultApiKey,
      fetchImpl: fake.fetchImpl,
    });

    await expect(
      client.updateAddress(
        ndr.awb,
        { line1: '2 Test Street', landmark: 'Near Test Park', city: 'Testville', pincode: '999999' },
        { idempotencyKey: 'address-unserved-key' },
      ),
    ).rejects.toBeInstanceOf(TmsValidationError);
    expect(fake.timelineEvents(ndr.awb, 'ADDRESS_UPDATED')).toHaveLength(0);

    const response = await client.updateAddress(
      ndr.awb,
      { line1: '2 Test Street', landmark: 'Near Test Park', city: 'Bengaluru', pincode: '560038' },
      { idempotencyKey: 'address-served-key' },
    );
    expect(response.address.pincode).toBe('560038');
    expect(fake.timelineEvents(ndr.awb, 'ADDRESS_UPDATED')).toHaveLength(1);
  });

  it('enforces reattempt date window and Sunday rules in FakeTms', async () => {
    // 2026-01-08 11:30 IST (Thursday): today..+3 includes Sunday Jan 11; Jan 12 is +4 days.
    const fake = new FakeTms({ now: () => new Date('2026-01-08T06:00:00.000Z') });
    const ndr = fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE' });
    const client = new TmsClient({
      baseUrl: 'https://fake-tms.test',
      apiKey: fake.defaultApiKey,
      fetchImpl: fake.fetchImpl,
    });

    const accepted = await client.scheduleReattempt(
      ndr.awb,
      { date: '2026-01-08', slot: 'morning' },
      { idempotencyKey: 'date-ok-key' },
    );
    expect(accepted.next_attempt).toEqual({ date: '2026-01-08', slot: 'morning' });

    const tooFar = await client.scheduleReattempt(
      ndr.awb,
      { date: '2026-01-12', slot: 'morning' },
      { idempotencyKey: 'date-too-far-key' },
    ).catch((error: unknown) => error);
    expect(tooFar).toBeInstanceOf(TmsValidationError);
    expect((tooFar as TmsValidationError).status).toBe(422);

    // Raw client rejects Sunday locally before any request is made.
    const beforeRequests = fake.requests.length;
    await expect(
      client.scheduleReattempt(
        ndr.awb,
        { date: '2026-01-11', slot: 'morning' },
        { idempotencyKey: 'sunday-client-key' },
      ),
    ).rejects.toBeInstanceOf(TmsValidationError);
    expect(fake.requests.length).toBe(beforeRequests);

    // The mock itself also rejects Sunday when called directly (bypassing the raw client).
    const direct = await fake.fetchImpl('https://fake-tms.test/v1/shipments/' + ndr.awb + '/reattempt', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fake.defaultApiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'sunday-direct-key',
      },
      body: JSON.stringify({ date: '2026-01-11', slot: 'morning' }),
      signal: new AbortController().signal,
    });
    expect(direct.status).toBe(422);
    const directBody = (await direct.json()) as { error: { code: string } };
    expect(directBody.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('lost-response reconciliation with FakeTms', () => {
  let pool: pg.Pool;
  let ledger: TmsWriteLedger;

  beforeAll(async () => {
    pool = await createMigratedTestPool();
    ledger = new TmsWriteLedger(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateTmsWrites(pool);
  });

  it('confirms via read-back and never double-books when the write response is lost', async () => {
    const fake = new FakeTms({ now: () => new Date('2026-01-08T06:00:00.000Z') });
    const ndr = fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE' });
    const client = new TmsClient({
      baseUrl: 'https://fake-tms.test',
      apiKey: fake.defaultApiKey,
      fetchImpl: fake.fetchImpl,
    });
    const payload = { date: '2026-01-08', slot: 'morning' as const, note: 'Lost response test' };
    const { record } = await ledger.getOrCreatePending({
      conversationId: 'conv-lost-readback',
      keyHash: 'tenant-hash-a',
      awb: ndr.awb,
      action: 'reattempt',
      payload,
      outcomeId: 'outcome-lost-readback',
    });

    fake.enqueueLostResponseFault();
    const result = await executeIdempotentWrite({
      ledger,
      record,
      send: (key) => client.scheduleReattempt(ndr.awb, payload, { idempotencyKey: key }),
      readBack: () => client.getShipment(ndr.awb),
      canReadBackConfirm: (shipment) => canReadBackConfirmWrite('reattempt', payload, shipment),
    });

    expect(result.method).toBe('read_back');
    expect(result.record.status).toBe('applied');
    expect(fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
    expect(fake.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    const ledgerRow = await ledger.getById(record.id);
    expect(ledgerRow?.status).toBe('applied');
    expect(ledgerRow?.attempts).toBe(1);
  });

  it('falls back to same-key replay when shipment read-back is minimal and prevents duplicates', async () => {
    const fake = new FakeTms({
      now: () => new Date('2026-01-08T06:00:00.000Z'),
      readBackExposure: 'minimal',
    });
    const ndr = fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE' });
    const client = new TmsClient({
      baseUrl: 'https://fake-tms.test',
      apiKey: fake.defaultApiKey,
      fetchImpl: fake.fetchImpl,
    });
    const payload = { date: '2026-01-08', slot: 'afternoon' as const };
    const { record } = await ledger.getOrCreatePending({
      conversationId: 'conv-lost-replay',
      keyHash: 'tenant-hash-a',
      awb: ndr.awb,
      action: 'reattempt',
      payload,
      outcomeId: 'outcome-lost-replay',
    });

    fake.enqueueLostResponseFault();
    const result = await executeIdempotentWrite({
      ledger,
      record,
      send: (key) => client.scheduleReattempt(ndr.awb, payload, { idempotencyKey: key }),
      readBack: () => client.getShipment(ndr.awb),
      canReadBackConfirm: (shipment) => canReadBackConfirmWrite('reattempt', payload, shipment),
    });

    expect(result.method).toBe('same_key_replay');
    expect(result.record.status).toBe('applied');
    expect(fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
    const writeRequests = fake.requests.filter(
      (request) => request.method === 'POST' && request.path.endsWith('/reattempt'),
    );
    expect(writeRequests).toHaveLength(2);
    expect(fake.getShipmentState(ndr.awb)?.nextAttempt).toEqual({ date: '2026-01-08', slot: 'afternoon' });
  });

  it('retries failed read-back and still succeeds by replaying the same key once', async () => {
    const fake = new FakeTms({ now: () => new Date('2026-01-08T06:00:00.000Z') });
    const ndr = fake.addNdr({ reason_code: 'CUSTOMER_NOT_REACHABLE' });
    const client = new TmsClient({
      baseUrl: 'https://fake-tms.test',
      apiKey: fake.defaultApiKey,
      fetchImpl: fake.fetchImpl,
    });
    const payload = { date: '2026-01-08', slot: 'evening' as const };
    const { record } = await ledger.getOrCreatePending({
      conversationId: 'conv-lost-readback-fail',
      keyHash: 'tenant-hash-a',
      awb: ndr.awb,
      action: 'reattempt',
      payload,
      outcomeId: 'outcome-lost-readback-fail',
    });

    fake.enqueueLostResponseFault();
    // First write applied then connection failed. The next two requests are read-back GETs (fail 500).
    fake.enqueueHttpFault(500, { error: { code: 'INTERNAL', message: 'read-back failed 1' } });
    fake.enqueueHttpFault(500, { error: { code: 'INTERNAL', message: 'read-back failed 2' } });
    const result = await executeIdempotentWrite({
      ledger,
      record,
      send: (key) => client.scheduleReattempt(ndr.awb, payload, { idempotencyKey: key }),
      readBack: () => client.getShipment(ndr.awb),
      canReadBackConfirm: (shipment) => canReadBackConfirmWrite('reattempt', payload, shipment),
      maxReadBackAttempts: 2,
      maxReplayAttempts: 1,
    });

    expect(result.method).toBe('same_key_replay');
    expect(result.record.status).toBe('applied');
    expect(fake.timelineEvents(ndr.awb, 'REATTEMPT_SCHEDULED')).toHaveLength(1);
    const getRequests = fake.requests.filter(
      (request) => request.method === 'GET' && request.path === `/v1/shipments/${ndr.awb}`,
    );
    expect(getRequests).toHaveLength(2);
  });
});
