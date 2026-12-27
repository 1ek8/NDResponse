import { createHash } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TmsConflictError,
  TmsNetworkError,
  TmsNotFoundError,
  TmsServerError,
  TmsTimeoutError,
  TmsValidationError,
  TmsWriteLedger,
  TmsWriteLedgerError,
  canonicalJson,
  canReadBackConfirmWrite,
  computePayloadHash,
  deriveIdempotencyKey,
  executeIdempotentWrite,
  type TmsShipment,
  type TmsShipmentMutationResponse,
  type TmsWriteRecord,
  type WriteLedgerPort,
} from '../src/tms/index.js';
import { createMigratedTestPool, truncateTmsWrites } from './helpers/db.js';

const baseKeyInput = {
  keyHash: 'tenant-key-hash',
  awb: 'TESTAWB001',
  action: 'reattempt' as const,
  payload: { slot: 'morning', date: '2026-01-02', note: 'Caller note' },
  outcomeId: 'outcome-1',
};

const sampleShipment: TmsShipment = {
  awb: 'TESTAWB001',
  brand: 'TestBrand',
  status: 'NDR',
  payment_mode: 'COD',
  cod_amount: 499,
  address: { line1: '1 Test Street', city: 'Testville', pincode: '110001' },
  next_attempt: null,
  opted_out: false,
  timeline: [{ at: '2026-01-01T00:00:00.000Z', event: 'DELIVERY_FAILED', detail: 'CUSTOMER_NOT_REACHABLE' }],
};

const sampleMutation: TmsShipmentMutationResponse = {
  awb: 'TESTAWB001',
  status: 'REATTEMPT_SCHEDULED',
  next_attempt: { date: '2026-01-02', slot: 'morning' },
  address: { line1: '1 Test Street', city: 'Testville', pincode: '110001' },
  payment_mode: 'COD',
  payment_link: null,
  opted_out: false,
};

describe('canonical JSON and idempotency key derivation', () => {
  it('sorts keys, normalises strings, and omits undefined values deterministically', () => {
    const input = {
      b: 1,
      a: { d: 2, c: '  hello   world  ' },
      arr: [{ z: 1, y: 2 }],
      omitted: undefined,
    };
    const canonical = canonicalJson(input);
    expect(canonical).toBe('{"a":{"c":"hello world","d":2},"arr":[{"y":2,"z":1}],"b":1}');
    expect(canonicalJson({ arr: [{ y: 2, z: 1 }], a: { c: 'hello world', d: 2 }, b: 1 })).toBe(canonical);
    expect(computePayloadHash(input)).toBe(computePayloadHash(JSON.parse(canonical)));
  });

  it('rejects non-JSON values', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(TmsValidationError);
    expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow(TmsValidationError);
    expect(() => canonicalJson({ f: () => undefined })).toThrow(TmsValidationError);
  });

  it('derives a stable sha256 key from keyHash|awb|action|canonicalJson(payload)|outcomeId', () => {
    const key = deriveIdempotencyKey(baseKeyInput);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    const expected = createHash('sha256')
      .update(
        `${baseKeyInput.keyHash}|${baseKeyInput.awb}|${baseKeyInput.action}|${canonicalJson(baseKeyInput.payload)}|${baseKeyInput.outcomeId}`,
      )
      .digest('hex');
    expect(key).toBe(expected);

    expect(
      deriveIdempotencyKey({
        ...baseKeyInput,
        payload: { note: '  Caller   note ', date: '2026-01-02', slot: 'morning' },
      }),
    ).toBe(key);
    expect(deriveIdempotencyKey({ ...baseKeyInput, keyHash: 'other-hash' })).not.toBe(key);
    expect(deriveIdempotencyKey({ ...baseKeyInput, awb: 'TESTAWB002' })).not.toBe(key);
    expect(deriveIdempotencyKey({ ...baseKeyInput, outcomeId: 'outcome-2' })).not.toBe(key);
    expect(deriveIdempotencyKey({ ...baseKeyInput, action: 'prepaid', payload: { mode: 'prepaid' } })).not.toBe(key);
    expect(deriveIdempotencyKey({ ...baseKeyInput, payload: { ...baseKeyInput.payload, slot: 'evening' } })).not.toBe(key);
  });

  it('validates idempotency key derivation inputs', () => {
    expect(() => deriveIdempotencyKey({ ...baseKeyInput, keyHash: ' ' })).toThrow(TmsValidationError);
    expect(() => deriveIdempotencyKey({ ...baseKeyInput, awb: '' })).toThrow(TmsValidationError);
    expect(() => deriveIdempotencyKey({ ...baseKeyInput, outcomeId: ' ' })).toThrow(TmsValidationError);
    expect(() => deriveIdempotencyKey({ ...baseKeyInput, action: 'bad' as never })).toThrow(TmsValidationError);
  });
});

