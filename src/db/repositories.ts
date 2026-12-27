import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  BRAND_SEED,
  brandConfigSchema,
  getBrandConfig,
  type BrandConfig,
} from '../config/brands.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { scrubString, scrubValue } from '../lib/redact.js';
import type { LlmCallTrace } from '../llm/types.js';
import { TmsValidationError } from '../tms/errors.js';
import type { TmsNdrEvent } from '../tms/types.js';
import type { Queryable } from './transaction.js';

// ---------------------------------------------------------------------------
// Brand configs
// ---------------------------------------------------------------------------

interface BrandConfigRow {
  brand: string;
  tone: string;
  allowed_actions: unknown;
  languages: unknown;
  greeting_style: string;
  version: number;
  updated_at: Date;
}

function mapBrandConfigRow(row: BrandConfigRow): BrandConfig {
  return brandConfigSchema.parse({
    brand: row.brand,
    tone: row.tone,
    allowed_actions: row.allowed_actions,
    languages: row.languages,
    greeting_style: row.greeting_style,
    version: row.version,
  });
}

export async function seedBrandConfigs(pool: pg.Pool): Promise<void> {
  for (const config of BRAND_SEED) {
    await pool.query(
      `INSERT INTO brand_configs (brand, tone, allowed_actions, languages, greeting_style, version)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)
       ON CONFLICT (brand) DO NOTHING`,
      [
        config.brand,
        config.tone,
        JSON.stringify(config.allowed_actions),
        JSON.stringify(config.languages),
        config.greeting_style,
        config.version,
      ],
    );
  }
}

export async function listBrandConfigs(db: Queryable): Promise<BrandConfig[]> {
  const result = await db.query<BrandConfigRow>('SELECT * FROM brand_configs ORDER BY brand');
  return result.rows.map(mapBrandConfigRow);
}

export async function getBrandConfigForConversation(
  db: Queryable,
  brand: string,
): Promise<BrandConfig> {
  const result = await db.query<BrandConfigRow>(
    'SELECT * FROM brand_configs WHERE lower(brand) = lower($1)',
    [brand],
  );
  const row = result.rows[0];
  if (row !== undefined) return mapBrandConfigRow(row);
  return getBrandConfig(brand);
}

export async function updateBrandConfig(
  db: Queryable,
  brand: string,
  input: unknown,
): Promise<BrandConfig> {
  const parsed = brandConfigSchema.parse({
    ...(typeof input === 'object' && input !== null ? input : {}),
    brand,
  });
  const result = await db.query<BrandConfigRow>(
    `INSERT INTO brand_configs (brand, tone, allowed_actions, languages, greeting_style, version, updated_at)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, now())
     ON CONFLICT (brand) DO UPDATE SET
       tone = EXCLUDED.tone,
       allowed_actions = EXCLUDED.allowed_actions,
       languages = EXCLUDED.languages,
       greeting_style = EXCLUDED.greeting_style,
       version = brand_configs.version + 1,
       updated_at = now()
     RETURNING *`,
    [
      parsed.brand,
      parsed.tone,
      JSON.stringify(parsed.allowed_actions),
      JSON.stringify(parsed.languages),
      parsed.greeting_style,
      parsed.version,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('Brand config update failed');
  return mapBrandConfigRow(row);
}

// ---------------------------------------------------------------------------
// Tenant keys (encrypted at rest)
// ---------------------------------------------------------------------------

export function hashTenantKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

export function keyHashPrefix(keyHash: string): string {
  return keyHash.slice(0, 12);
}

export function hashPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const normalized = digits.length > 10 ? digits.slice(-10) : digits;
  return createHash('sha256').update(normalized || phone.trim(), 'utf8').digest('hex');
}

export async function storeTenantKey(
  db: Queryable,
  rawKey: string,
  masterSecret: string,
  label?: string,
): Promise<string> {
  if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
    throw new TmsValidationError('TMS key must be a non-empty string');
  }
  const keyHash = hashTenantKey(rawKey);
  const envelope = encryptSecret(rawKey, masterSecret, { aad: keyHash });
  const parts = envelope.split('.');
  const iv = parts[1] ?? '';
  const ciphertext = parts[2] ?? '';
  const tag = parts[3] ?? '';
  await db.query(
    `INSERT INTO tenant_keys (key_hash, key_ciphertext, key_iv, key_tag, label, last_used_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (key_hash) DO UPDATE SET
       key_ciphertext = EXCLUDED.key_ciphertext,
       key_iv = EXCLUDED.key_iv,
       key_tag = EXCLUDED.key_tag,
       label = COALESCE(EXCLUDED.label, tenant_keys.label),
       last_used_at = now()`,
    [keyHash, ciphertext, iv, tag, label ?? null],
  );
  return keyHash;
}

