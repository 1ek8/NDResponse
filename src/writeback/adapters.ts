import { validateReattemptDate } from '../agent/validators.js';
import { canonicalJson, type TmsWriteAction } from '../tms/canonical.js';
import type { TmsClient } from '../tms/client.js';
import type { TmsShipmentMutationResponse, TmsSlot } from '../tms/types.js';

/**
 * Phase 5.1 outcome -> TMS adapters.
 *
 * The orchestrator only reaches commit after explicit confirmation; these builders re-check
 * the committed outcome payload before the ledger row is created and normalize it so the
 * canonical JSON (and therefore the idempotency key) is stable across retries and restarts.
 */
export class WritebackValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WritebackValidationError';
  }
}

const SLOTS: readonly TmsSlot[] = ['morning', 'afternoon', 'evening'];
const MAX_TEXT_LENGTH = 240;

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new WritebackValidationError(`${field} must be a string`);
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (trimmed.length === 0) throw new WritebackValidationError(`${field} is required`);
  if (trimmed.length > MAX_TEXT_LENGTH) throw new WritebackValidationError(`${field} is too long`);
  return trimmed;
}

export interface ReattemptOutcomePayload extends Record<string, unknown> {
  date: string;
  slot: TmsSlot;
  note?: string;
}

export interface AddressOutcomePayload extends Record<string, unknown> {
  line1: string;
  landmark: string;
  city: string;
  pincode: string;
}

export interface PrepaidOutcomePayload extends Record<string, unknown> {
  mode: 'prepaid';
}

export interface RtoOutcomePayload extends Record<string, unknown> {
  reason: string;
}

export type OutcomePayload =
  | ReattemptOutcomePayload
  | AddressOutcomePayload
  | PrepaidOutcomePayload
  | RtoOutcomePayload
  | Record<string, never>;

export function buildReattemptPayload(
  input: { date: unknown; slot: unknown; note?: unknown },
  now: Date,
): ReattemptOutcomePayload {
  const date = requireString(input.date, 'date');
  const dateCheck = validateReattemptDate(date, now);
  if (!dateCheck.valid) {
    throw new WritebackValidationError(`reattempt date is not valid at commit time: ${dateCheck.reason}`);
  }
  if (typeof input.slot !== 'string' || !SLOTS.includes(input.slot.trim().toLowerCase() as TmsSlot)) {
    throw new WritebackValidationError('slot must be morning, afternoon or evening');
  }
  const payload: ReattemptOutcomePayload = {
    date,
    slot: input.slot.trim().toLowerCase() as TmsSlot,
  };
  if (input.note !== undefined && input.note !== null) {
    payload.note = requireString(input.note, 'note');
  }
  return payload;
}

export function buildAddressPayload(input: {
  line1: unknown;
  landmark: unknown;
  city: unknown;
  pincode: unknown;
}): AddressOutcomePayload {
  const line1 = requireString(input.line1, 'line1');
  const landmark = requireString(input.landmark, 'landmark');
  const city = requireString(input.city, 'city');
  const pincode = requireString(input.pincode, 'pincode');
  if (!/^\d{6}$/.test(pincode)) throw new WritebackValidationError('pincode must be 6 digits');
  return { line1, landmark, city, pincode };
}

export function buildPrepaidPayload(input: { mode?: unknown }): PrepaidOutcomePayload {
  if (input.mode !== undefined && input.mode !== 'prepaid') {
    throw new WritebackValidationError('prepaid payload mode must be "prepaid"');
  }
  return { mode: 'prepaid' };
}

export function buildRtoPayload(input: { reason?: unknown }): RtoOutcomePayload {
  return {
    reason:
      input.reason === undefined || input.reason === null
        ? 'Customer refused delivery'
        : requireString(input.reason, 'reason'),
  };
}

export function normalizeOutcomePayload(
  action: TmsWriteAction,
  payload: Record<string, unknown>,
  now: Date,
): OutcomePayload {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new WritebackValidationError('outcome payload must be an object');
  }
  switch (action) {
    case 'reattempt':
      return buildReattemptPayload(
        {
          date: payload.date,
          slot: payload.slot,
          ...(payload.note !== undefined ? { note: payload.note } : {}),
        },
        now,
      );
    case 'address_update':
      return buildAddressPayload({
        line1: payload.line1,
        landmark: payload.landmark,
        city: payload.city,
        pincode: payload.pincode,
      });
    case 'prepaid':
      return buildPrepaidPayload({ mode: payload.mode });
    case 'rto':
      return buildRtoPayload({ reason: payload.reason });
    case 'opt_out':
      return {};
  }
}

/** Canonical JSON string used for hashing/idempotency (keys sorted, strings normalized). */
export function canonicalOutcomePayload(payload: OutcomePayload): string {
  return canonicalJson(payload);
}

export interface TmsWriteCallOptions {
  idempotencyKey: string;
}

/** Single switch point from a validated outcome to the typed raw TMS client write wrapper. */
export function executeTmsWrite(
  client: TmsClient,
  awb: string,
  action: TmsWriteAction,
  payload: OutcomePayload,
  options: TmsWriteCallOptions,
): Promise<TmsShipmentMutationResponse> {
  switch (action) {
    case 'reattempt': {
      const reattempt = payload as ReattemptOutcomePayload;
      return client.scheduleReattempt(
        awb,
        {
          date: reattempt.date,
          slot: reattempt.slot,
          ...(reattempt.note !== undefined ? { note: reattempt.note } : {}),
        },
        options,
      );
    }
    case 'address_update': {
      const address = payload as AddressOutcomePayload;
      return client.updateAddress(
        awb,
        {
          line1: address.line1,
          landmark: address.landmark,
          city: address.city,
          pincode: address.pincode,
        },
        options,
      );
    }
    case 'prepaid':
      return client.updatePaymentMode(awb, { mode: 'prepaid' }, options);
    case 'rto':
      return client.markRto(awb, { reason: (payload as RtoOutcomePayload).reason }, options);
    case 'opt_out':
      return client.optOut(awb, options);
  }
}