describe('TmsWriteLedger (Postgres)', () => {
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

  it('persists a pending write before any network call and reuses it for the same logical write', async () => {
    const first = await ledger.getOrCreatePending({
      conversationId: 'conv-1',
      keyHash: baseKeyInput.keyHash,
      awb: baseKeyInput.awb,
      action: 'reattempt',
      payload: baseKeyInput.payload,
      outcomeId: baseKeyInput.outcomeId,
    });

    expect(first.created).toBe(true);
    expect(first.record.status).toBe('pending');
    expect(first.record.attempts).toBe(0);
    expect(first.record.idempotencyKey).toBe(deriveIdempotencyKey(baseKeyInput));
    expect(first.record.payloadHash).toBe(computePayloadHash(baseKeyInput.payload));

    const second = await ledger.getOrCreatePending({
      conversationId: 'conv-1',
      keyHash: baseKeyInput.keyHash,
      awb: baseKeyInput.awb,
      action: 'reattempt',
      payload: { note: 'Caller note', date: '2026-01-02', slot: 'morning' },
      outcomeId: baseKeyInput.outcomeId,
    });
    expect(second.created).toBe(false);
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.idempotencyKey).toBe(first.record.idempotencyKey);

    const rows = await pool.query<{ count: string }>('SELECT count(*) FROM tms_writes');
    expect(rows.rows[0]?.count).toBe('1');

    const fetched = await ledger.findByConversationAction('conv-1', 'reattempt');
    expect(fetched?.id).toBe(first.record.id);
    expect(fetched?.idempotencyKey).toBe(first.record.idempotencyKey);
  });

  it('rejects a conflicting payload for the same conversation/action and separates other conversations/actions', async () => {
    const first = await ledger.getOrCreatePending({
      conversationId: 'conv-1',
      keyHash: baseKeyInput.keyHash,
      awb: baseKeyInput.awb,
      action: 'reattempt',
      payload: baseKeyInput.payload,
      outcomeId: baseKeyInput.outcomeId,
    });

    await expect(
      ledger.getOrCreatePending({
        conversationId: 'conv-1',
        keyHash: baseKeyInput.keyHash,
        awb: baseKeyInput.awb,
        action: 'reattempt',
        payload: { ...baseKeyInput.payload, slot: 'evening' },
        outcomeId: baseKeyInput.outcomeId,
      }),
    ).rejects.toBeInstanceOf(TmsConflictError);

    const otherConversation = await ledger.getOrCreatePending({
      conversationId: 'conv-2',
      keyHash: baseKeyInput.keyHash,
      awb: baseKeyInput.awb,
      action: 'reattempt',
      payload: baseKeyInput.payload,
      outcomeId: 'outcome-2',
    });
    expect(otherConversation.created).toBe(true);
    expect(otherConversation.record.id).not.toBe(first.record.id);
    expect(otherConversation.record.idempotencyKey).not.toBe(first.record.idempotencyKey);

    const otherAction = await ledger.getOrCreatePending({
      conversationId: 'conv-1',
      keyHash: baseKeyInput.keyHash,
      awb: baseKeyInput.awb,
      action: 'prepaid',
      payload: { mode: 'prepaid' },
      outcomeId: 'outcome-2',
    });
    expect(otherAction.created).toBe(true);
    expect(otherAction.record.id).not.toBe(first.record.id);
  });

  it('records attempts, applies, failures, and preserves timestamps/statuses', async () => {
    const { record } = await ledger.getOrCreatePending({
      conversationId: 'conv-1',
      keyHash: baseKeyInput.keyHash,
      awb: baseKeyInput.awb,
      action: 'reattempt',
      payload: baseKeyInput.payload,
      outcomeId: baseKeyInput.outcomeId,
    });

    const afterOne = await ledger.recordAttempt(record.id);
    const afterTwo = await ledger.recordAttempt(record.id);
    expect(afterTwo.attempts).toBe(2);
    expect(afterTwo.status).toBe('pending');
    expect(afterOne.attempts).toBe(1);

    const failed = await ledger.markFailed(record.id, 'failed for 9876543210');
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toBe('failed for 9876543210');

    const review = await ledger.markNeedsReview(record.id, 'needs a human look');
    expect(review.status).toBe('needs_review');
    expect(review.lastError).toBe('needs a human look');

    const applied = await ledger.markApplied(record.id);
    expect(applied.status).toBe('applied');
    expect(applied.verifiedAt).toBeInstanceOf(Date);
    expect(applied.lastError).toBeNull();

    const fetched = await ledger.getById(record.id);
    expect(fetched?.status).toBe('applied');
    expect(fetched?.attempts).toBe(2);

    await expect(ledger.markApplied(999_999)).rejects.toBeInstanceOf(TmsWriteLedgerError);
  });

  it('validates ledger inputs before hitting Postgres', async () => {
    const validInput = { conversationId: 'conv-valid', ...baseKeyInput };
    const badInputs: Array<Parameters<TmsWriteLedger['getOrCreatePending']>[0]> = [
      { ...validInput, conversationId: ' ' },
      { ...validInput, keyHash: '' },
      { ...validInput, awb: ' ' },
      { ...validInput, outcomeId: '' },
      { ...validInput, action: 'bad' as never },
      { ...validInput, payload: [] as unknown as Record<string, unknown> },
      { ...validInput, payload: null as unknown as Record<string, unknown> },
    ];
    for (const input of badInputs) {
      await expect(ledger.getOrCreatePending(input)).rejects.toBeInstanceOf(TmsValidationError);
    }
  });
});

