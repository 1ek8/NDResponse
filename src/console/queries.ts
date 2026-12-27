import type pg from 'pg';
import { getConversationByIdForKeyHash, type ConversationRecord } from '../db/repositories.js';
import { scrubString, scrubValue } from '../lib/redact.js';
import type { TmsNdrEvent } from '../tms/types.js';

export interface TenantSummary {
  key_hash: string;
  key_hash_prefix: string;
  label: string | null;
  conversations: number;
  ndrs: number;
  last_activity_at: string | null;
}

export async function listTenants(pool: pg.Pool): Promise<TenantSummary[]> {
  const result = await pool.query<{
    key_hash: string;
    label: string | null;
    conversations: number;
    ndrs: number;
    last_activity_at: Date | null;
  }>(
    `WITH keys AS (
       SELECT key_hash FROM tenant_keys
       UNION
       SELECT key_hash FROM conversations
       UNION
       SELECT key_hash FROM ndr_cache
     )
     SELECT
       k.key_hash,
       t.label,
       (SELECT count(*)::int FROM conversations c WHERE c.key_hash = k.key_hash) AS conversations,
       (SELECT count(*)::int FROM ndr_cache n WHERE n.key_hash = k.key_hash) AS ndrs,
       (SELECT max(c.updated_at) FROM conversations c WHERE c.key_hash = k.key_hash) AS last_activity_at
     FROM keys k
     LEFT JOIN tenant_keys t ON t.key_hash = k.key_hash
     ORDER BY last_activity_at DESC NULLS LAST, k.key_hash ASC`,
  );
  return result.rows.map((row) => ({
    key_hash: row.key_hash,
    key_hash_prefix: row.key_hash.slice(0, 12),
    label: row.label,
    conversations: row.conversations,
    ndrs: row.ndrs,
    last_activity_at: row.last_activity_at !== null ? row.last_activity_at.toISOString() : null,
  }));
}

export interface ConsoleConversationFilters {
  keyHash: string;
  reason?: string | undefined;
  status?: string | undefined;
  outcome?: string | undefined;
  language?: string | undefined;
  brand?: string | undefined;
  mode?: string | undefined;
  needsHuman?: boolean | undefined;
  awb?: string | undefined;
  page: number;
  pageSize: number;
  sort: 'newest' | 'oldest' | 'updated';
}

export interface ConsoleConversationListItem {
  id: string;
  awb: string;
  brand: string;
  reason_code: string;
  language: string;
  mode: string;
  status: string;
  outcome_action: string | null;
  brand_config_version: number;
  started_via: string;
  reminder_count: number;
  first_contacted_at: string | null;
  invited_at: string | null;
  committed_at: string | null;
  closed_at: string | null;
  cost_inr: number;
  created_at: string;
  updated_at: string;
  needs_human: boolean;
}

interface ListRow {
  id: string;
  awb: string;
  brand: string;
  reason_code: string;
  language: string;
  mode: string;
  status: string;
  outcome_action: string | null;
  brand_config_version: number;
  started_via: string;
  reminder_count: number;
  first_contacted_at: Date | null;
  invite_sent_at: Date | null;
  committed_at: Date | null;
  closed_at: Date | null;
  cost_inr: string | number;
  created_at: Date;
  updated_at: Date;
}

function needsHuman(mode: string, status: string): boolean {
  return mode === 'human' || status === 'handoff' || status === 'write_failed';
}

function mapListRow(row: ListRow): ConsoleConversationListItem {
  return {
    id: row.id,
    awb: row.awb,
    brand: row.brand,
    reason_code: row.reason_code,
    language: row.language,
    mode: row.mode,
    status: row.status,
    outcome_action: row.outcome_action,
    brand_config_version: row.brand_config_version,
    started_via: row.started_via,
    reminder_count: row.reminder_count,
    first_contacted_at: row.first_contacted_at?.toISOString() ?? null,
    invited_at: row.invite_sent_at?.toISOString() ?? null,
    committed_at: row.committed_at?.toISOString() ?? null,
    closed_at: row.closed_at?.toISOString() ?? null,
    cost_inr: Number(row.cost_inr ?? 0),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    needs_human: needsHuman(row.mode, row.status),
  };
}