export async function getTenantKey(
  db: Queryable,
  keyHash: string,
  masterSecret: string,
): Promise<string | null> {
  const result = await db.query<{ key_ciphertext: string; key_iv: string; key_tag: string }>(
    'SELECT key_ciphertext, key_iv, key_tag FROM tenant_keys WHERE key_hash = $1',
    [keyHash],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const envelope = `v1.${row.key_iv}.${row.key_ciphertext}.${row.key_tag}`;
  const rawKey = decryptSecret(envelope, masterSecret, { aad: keyHash });
  await db.query('UPDATE tenant_keys SET last_used_at = now() WHERE key_hash = $1', [keyHash]);
  return rawKey;
}

// ---------------------------------------------------------------------------
// NDR cache
// ---------------------------------------------------------------------------

export interface NdrCacheRecord {
  id: number;
  keyHash: string;
  ndrId: string;
  awb: string;
  payload: TmsNdrEvent;
  reasonCode: string;
  brand: string;
  status: string;
  attemptedAt: Date | null;
  fetchedAt: Date;
}

interface NdrCacheRow {
  id: string | number;
  key_hash: string;
  ndr_id: string;
  awb: string;
  payload: TmsNdrEvent;
  reason_code: string;
  brand: string;
  status: string;
  attempted_at: Date | null;
  fetched_at: Date;
}

function mapNdrRow(row: NdrCacheRow): NdrCacheRecord {
  return {
    id: Number(row.id),
    keyHash: row.key_hash,
    ndrId: row.ndr_id,
    awb: row.awb,
    payload: row.payload,
    reasonCode: row.reason_code,
    brand: row.brand,
    status: row.status,
    attemptedAt: row.attempted_at,
    fetchedAt: row.fetched_at,
  };
}

export async function upsertNdrCache(
  db: Queryable,
  keyHash: string,
  event: TmsNdrEvent,
  status: 'open' | 'closed' = 'open',
): Promise<NdrCacheRecord> {
  const attemptedAt = Number.isNaN(Date.parse(event.attempted_at)) ? null : new Date(event.attempted_at);
  const result = await db.query<NdrCacheRow>(
    `INSERT INTO ndr_cache (key_hash, ndr_id, awb, payload, reason_code, brand, status, attempted_at, fetched_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, now())
     ON CONFLICT (key_hash, ndr_id) DO UPDATE SET
       awb = EXCLUDED.awb,
       payload = EXCLUDED.payload,
       reason_code = EXCLUDED.reason_code,
       brand = EXCLUDED.brand,
       status = EXCLUDED.status,
       attempted_at = EXCLUDED.attempted_at,
       fetched_at = now()
     RETURNING *`,
    [
      keyHash,
      event.ndr_id,
      event.awb,
      JSON.stringify(event),
      event.reason_code,
      event.brand,
      status,
      attemptedAt,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('NDR cache upsert failed');
  return mapNdrRow(row);
}

export async function getNdrCacheByAwb(
  db: Queryable,
  keyHash: string,
  awb: string,
): Promise<NdrCacheRecord | null> {
  const result = await db.query<NdrCacheRow>(
    'SELECT * FROM ndr_cache WHERE key_hash = $1 AND awb = $2 ORDER BY fetched_at DESC LIMIT 1',
    [keyHash, awb],
  );
  const row = result.rows[0];
  return row !== undefined ? mapNdrRow(row) : null;
}

export async function getNdrCacheByNdrId(
  db: Queryable,
  keyHash: string,
  ndrId: string,
): Promise<NdrCacheRecord | null> {
  const result = await db.query<NdrCacheRow>(
    'SELECT * FROM ndr_cache WHERE key_hash = $1 AND ndr_id = $2',
    [keyHash, ndrId],
  );
  const row = result.rows[0];
  return row !== undefined ? mapNdrRow(row) : null;
}

export async function countNdrCache(db: Queryable, keyHash: string): Promise<number> {
  const result = await db.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM ndr_cache WHERE key_hash = $1',
    [keyHash],
  );
  return Number(result.rows[0]?.count ?? '0');
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export type ConversationMode = 'agent' | 'human';
export type ConversationStatus =
  | 'open'
  | 'awaiting_customer'
  | 'awaiting_confirm'
  | 'committed'
  | 'closed'
  | 'handoff'
  | 'opted_out'
  | 'rto_closed'
  | 'closed_polite'
  | 'write_failed';

export interface ConversationRecord {
  id: string;
  publicToken: string;
  keyHash: string;
  awb: string;
  ndrId: string;
  brand: string;
  reasonCode: string;
  language: 'en' | 'hinglish' | 'hi' | 'ta';
  mode: ConversationMode;
  status: ConversationStatus;
  outcomeAction: string | null;
  outcomePayload: Record<string, unknown> | null;
  startedVia: string;
  inviteChannel: string | null;
  inviteSentAt: Date | null;
  firstContactedAt: Date | null;
  reminderCount: number;
  awaitingSince: Date | null;
  committedAt: Date | null;
  closedAt: Date | null;
  costInr: number;
  brandConfig: BrandConfig;
  brandConfigVersion: number;
  stateData: Record<string, unknown>;
  openingMessages: Array<{ text: string }>;
  createdAt: Date;
  updatedAt: Date;
}

interface ConversationRow {
  id: string;
  public_token: string;
  key_hash: string;
  awb: string;
  ndr_id: string;
  brand: string;
  reason_code: string;
  language: 'en' | 'hinglish' | 'hi' | 'ta';
  mode: ConversationMode;
  status: ConversationStatus;
  outcome_action: string | null;
  outcome_payload: Record<string, unknown> | null;
  started_via: string;
  invite_channel: string | null;
  invite_sent_at: Date | null;
  first_contacted_at: Date | null;
  reminder_count: number;
  awaiting_since: Date | null;
  committed_at: Date | null;
  closed_at: Date | null;
  cost_inr: string | number;
  brand_config: BrandConfig;
  brand_config_version: number;
  state_data: Record<string, unknown>;
  opening_messages: Array<{ text: string }>;
  created_at: Date;
  updated_at: Date;
}

function mapConversationRow(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    publicToken: row.public_token,
    keyHash: row.key_hash,
    awb: row.awb,
    ndrId: row.ndr_id,
    brand: row.brand,
    reasonCode: row.reason_code,
    language: row.language,
    mode: row.mode,
    status: row.status,
    outcomeAction: row.outcome_action,
    outcomePayload: row.outcome_payload,
    startedVia: row.started_via,
    inviteChannel: row.invite_channel,
    inviteSentAt: row.invite_sent_at,
    firstContactedAt: row.first_contacted_at,
    reminderCount: row.reminder_count,
    awaitingSince: row.awaiting_since,
    committedAt: row.committed_at,
    closedAt: row.closed_at,
    costInr: Number(row.cost_inr ?? 0),
    brandConfig: brandConfigSchema.parse(row.brand_config),
    brandConfigVersion: row.brand_config_version,
    stateData: row.state_data ?? {},
    openingMessages: row.opening_messages ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateConversationInput {
  keyHash: string;
  awb: string;
  ndrId: string;
  brand: string;
  reasonCode: string;
  language: 'en' | 'hinglish' | 'hi' | 'ta';
  brandConfig: BrandConfig;
  startedVia: string;
  inviteChannel?: string | null;
  openingMessages: Array<{ text: string }>;
  firstContactedAt?: Date | null;
  inviteSentAt?: Date | null;
  awaitingSince?: Date | null;
}

export async function insertConversation(
  db: Queryable,
  input: CreateConversationInput,
): Promise<ConversationRecord> {
  const id = randomUUID();
  const publicToken = randomBytes(32).toString('base64url');
  const now = new Date();
  const result = await db.query<ConversationRow>(
    `INSERT INTO conversations (
       id, public_token, key_hash, awb, ndr_id, brand, reason_code, language, mode, status,
       started_via, invite_channel, invite_sent_at, first_contacted_at, awaiting_since,
       brand_config, brand_config_version, opening_messages, outcome_action, outcome_payload
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'agent','awaiting_customer',
       $9,$10,$11,$12,$13,$14::jsonb,$15,$16::jsonb,NULL,NULL)
     RETURNING *`,
    [
      id,
      publicToken,
      input.keyHash,
      input.awb,
      input.ndrId,
      input.brand,
      input.reasonCode,
      input.language,
      input.startedVia,
      input.inviteChannel ?? null,
      input.inviteSentAt ?? null,
      input.firstContactedAt ?? now,
      input.awaitingSince ?? now,
      JSON.stringify(input.brandConfig),
      input.brandConfig.version,
      JSON.stringify(input.openingMessages),
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('Conversation insert failed');
  return mapConversationRow(row);
}

export async function getConversationById(
  db: Queryable,
  id: string,
): Promise<ConversationRecord | null> {
  const result = await db.query<ConversationRow>('SELECT * FROM conversations WHERE id = $1', [id]);
  const row = result.rows[0];
  return row !== undefined ? mapConversationRow(row) : null;
}

export async function getConversationByIdForKeyHash(
  db: Queryable,
  id: string,
  keyHash: string,
): Promise<ConversationRecord | null> {
  const result = await db.query<ConversationRow>(
    'SELECT * FROM conversations WHERE id = $1 AND key_hash = $2',
    [id, keyHash],
  );
  const row = result.rows[0];
  return row !== undefined ? mapConversationRow(row) : null;
}

export async function getConversationByPublicToken(
  db: Queryable,
  token: string,
): Promise<ConversationRecord | null> {
  const result = await db.query<ConversationRow>(
    'SELECT * FROM conversations WHERE public_token = $1',
    [token],
  );
  const row = result.rows[0];
  return row !== undefined ? mapConversationRow(row) : null;
}

export async function lockConversationForUpdate(
  db: Queryable,
  id: string,
): Promise<ConversationRecord | null> {
  const result = await db.query<ConversationRow>(
    'SELECT * FROM conversations WHERE id = $1 FOR UPDATE',
    [id],
  );
  const row = result.rows[0];
  return row !== undefined ? mapConversationRow(row) : null;
}

export async function countActiveConversations(db: Queryable, keyHash: string): Promise<number> {
  const result = await db.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM conversations
     WHERE key_hash = $1 AND status NOT IN ('closed','handoff','opted_out','rto_closed','closed_polite','write_failed')`,
    [keyHash],
  );
  return Number(result.rows[0]?.count ?? '0');
}

export async function findConversationByKeyHashAwb(
  db: Queryable,
  keyHash: string,
  awb: string,
): Promise<ConversationRecord | null> {
  const result = await db.query<ConversationRow>(
    `SELECT * FROM conversations
     WHERE key_hash = $1 AND awb = $2
     ORDER BY (status NOT IN ('closed','handoff','opted_out','rto_closed','closed_polite','write_failed')) DESC, created_at DESC
     LIMIT 1`,
    [keyHash, awb],
  );
  const row = result.rows[0];
  return row !== undefined ? mapConversationRow(row) : null;
}

export interface ConversationPatch {
  mode?: ConversationMode;
  status?: ConversationStatus;
  language?: 'en' | 'hinglish' | 'hi' | 'ta';
  outcomeAction?: string | null;
  outcomePayload?: Record<string, unknown> | null;
  reminderCount?: number;
  awaitingSince?: Date | null;
  committedAt?: Date | null;
  closedAt?: Date | null;
  inviteSentAt?: Date | null;
  firstContactedAt?: Date | null;
  stateData?: Record<string, unknown>;
  costInr?: number;
}

const PATCH_COLUMNS: Record<keyof ConversationPatch, string> = {
  mode: 'mode',
  status: 'status',
  language: 'language',
  outcomeAction: 'outcome_action',
  outcomePayload: 'outcome_payload',
  reminderCount: 'reminder_count',
  awaitingSince: 'awaiting_since',
  committedAt: 'committed_at',
  closedAt: 'closed_at',
  inviteSentAt: 'invite_sent_at',
  firstContactedAt: 'first_contacted_at',
  stateData: 'state_data',
  costInr: 'cost_inr',
};

export async function updateConversation(
  db: Queryable,
  id: string,
  patch: ConversationPatch,
): Promise<ConversationRecord> {
  const sets: string[] = [];
  const values: unknown[] = [];
  let index = 1;
  for (const key of Object.keys(patch) as Array<keyof ConversationPatch>) {
    if (!(key in PATCH_COLUMNS)) continue;
    const value = patch[key];
    if (value === undefined) continue;
    const column = PATCH_COLUMNS[key];
    if (key === 'outcomePayload' || key === 'stateData') {
      sets.push(`${column} = $${index}::jsonb`);
      values.push(JSON.stringify(value));
    } else {
      sets.push(`${column} = $${index}`);
      values.push(value);
    }
    index += 1;
  }
  sets.push(`updated_at = now()`);
  values.push(id);
  const result = await db.query<ConversationRow>(
    `UPDATE conversations SET ${sets.join(', ')} WHERE id = $${index} RETURNING *`,
    values,
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error(`Conversation ${id} not found`);
  return mapConversationRow(row);
}

export async function addConversationCost(
  db: Queryable,
  id: string,
  costInr: number,
): Promise<void> {
  await db.query(
    'UPDATE conversations SET cost_inr = cost_inr + $2, updated_at = now() WHERE id = $1',
    [id, costInr],
  );
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface MessageRecord {
  id: number;
  conversationId: string;
  direction: 'in' | 'out';
  sender: 'customer' | 'agent' | 'human' | 'system';
  textRaw: string;
  textRedacted: string;
  idempotencyHash: string | null;
  createdAt: Date;
}

interface MessageRow {
  id: string | number;
  conversation_id: string;
  direction: 'in' | 'out';
  sender: 'customer' | 'agent' | 'human' | 'system';
  text_raw: string;
  text_redacted: string;
  idempotency_hash: string | null;
  created_at: Date;
}

function mapMessageRow(row: MessageRow): MessageRecord {
  return {
    id: Number(row.id),
    conversationId: row.conversation_id,
    direction: row.direction,
    sender: row.sender,
    textRaw: row.text_raw,
    textRedacted: row.text_redacted,
    idempotencyHash: row.idempotency_hash,
    createdAt: row.created_at,
  };
}

export async function insertMessage(
  db: Queryable,
  input: {
    conversationId: string;
    direction: 'in' | 'out';
    sender: 'customer' | 'agent' | 'human' | 'system';
    textRaw: string;
    textRedacted: string;
    idempotencyHash?: string | null;
  },
): Promise<MessageRecord> {
  const result = await db.query<MessageRow>(
    `INSERT INTO messages (conversation_id, direction, sender, text_raw, text_redacted, idempotency_hash)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      input.conversationId,
      input.direction,
      input.sender,
      input.textRaw,
      input.textRedacted,
      input.idempotencyHash ?? null,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('Message insert failed');
  return mapMessageRow(row);
}

export async function findInboundByIdempotencyHash(
  db: Queryable,
  conversationId: string,
  idempotencyHash: string,
): Promise<MessageRecord | null> {
  const result = await db.query<MessageRow>(
    `SELECT * FROM messages
     WHERE conversation_id = $1 AND idempotency_hash = $2 AND direction = 'in'
     LIMIT 1`,
    [conversationId, idempotencyHash],
  );
  const row = result.rows[0];
  return row !== undefined ? mapMessageRow(row) : null;
}

export async function getOutboundRepliesAfterMessage(
  db: Queryable,
  conversationId: string,
  inboundMessageId: number,
): Promise<MessageRecord[]> {
  const result = await db.query<MessageRow>(
    `SELECT * FROM messages
     WHERE conversation_id = $1 AND id > $2 AND direction = 'out'
       AND id < COALESCE((
         SELECT MIN(id) FROM messages WHERE conversation_id = $1 AND direction = 'in' AND id > $2
       ), 9223372036854775807)
       AND sender IN ('agent', 'system')
     ORDER BY id`,
    [conversationId, inboundMessageId],
  );
  return result.rows.map(mapMessageRow);
}

export async function listMessages(db: Queryable, conversationId: string): Promise<MessageRecord[]> {
  const result = await db.query<MessageRow>(
    'SELECT * FROM messages WHERE conversation_id = $1 ORDER BY id',
    [conversationId],
  );
  return result.rows.map(mapMessageRow);
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

export interface TimelineEventRecord {
  id: number;
  keyHash: string;
  awb: string;
  conversationId: string | null;
  type: string;
  actor: string;
  summary: string;
  payloadRedacted: Record<string, unknown> | null;
  createdAt: Date;
}

interface TimelineRow {
  id: string | number;
  key_hash: string;
  awb: string;
  conversation_id: string | null;
  type: string;
  actor: string;
  summary: string;
  payload_redacted: Record<string, unknown> | null;
  created_at: Date;
}

function mapTimelineRow(row: TimelineRow): TimelineEventRecord {
  return {
    id: Number(row.id),
    keyHash: row.key_hash,
    awb: row.awb,
    conversationId: row.conversation_id,
    type: row.type,
    actor: row.actor,
    summary: row.summary,
    payloadRedacted: row.payload_redacted,
    createdAt: row.created_at,
  };
}

export async function appendTimelineEvent(
  db: Queryable,
  input: {
    keyHash: string;
    awb: string;
    conversationId?: string | null;
    type: string;
    actor: string;
    summary: string;
    payload?: unknown;
  },
): Promise<TimelineEventRecord> {
  const safeSummary = scrubString(input.summary);
  const safePayload = input.payload === undefined ? null : scrubValue(input.payload);
  const result = await db.query<TimelineRow>(
    `INSERT INTO timeline_events (key_hash, awb, conversation_id, type, actor, summary, payload_redacted)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
     RETURNING *`,
    [
      input.keyHash,
      input.awb,
      input.conversationId ?? null,
      input.type,
      input.actor,
      safeSummary,
      safePayload === null ? null : JSON.stringify(safePayload),
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('Timeline insert failed');
  return mapTimelineRow(row);
}

export async function listTimelineEvents(
  db: Queryable,
  conversationId: string,
): Promise<TimelineEventRecord[]> {
  const result = await db.query<TimelineRow>(
    'SELECT * FROM timeline_events WHERE conversation_id = $1 ORDER BY id',
    [conversationId],
  );
  return result.rows.map(mapTimelineRow);
}

// ---------------------------------------------------------------------------
// Opt-outs
// ---------------------------------------------------------------------------

export async function recordOptOut(
  db: Queryable,
  input: { keyHash: string; phone: string; awb: string },
): Promise<void> {
  const phoneHash = hashPhone(input.phone);
  await db.query(
    `INSERT INTO opt_outs (key_hash, phone_hash, awb)
     VALUES ($1, $2, $3)
     ON CONFLICT (key_hash, phone_hash) DO UPDATE SET awb = EXCLUDED.awb`,
    [input.keyHash, phoneHash, input.awb],
  );
}

export async function isOptedOut(
  db: Queryable,
  input: { keyHash: string; awb?: string | null; phone?: string | null },
): Promise<boolean> {
  const clauses: string[] = [];
  const values: unknown[] = [input.keyHash];
  let index = 2;
  if (input.phone !== undefined && input.phone !== null && input.phone.length > 0) {
    clauses.push(`phone_hash = $${index}`);
    values.push(hashPhone(input.phone));
    index += 1;
  }
  if (input.awb !== undefined && input.awb !== null && input.awb.length > 0) {
    clauses.push(`awb = $${index}`);
    values.push(input.awb);
    index += 1;
  }
  if (clauses.length === 0) return false;
  const result = await db.query<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM opt_outs WHERE key_hash = $1 AND (${clauses.join(' OR ')})) AS exists`,
    values,
  );
  return result.rows[0]?.exists === true;
}

// ---------------------------------------------------------------------------
// LLM calls
// ---------------------------------------------------------------------------

export async function insertLlmCall(
  db: Queryable,
  keyHash: string,
  trace: LlmCallTrace,
): Promise<void> {
  await db.query(
    `INSERT INTO llm_calls (
       conversation_id, key_hash, purpose, provider, model, prompt_redacted, response_redacted,
       prompt_tokens, completion_tokens, cost_inr, latency_ms, guardrail_status, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13)`,
    [
      trace.conversationId ?? null,
      keyHash,
      trace.purpose,
      trace.provider,
      trace.model,
      JSON.stringify(trace.promptRedacted),
      scrubString(trace.responseRedacted),
      trace.promptTokens,
      trace.completionTokens,
      trace.costInr,
      trace.latencyMs,
      trace.guardrailStatus,
      trace.createdAt,
    ],
  );
}