interface FakeLedger extends WriteLedgerPort {
  record: TmsWriteRecord;
  recordAttemptCalls: number;
  appliedCalls: number;
  failedCalls: Array<{ id: number; message: string }>;
}

function createFakeLedger(overrides: Partial<TmsWriteRecord> = {}): FakeLedger {
  const fake: FakeLedger = {
    record: {
      id: 1,
      conversationId: 'conv-1',
      keyHash: baseKeyInput.keyHash,
      awb: baseKeyInput.awb,
      action: 'reattempt',
      payload: baseKeyInput.payload,
      payloadHash: computePayloadHash(baseKeyInput.payload),
      idempotencyKey: deriveIdempotencyKey(baseKeyInput),
      status: 'pending',
      attempts: 0,
      lastError: null,
      verifiedAt: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      ...overrides,
    },
    recordAttemptCalls: 0,
    appliedCalls: 0,
    failedCalls: [],
    async recordAttempt() {
      this.recordAttemptCalls += 1;
      this.record = { ...this.record, attempts: this.record.attempts + 1 };
      return { ...this.record };
    },
    async markApplied() {
      this.appliedCalls += 1;
      this.record = { ...this.record, status: 'applied', verifiedAt: new Date() };
      return { ...this.record };
    },
    async markFailed(_id, message) {
      this.failedCalls.push({ id: _id, message });
      this.record = { ...this.record, status: 'failed', lastError: message };
      return { ...this.record };
    },
  };
  return fake;
}

describe('write read-back confirmation rules', () => {
  it('confirms reattempt only when next_attempt date and slot match', () => {
    const payload = { date: '2026-01-02', slot: 'morning' };
    const matching = { ...sampleShipment, next_attempt: { date: '2026-01-02', slot: 'morning' as const } };
    expect(canReadBackConfirmWrite('reattempt', payload, matching)).toBe(true);
    expect(canReadBackConfirmWrite('reattempt', payload, sampleShipment)).toBe(false);
    expect(
      canReadBackConfirmWrite('reattempt', payload, {
        ...matching,
        next_attempt: { date: '2026-01-03', slot: 'morning' },
      }),
    ).toBe(false);
    expect(
      canReadBackConfirmWrite('reattempt', payload, {
        ...matching,
        next_attempt: { date: '2026-01-02', slot: 'evening' },
      }),
    ).toBe(false);
  });

  it('confirms prepaid and opt-out, but never address_update or rto from read-back', () => {
    expect(canReadBackConfirmWrite('prepaid', { mode: 'prepaid' }, { ...sampleShipment, payment_mode: 'PREPAID' })).toBe(true);
    expect(canReadBackConfirmWrite('prepaid', { mode: 'prepaid' }, sampleShipment)).toBe(false);
    expect(canReadBackConfirmWrite('opt_out', {}, { ...sampleShipment, opted_out: true })).toBe(true);
    expect(canReadBackConfirmWrite('opt_out', {}, sampleShipment)).toBe(false);
    expect(
      canReadBackConfirmWrite(
        'address_update',
        { line1: '1 Test Street', city: 'Testville', pincode: '110001', landmark: 'Near Park' },
        sampleShipment,
      ),
    ).toBe(false);
    expect(canReadBackConfirmWrite('rto', { reason: 'refused' }, sampleShipment)).toBe(false);
  });
});

