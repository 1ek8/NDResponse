import { scrubString } from '../lib/redact.js';
import type { TmsWriteAction } from './canonical.js';
import { TmsConflictError, TmsValidationError } from './errors.js';
import { isRetryableTmsError } from './retry.js';
import type { TmsShipment, TmsShipmentMutationResponse } from './types.js';
import type { TmsWriteRecord } from './writeLedger.js';

export type { TmsWriteAction } from './canonical.js';

export type ReconciliationMethod = 'already_applied' | 'direct' | 'read_back' | 'same_key_replay';

export interface WriteLedgerPort {
  recordAttempt(id: number): Promise<TmsWriteRecord>;
  markApplied(id: number): Promise<TmsWriteRecord>;
  markFailed(id: number, errorMessage: string): Promise<TmsWriteRecord>;
}

export interface IdempotentWriteOptions {
  ledger: WriteLedgerPort;
  record: TmsWriteRecord;
  /** Must call TMS with the provided idempotency key; never generate a new key. */
  send: (idempotencyKey: string) => Promise<TmsShipmentMutationResponse>;
  /** GET /v1/shipments/{awb} used to confirm an ambiguous outcome when fields are exposed. */
  readBack?: () => Promise<TmsShipment>;
  /** Return true only when the shipment read-back definitively confirms this write. */
  canReadBackConfirm?: (shipment: TmsShipment) => boolean;
  maxReadBackAttempts?: number;
  maxReplayAttempts?: number;
}

export interface IdempotentWriteResult {
  record: TmsWriteRecord;
  method: ReconciliationMethod;
  response: TmsShipmentMutationResponse | undefined;
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubString(message).slice(0, 500);
}

function normalizeForCompare(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Decide whether shipment read-back definitively proves the write was applied.
 *
 * P0 probe findings:
 * - reattempt: next_attempt.date + slot exposed -> verifiable
 * - prepaid: payment_mode exposed -> verifiable
 * - opt_out: opted_out boolean exposed -> verifiable
 * - address_update: landmark is NOT exposed -> never treat read-back as definitive; replay same key
 * - rto: state/timeline not verified by P0 probe -> replay same key
 */
export function canReadBackConfirmWrite(
  action: TmsWriteAction,
  payload: Record<string, unknown>,
  shipment: TmsShipment,
): boolean {
  switch (action) {
    case 'reattempt': {
      if (shipment.next_attempt === null) return false;
      const expectedDate = typeof payload.date === 'string' ? payload.date.trim() : '';
      const expectedSlot = typeof payload.slot === 'string' ? payload.slot.trim().toLowerCase() : '';
      return (
        expectedDate.length > 0 &&
        expectedSlot.length > 0 &&
        shipment.next_attempt.date.trim() === expectedDate &&
        shipment.next_attempt.slot.trim().toLowerCase() === expectedSlot
      );
    }
    case 'prepaid': {
      if (payload.mode !== 'prepaid') return false;
      return normalizeForCompare(shipment.payment_mode) === 'prepaid';
    }
    case 'opt_out':
      return shipment.opted_out === true;
    case 'address_update':
      // TMS exposes line1/city/pincode but not landmark; same-key replay is the safe fallback.
      return false;
    case 'rto':
    default:
      return false;
  }
}

function positiveAttempts(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new TmsValidationError(`${name} must be an integer >= 1`);
  }
  return resolved;
}

/**
 * Execute a logical TMS write with a persisted ledger row and exactly-once reconciliation.
 * The same `record.idempotencyKey` is used for the first attempt, read-back verification,
 * and every same-key replay. A fresh key is never generated here.
 */
export async function executeIdempotentWrite(
  options: IdempotentWriteOptions,
): Promise<IdempotentWriteResult> {
  const maxReadBackAttempts = positiveAttempts(options.maxReadBackAttempts, 2, 'maxReadBackAttempts');
  const maxReplayAttempts = positiveAttempts(options.maxReplayAttempts, 1, 'maxReplayAttempts');
  let record = options.record;

  if (record.status === 'applied') {
    return { record, method: 'already_applied', response: undefined };
  }

  record = await options.ledger.recordAttempt(record.id);
  let firstError: unknown;
  try {
    const response = await options.send(record.idempotencyKey);
    const applied = await options.ledger.markApplied(record.id);
    return { record: applied, method: 'direct', response };
  } catch (error) {
    if (error instanceof TmsConflictError) {
      const applied = await options.ledger.markApplied(record.id);
      return { record: applied, method: 'same_key_replay', response: undefined };
    }
    if (!isRetryableTmsError(error)) {
      await options.ledger.markFailed(record.id, safeErrorMessage(error));
      throw error;
    }
    firstError = error;
  }

  if (options.readBack !== undefined && options.canReadBackConfirm !== undefined) {
    for (let attempt = 1; attempt <= maxReadBackAttempts; attempt += 1) {
      try {
        const shipment = await options.readBack();
        if (options.canReadBackConfirm(shipment)) {
          const applied = await options.ledger.markApplied(record.id);
          return { record: applied, method: 'read_back', response: undefined };
        }
        // Read-back succeeded but did not confirm the write: replay the same key.
        break;
      } catch {
        // Read-back failures are retried; after exhaustion fall back to same-key replay.
      }
    }
  }

  let lastError: unknown = firstError;
  for (let attempt = 1; attempt <= maxReplayAttempts; attempt += 1) {
    record = await options.ledger.recordAttempt(record.id);
    try {
      const response = await options.send(record.idempotencyKey);
      const applied = await options.ledger.markApplied(record.id);
      return { record: applied, method: 'same_key_replay', response };
    } catch (error) {
      if (error instanceof TmsConflictError) {
        const applied = await options.ledger.markApplied(record.id);
        return { record: applied, method: 'same_key_replay', response: undefined };
      }
      lastError = error;
      if (!isRetryableTmsError(error)) {
        await options.ledger.markFailed(record.id, safeErrorMessage(error));
        throw error;
      }
    }
  }

  await options.ledger.markFailed(record.id, safeErrorMessage(lastError));
  throw lastError instanceof Error ? lastError : new Error('TMS write reconciliation failed');
}