export async function listConsoleConversations(
  pool: pg.Pool,
  filters: ConsoleConversationFilters,
): Promise<{ items: ConsoleConversationListItem[]; total: number; page: number; page_size: number }> {
  const where: string[] = ['key_hash = $1'];
  const params: unknown[] = [filters.keyHash];
  const add = (clause: (placeholder: string) => string, value: unknown): void => {
    params.push(value);
    where.push(clause(`$${params.length}`));
  };
  if (filters.reason !== undefined) add((p) => `reason_code = ${p}`, filters.reason);
  if (filters.status !== undefined) add((p) => `status = ${p}`, filters.status);
  if (filters.outcome !== undefined) add((p) => `outcome_action = ${p}`, filters.outcome);
  if (filters.language !== undefined) add((p) => `language = ${p}`, filters.language);
  if (filters.brand !== undefined) add((p) => `brand = ${p}`, filters.brand);
  if (filters.mode !== undefined) add((p) => `mode = ${p}`, filters.mode);
  if (filters.needsHuman === true) {
    where.push("(mode = 'human' OR status IN ('handoff', 'write_failed'))");
  }
  if (filters.awb !== undefined && filters.awb.length > 0) {
    const escaped = filters.awb.replace(/[\\%_]/g, (match) => `\\${match}`);
    add((p) => `awb ILIKE ${p} ESCAPE '\\'`, `%${escaped}%`);
  }
  const whereSql = where.join(' AND ');
  const countResult = await pool.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM conversations WHERE ${whereSql}`,
    params,
  );
  const orderBy =
    filters.sort === 'oldest'
      ? 'created_at ASC, id ASC'
      : filters.sort === 'updated'
        ? 'updated_at DESC, id DESC'
        : 'created_at DESC, id DESC';
  const offset = (filters.page - 1) * filters.pageSize;
  const rows = await pool.query<ListRow>(
    `SELECT id, awb, brand, reason_code, language, mode, status, outcome_action,
            brand_config_version, started_via, reminder_count, first_contacted_at,
            invite_sent_at, committed_at, closed_at, cost_inr, created_at, updated_at
     FROM conversations
     WHERE ${whereSql}
     ORDER BY ${orderBy}
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, filters.pageSize, offset],
  );
  return {
    items: rows.rows.map(mapListRow),
    total: countResult.rows[0]?.total ?? 0,
    page: filters.page,
    page_size: filters.pageSize,
  };
}

export interface ConsoleTimelineEvent {
  id: number;
  type: string;
  actor: string;
  summary: string;
  payload: unknown;
  created_at: string;
}

interface TimelineRow {
  id: string | number;
  type: string;
  actor: string;
  summary: string;
  payload_redacted: unknown;
  created_at: Date;
}

export async function listTimelineForConversation(
  pool: pg.Pool,
  keyHash: string,
  conversationId: string,
): Promise<ConsoleTimelineEvent[] | null> {
  const conv = await getConversationByIdForKeyHash(pool, conversationId, keyHash);
  if (conv === null) return null;
  const result = await pool.query<TimelineRow>(
    `SELECT id, type, actor, summary, payload_redacted, created_at
     FROM timeline_events
     WHERE key_hash = $1 AND conversation_id = $2
     ORDER BY id ASC`,
    [keyHash, conversationId],
  );
  return result.rows.map((row) => ({
    id: Number(row.id),
    type: row.type,
    actor: row.actor,
    summary: row.summary,
    payload: row.payload_redacted,
    created_at: row.created_at.toISOString(),
  }));
}

export async function listTimelineForShipment(
  pool: pg.Pool,
  keyHash: string,
  awb: string,
): Promise<ConsoleTimelineEvent[]> {
  const result = await pool.query<TimelineRow>(
    `SELECT id, type, actor, summary, payload_redacted, created_at
     FROM timeline_events
     WHERE key_hash = $1 AND awb = $2
     ORDER BY id ASC`,
    [keyHash, awb],
  );
  return result.rows.map((row) => ({
    id: Number(row.id),
    type: row.type,
    actor: row.actor,
    summary: row.summary,
    payload: row.payload_redacted,
    created_at: row.created_at.toISOString(),
  }));
}