describe('executeIdempotentWrite reconciliation', () => {
  it('marks applied directly on a 2xx response using the ledger key once', async () => {
    const ledger = createFakeLedger();
    const send = vi.fn(async () => sampleMutation);

    const result = await executeIdempotentWrite({ ledger, record: ledger.record, send });

    expect(result.method).toBe('direct');
    expect(result.response).toEqual(sampleMutation);
    expect(result.record.status).toBe('applied');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(ledger.record.idempotencyKey);
    expect(ledger.recordAttemptCalls).toBe(1);
    expect(ledger.appliedCalls).toBe(1);
    expect(ledger.failedCalls).toHaveLength(0);
  });

  it('returns already_applied without sending again', async () => {
    const ledger = createFakeLedger({ status: 'applied', attempts: 1 });
    const send = vi.fn(async () => sampleMutation);

    const result = await executeIdempotentWrite({ ledger, record: ledger.record, send });

    expect(result.method).toBe('already_applied');
    expect(send).not.toHaveBeenCalled();
    expect(ledger.recordAttemptCalls).toBe(0);
  });

  it('uses read-back to confirm an ambiguous timeout without replaying the write', async () => {
    const ledger = createFakeLedger();
    const send = vi.fn(async () => {
      throw new TmsTimeoutError(40);
    });
    const readBack = vi.fn(async () => ({
      ...sampleShipment,
      next_attempt: { date: '2026-01-02', slot: 'morning' as const },
    }));

    const result = await executeIdempotentWrite({
      ledger,
      record: ledger.record,
      send,
      readBack,
      canReadBackConfirm: (shipment) => canReadBackConfirmWrite('reattempt', ledger.record.payload, shipment),
    });

    expect(result.method).toBe('read_back');
    expect(send).toHaveBeenCalledTimes(1);
    expect(readBack).toHaveBeenCalledTimes(1);
    expect(ledger.record.status).toBe('applied');
    expect(ledger.recordAttemptCalls).toBe(1);
    expect(ledger.failedCalls).toHaveLength(0);
  });

  it('falls back to same-key replay when read-back does not confirm a write', async () => {
    const ledger = createFakeLedger();
    const send = vi
      .fn<(idempotencyKey: string) => Promise<TmsShipmentMutationResponse>>()
      .mockRejectedValueOnce(new TmsNetworkError())
      .mockResolvedValueOnce(sampleMutation);
    const readBack = vi.fn(async () => sampleShipment);

    const result = await executeIdempotentWrite({
      ledger,
      record: ledger.record,
      send,
      readBack,
      canReadBackConfirm: () => false,
      maxReplayAttempts: 1,
    });

    expect(result.method).toBe('same_key_replay');
    expect(result.record.status).toBe('applied');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[0]).toBe(ledger.record.idempotencyKey);
    expect(send.mock.calls[1]?.[0]).toBe(ledger.record.idempotencyKey);
    expect(readBack).toHaveBeenCalledTimes(1);
    expect(ledger.recordAttemptCalls).toBe(2);
  });

  it('retries failed read-back then replays the same key and treats 409 conflict as applied', async () => {
    const ledger = createFakeLedger();
    const send = vi
      .fn<(idempotencyKey: string) => Promise<TmsShipmentMutationResponse>>()
      .mockRejectedValueOnce(new TmsServerError(500, 'upstream timeout'))
      .mockRejectedValueOnce(new TmsConflictError('already applied'));
    const readBack = vi.fn(async () => {
      throw new TmsServerError(500, 'read-back failed');
    });

    const result = await executeIdempotentWrite({
      ledger,
      record: ledger.record,
      send,
      readBack,
      canReadBackConfirm: () => true,
      maxReadBackAttempts: 2,
      maxReplayAttempts: 1,
    });

    expect(result.method).toBe('same_key_replay');
    expect(result.record.status).toBe('applied');
    expect(readBack).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[0]).toBe(ledger.record.idempotencyKey);
    expect(send.mock.calls[1]?.[0]).toBe(ledger.record.idempotencyKey);
    expect(ledger.recordAttemptCalls).toBe(2);
  });

  it('marks failed after bounded replay attempts and never generates a different key', async () => {
    const ledger = createFakeLedger();
    const timeout = new TmsTimeoutError(40);
    const send = vi.fn(async (idempotencyKey: string) => {
      void idempotencyKey;
      throw timeout;
    });
    const readBack = vi.fn(async () => {
      throw new TmsServerError(500, 'read-back down');
    });

    await expect(
      executeIdempotentWrite({
        ledger,
        record: ledger.record,
        send,
        readBack,
        canReadBackConfirm: () => true,
        maxReadBackAttempts: 2,
        maxReplayAttempts: 2,
      }),
    ).rejects.toBe(timeout);

    expect(send).toHaveBeenCalledTimes(3);
    for (const call of send.mock.calls) {
      expect(call[0]).toBe(ledger.record.idempotencyKey);
    }
    expect(ledger.recordAttemptCalls).toBe(3);
    expect(ledger.record.status).toBe('failed');
    expect(ledger.failedCalls).toHaveLength(1);
    expect(ledger.appliedCalls).toBe(0);
  });

  it('does not read back or replay non-retryable errors and scrubs stored error text', async () => {
    const ledger = createFakeLedger();
    const validationError = new TmsValidationError('bad write payload');
    const send = vi.fn(async () => {
      throw validationError;
    });
    const readBack = vi.fn(async () => sampleShipment);

    await expect(
      executeIdempotentWrite({ ledger, record: ledger.record, send, readBack, canReadBackConfirm: () => true }),
    ).rejects.toBe(validationError);
    expect(send).toHaveBeenCalledTimes(1);
    expect(readBack).not.toHaveBeenCalled();
    expect(ledger.failedCalls).toHaveLength(1);

    const ledgerPii = createFakeLedger();
    const piiError = new TmsServerError(500, 'failed for 9876543210 at Flat 4B, Green Park, New Delhi 110016');
    const piiSend = vi.fn(async () => {
      throw piiError;
    });
    await expect(
      executeIdempotentWrite({
        ledger: ledgerPii,
        record: ledgerPii.record,
        send: piiSend,
        maxReplayAttempts: 1,
      }),
    ).rejects.toBe(piiError);
    const stored = ledgerPii.failedCalls[0]?.message ?? '';
    expect(stored).not.toContain('9876543210');
    expect(stored).not.toContain('Flat 4B');
    expect(stored).toContain('[PHONE_1]');
  });

  it('treats a 409 conflict on first response as applied and validates reconciliation options', async () => {
    const ledger = createFakeLedger();
    const send = vi.fn(async () => {
      throw new TmsConflictError('already applied');
    });
    const result = await executeIdempotentWrite({ ledger, record: ledger.record, send });
    expect(result.method).toBe('same_key_replay');
    expect(result.record.status).toBe('applied');

    const other = createFakeLedger({ status: 'pending' });
    await expect(
      executeIdempotentWrite({
        ledger: other,
        record: other.record,
        send: async () => sampleMutation,
        maxReadBackAttempts: 0,
      }),
    ).rejects.toBeInstanceOf(TmsValidationError);
    expect(other.recordAttemptCalls).toBe(0);
  });

  it('propagates non-retryable replay errors and marks the ledger failed', async () => {
    const ledger = createFakeLedger();
    const send = vi
      .fn<(idempotencyKey: string) => Promise<TmsShipmentMutationResponse>>()
      .mockRejectedValueOnce(new TmsTimeoutError(40))
      .mockRejectedValueOnce(new TmsNotFoundError('shipment vanished'));
    const notFound = new TmsNotFoundError('shipment vanished');

    await expect(
      executeIdempotentWrite({ ledger, record: ledger.record, send, maxReplayAttempts: 2 }),
    ).rejects.toBeInstanceOf(TmsNotFoundError);
    expect(send).toHaveBeenCalledTimes(2);
    expect(ledger.failedCalls).toHaveLength(1);
    expect(notFound.status).toBe(404);
  });
});
