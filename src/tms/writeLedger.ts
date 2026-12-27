import type pg from 'pg';
import {
  TMS_WRITE_ACTIONS,
  computePayloadHash,
  deriveIdempotencyKey,
  type TmsWriteAction,
} from './canonical.js';
import { TmsConflictError, TmsValidationError } from './errors.js';

export type TmsWriteStatus = 'pending' | 'applied' | 'failed' | 'needs_review';

export interface TmsWriteRecord {
  id: number;
  conversationId: string;
  keyHash: string;
  awb: string;
  action: TmsWriteAction;
  payload: Record<string, unknown>;
  payloadHash: string;
  idempotencyKey: string;
  status: TmsWriteStatus;
  attempts: number;
  lastError: string | null;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreatePendingWriteInput {
  conversationId: string;
  keyHash: string;
  awb: string;
  action: TmsWriteAction;
  payload: Record<string, unknown>;
  outcomeId: string;
}

interface TmsWriteRow {
  id: string | number;
  conversation_id: string;
  key_hash: string;
  awb: string;
  action: TmsWriteAction;
  payload: Record<string, unknown>;
  payload_hash: string;
  idempotency_key: string;
  status: TmsWriteStatus;
  attempts: number;
  last_error: string | null;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function mapRow(row: TmsWriteRow): TmsWriteRecord {
  return {
    id: Number(row.id),
    conversationId: row.conversation_id,
    keyHash: row.key_hash,
    awb: row.awb,
    action: row.action,
    payload: row.payload,
    payloadHash: row.payload_hash,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class TmsWriteLedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TmsWriteLedgerError';
  }
}

/**
 * Postgres-backed write ledger for TMS writes.
 * Rows are persisted (pending) before the first network attempt and reused for retries.
 */
export class TmsWriteLedger {
  constructor(private readonly pool: pg.Pool) {}

  async getOrCreatePending(input: CreatePendingWriteInput): Promise<{ record: TmsWriteRecord; created: boolean }> {
    if (
      typeof input.conversationId !== 'string' ||
      input.conversationId.trim().length === 0 ||
      typeof input.keyHash !== 'string' ||
      input.keyHash.trim().length === 0 ||
      typeof input.awb !== 'string' ||
      input.awb.trim().length === 0 ||
      typeof input.outcomeId !== 'string' ||
      input.outcomeId.trim().length === 0
    ) {
      throw new TmsValidationError('conversationId, keyHash, awb, and outcomeId are required');
    }
    if (!(TMS_WRITE_ACTIONS as readonly string[]).includes(input.action)) {
      throw new TmsValidationError('Unsupported TMS write action');
    }
    if (input.payload === null || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
      throw new TmsValidationError('payload must be a JSON object');
    }

    const payloadHash = computePayloadHash(input.payload);
    const idempotencyKey = deriveIdempotencyKey({
      keyHash: input.keyHash,
      awb: input.awb,
      action: input.action,
      payload: input.payload,
      outcomeId: input.outcomeId,
    });

    const inserted = await this.pool.query<TmsWriteRow>(
      `INSERT INTO tms_writes
         (conversation_id, key_hash, awb, action, payload, payload_hash, idempotency_key, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, 'pending')
       ON CONFLICT (conversation_id, action) DO NOTHING
       RETURNING *`,
      [
        input.conversationId,
        input.keyHash,
        input.awb,
        input.action,
        JSON.stringify(input.payload),
        payloadHash,
        idempotencyKey,
      ],
    );

    if (inserted.rows[0] !== undefined) {
      return { record: mapRow(inserted.rows[0]), created: true };
    }

    const existing = await this.pool.query<TmsWriteRow>(
      `SELECT * FROM tms_writes WHERE conversation_id = $1 AND action = $2`,
      [input.conversationId, input.action],
    );
    const row = existing.rows[0];
    if (row === undefined) {
      throw new TmsWriteLedgerError('Write ledger conflict could not be resolved to an existing row');
    }
    if (row.payload_hash !== payloadHash || row.idempotency_key !== idempotencyKey) {
      throw new TmsConflictError('Existing TMS write ledger row has a different payload or idempotency key');
    }
    return { record: mapRow(row), created: false };
  }

  async findByConversationAction(conversationId: string, action: TmsWriteAction): Promise<TmsWriteRecord | null> {
    const result = await this.pool.query<TmsWriteRow>(
      `SELECT * FROM tms_writes WHERE conversation_id = $1 AND action = $2`,
      [conversationId, action],
    );
    return result.rows[0] !== undefined ? mapRow(result.rows[0]) : null;
  }

  async getById(id: number): Promise<TmsWriteRecord | null> {
    const result = await this.pool.query<TmsWriteRow>(`SELECT * FROM tms_writes WHERE id = $1`, [id]);
    return result.rows[0] !== undefined ? mapRow(result.rows[0]) : null;
  }

  async recordAttempt(id: number): Promise<TmsWriteRecord> {
    const result = await this.pool.query<TmsWriteRow>(
      `UPDATE tms_writes
          SET attempts = attempts + 1, updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [id],
    );
    const row = result.rows[0];
    if (row === undefined) throw new TmsWriteLedgerError(`TMS write ledger row ${id} not found`);
    return mapRow(row);
  }

  async markApplied(id: number): Promise<TmsWriteRecord> {
    const result = await this.pool.query<TmsWriteRow>(
      `UPDATE tms_writes
          SET status = 'applied', verified_at = now(), last_error = NULL, updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [id],
    );
    const row = result.rows[0];
    if (row === undefined) throw new TmsWriteLedgerError(`TMS write ledger row ${id} not found`);
    return mapRow(row);
  }

  async markFailed(id: number, errorMessage: string): Promise<TmsWriteRecord> {
    const result = await this.pool.query<TmsWriteRow>(
      `UPDATE tms_writes
          SET status = 'failed', last_error = $2, updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [id, errorMessage.slice(0, 500)],
    );
    const row = result.rows[0];
    if (row === undefined) throw new TmsWriteLedgerError(`TMS write ledger row ${id} not found`);
    return mapRow(row);
  }

  async markNeedsReview(id: number, note: string): Promise<TmsWriteRecord> {
    const result = await this.pool.query<TmsWriteRow>(
      `UPDATE tms_writes
          SET status = 'needs_review', last_error = $2, updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [id, note.slice(0, 500)],
    );
    const row = result.rows[0];
    if (row === undefined) throw new TmsWriteLedgerError(`TMS write ledger row ${id} not found`);
    return mapRow(row);
  }
}