export interface ConsoleConversationDetail {
  conversation: ConversationRecord;
  ndr: TmsNdrEvent | null;
  messages: Array<{ id: number; direction: string; sender: string; text: string; text_redacted: string; created_at: string }>;
  timeline: ConsoleTimelineEvent[];
  tms_writes: Array<{
    id: number;
    action: string;
    status: string;
    attempts: number;
    payload: unknown;
    payload_hash: string;
    idempotency_key: string;
    last_error: string | null;
    verified_at: string | null;
    created_at: string;
    updated_at: string;
  }>;
  llm_calls: Array<{
    id: number;
    purpose: string;
    provider: string;
    model: string;
    prompt_redacted: unknown;
    response_redacted: string;
    prompt_tokens: number;
    completion_tokens: number;
    cost_inr: number;
    latency_ms: number;
    guardrail_status: string;
    created_at: string;
  }>;
}

export async function getConsoleConversationDetail(
  pool: pg.Pool,
  keyHash: string,
  conversationId: string,
): Promise<ConsoleConversationDetail | null> {
  const conversation = await getConversationByIdForKeyHash(pool, conversationId, keyHash);
  if (conversation === null) return null;

  const ndrResult = await pool.query<{ payload: TmsNdrEvent }>(
    'SELECT payload FROM ndr_cache WHERE key_hash = $1 AND ndr_id = $2',
    [keyHash, conversation.ndrId],
  );
  const messageRows = await pool.query<{
    id: string | number;
    direction: string;
    sender: string;
    text_raw: string;
    text_redacted: string;
    created_at: Date;
  }>(
    `SELECT id, direction, sender, text_raw, text_redacted, created_at
     FROM messages WHERE conversation_id = $1 ORDER BY id ASC`,
    [conversationId],
  );
  const timelineRows = await listTimelineForConversation(pool, keyHash, conversationId);
  const writeRows = await pool.query<{
    id: string | number;
    action: string;
    status: string;
    attempts: number;
    payload: unknown;
    payload_hash: string;
    idempotency_key: string;
    last_error: string | null;
    verified_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, action, status, attempts, payload, payload_hash, idempotency_key,
            last_error, verified_at, created_at, updated_at
     FROM tms_writes WHERE key_hash = $1 AND conversation_id = $2 ORDER BY id ASC`,
    [keyHash, conversationId],
  );
  const llmRows = await pool.query<{
    id: string | number;
    purpose: string;
    provider: string;
    model: string;
    prompt_redacted: unknown;
    response_redacted: string;
    prompt_tokens: number;
    completion_tokens: number;
    cost_inr: string | number;
    latency_ms: number;
    guardrail_status: string;
    created_at: Date;
  }>(
    `SELECT id, purpose, provider, model, prompt_redacted, response_redacted,
            prompt_tokens, completion_tokens, cost_inr, latency_ms, guardrail_status, created_at
     FROM llm_calls WHERE key_hash = $1 AND conversation_id = $2 ORDER BY id ASC`,
    [keyHash, conversationId],
  );

  return {
    conversation,
    ndr: ndrResult.rows[0]?.payload ?? null,
    messages: messageRows.rows.map((row) => ({
      id: Number(row.id),
      direction: row.direction,
      sender: row.sender,
      text: row.text_raw,
      text_redacted: row.text_redacted,
      created_at: row.created_at.toISOString(),
    })),
    timeline: timelineRows ?? [],
    tms_writes: writeRows.rows.map((row) => ({
      id: Number(row.id),
      action: row.action,
      status: row.status,
      attempts: row.attempts,
      payload: scrubValue(row.payload),
      payload_hash: row.payload_hash,
      idempotency_key: row.idempotency_key,
      last_error: row.last_error !== null ? scrubString(row.last_error) : null,
      verified_at: row.verified_at?.toISOString() ?? null,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    })),
    llm_calls: llmRows.rows.map((row) => ({
      id: Number(row.id),
      purpose: row.purpose,
      provider: row.provider,
      model: row.model,
      prompt_redacted: row.prompt_redacted,
      response_redacted: row.response_redacted,
      prompt_tokens: row.prompt_tokens,
      completion_tokens: row.completion_tokens,
      cost_inr: Number(row.cost_inr ?? 0),
      latency_ms: row.latency_ms,
      guardrail_status: row.guardrail_status,
      created_at: row.created_at.toISOString(),
    })),
  };
}
