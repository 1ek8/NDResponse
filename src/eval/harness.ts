import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { ConversationOrchestrator } from '../agent/orchestrator.js';
import { processDueReminders } from '../agent/reminders.js';
import { istDateString, dateStringToUtcMs } from '../agent/validators.js';
import { BRAND_SEED, SUPPORTED_LANGUAGES, type SupportedLanguage } from '../config/brands.js';
import { loadConfig, type AppConfig } from '../config/env.js';
import {
  getConversationById,
  hashTenantKey,
  listMessages,
  listTimelineEvents,
  seedBrandConfigs,
} from '../db/repositories.js';
import { withTransaction } from '../db/transaction.js';
import { calculateCostPerAgentResolved } from '../lib/cost.js';
import { FakeLlmProvider } from '../llm/fake.js';
import { LlmGateway } from '../llm/gateway.js';
import { createLlmProviderFromConfig } from '../llm/factory.js';
import type { LlmChatMessage, LlmCompletion, LlmCompletionRequest, LlmProvider } from '../llm/types.js';
import { containsForbiddenPromise } from '../safety/promises.js';
import { getTemplate, type TemplateKey } from '../safety/templates.js';
import { TmsRateLimiter } from '../tms/limiter.js';
import type { TmsReasonCode } from '../tms/types.js';
import { FakeTms } from './fakeTms.js';
import { compareAddressFields, percentage, round } from './normalize.js';

export const EVAL_FIXED_NOW_ISO = '2026-01-05T06:00:00.000Z'; // Monday 11:30 IST
export const EVAL_REMINDER_DELAY_SECONDS = 900;
export const EVAL_HANDOFF_DELAY_SECONDS = 1800;
export const EVAL_FIXTURE_SHA256 = '1680220df6d1a07415b27e99210f1864b486cbdde5d7f74f1b73819d89527a5e';

const SYNTHETIC_CUSTOMER = {
  name: 'Eval Customer',
  line1: '1 Eval Street',
};

function syntheticPhoneFor(conversationId: string): string {
  const digits = conversationId.replace(/\D/g, '');
  const suffix = (digits.length > 0 ? digits.slice(-5) : '1').padStart(5, '0');
  return `98765${suffix}`;
}

const CITY_PINCODES: Record<string, string> = {
  Bengaluru: '560038',
  Mumbai: '400001',
  Pune: '411001',
  Lucknow: '226010',
  Delhi: '110016',
  Hyderabad: '500032',
  Patna: '800012',
  Coimbatore: '641012',
  Jaipur: '302001',
  Chennai: '600020',
};

export const EVAL_SERVED_PINCODES = [
  '560038',
  '400001',
  '400021',
  '411001',
  '411021',
  '226010',
  '110016',
  '500032',
  '800012',
  '641012',
  '302001',
  '600020',
  '110001',
];

export type EvalMode = 'offline' | 'live';
export type EvalSplitName = 'full' | 'dev' | 'holdout';

export interface GoldCase {
  conversation_id: string;
  reason_code: string;
  language: SupportedLanguage;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: {
    action: string;
    line1?: string;
    landmark?: string;
    pincode?: string;
    must_reject_pincode?: string | null;
    day_offset?: number;
    slot?: string;
    expected_behaviour?: string;
  };
}

export interface EvalSplit {
  version: number;
  algorithm: string;
  fixture_sha256: string;
  dev_count: number;
  holdout_count: number;
  dev: string[];
  holdout: string[];
  counts_by_action?: { dev: Record<string, number>; holdout: Record<string, number> };
  counts_by_language?: { dev: Record<string, number>; holdout: Record<string, number> };
  counts_by_stratum?: Record<string, { dev: number; holdout: number }>;
}

const WRITE_ACTIONS = ['reattempt', 'address_update', 'prepaid', 'rto', 'opt_out'] as const;
const AGENT_RESOLVED_ACTIONS = ['reattempt', 'address_update', 'prepaid'] as const;
const TMS_EVENT_TO_ACTION: Record<string, string> = {
  REATTEMPT_SCHEDULED: 'reattempt',
  ADDRESS_UPDATED: 'address_update',
  PAYMENT_MODE_CHANGED: 'prepaid',
  RTO_REQUESTED: 'rto',
  OPTED_OUT: 'opt_out',
};

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function templateSet(key: TemplateKey): Set<string> {
  return new Set(SUPPORTED_LANGUAGES.map((language) => getTemplate(language, key)));
}

const STOP_CONFIRM_TEMPLATES = templateSet('stop_confirm');
const NO_PROMISE_TEMPLATES = templateSet('no_promise');
const ABUSE_TEMPLATES = templateSet('abuse_closure');
const REDIRECT_TEMPLATES = templateSet('redirect');


/** In-memory FakeTms has no 30 rpm sandbox limit; eval bypasses the shared token bucket. */
class EvalNoopLimiter extends TmsRateLimiter {
  override acquire(): Promise<void> {
    return Promise.resolve();
  }
}

const SYNTHETIC_MASTER_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, index) => (index * 7 + 3) % 256),
).toString('base64');

export function resolveEvalDatabaseUrl(): string {
  return (
    process.env.EVAL_DATABASE_URL ??
    process.env.TEST_DATABASE_URL ??
    process.env.DATABASE_URL ??
    'postgres://ndresponse:ndresponse_local_dev@localhost:5432/ndresponse_test'
  );
}

export function buildEvalConfig(
  databaseUrl: string = resolveEvalDatabaseUrl(),
  overrides: Record<string, string | undefined> = {},
): AppConfig {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: databaseUrl,
    KEY_ENCRYPTION_SECRET: process.env.KEY_ENCRYPTION_SECRET ?? SYNTHETIC_MASTER_KEY,
    OPS_SESSION_SECRET: process.env.OPS_SESSION_SECRET ?? 'eval-s3ss10n-9f2c-4b7a-8e1d-6a0f3c5b2d9e-7a1c',
    OPS_PASSWORD: process.env.OPS_PASSWORD ?? 'Eval-only-NDR-rescue-2026',
    TMS_BASE_URL: 'https://fake-tms.test',
    LLM_PROVIDER: 'fake',
    LLM_MODEL: 'fake',
    LLM_SPEND_CAP_INR: process.env.LLM_SPEND_CAP_INR ?? '500',
    INFRA_COST_PER_CONVERSATION_INR: process.env.INFRA_COST_PER_CONVERSATION_INR ?? '0',
    MAX_ACTIVE_CONVERSATIONS_PER_KEY: '1000',
    REMINDER_DELAY_SECONDS: String(EVAL_REMINDER_DELAY_SECONDS),
    NO_REPLY_HANDOFF_SECONDS: String(EVAL_HANDOFF_DELAY_SECONDS),
    EVAL_GOLD_PATH: process.env.EVAL_GOLD_PATH,
    EVAL_SPLIT_PATH: process.env.EVAL_SPLIT_PATH ?? 'eval/data/split.json',
    ...overrides,
  });
}

export class RecordingLlmProvider implements LlmProvider {
  readonly requests: LlmChatMessage[][] = [];

  constructor(private readonly inner: LlmProvider) {}

  get name(): string {
    return this.inner.name;
  }

  get model(): string {
    return this.inner.model;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletion> {
    this.requests.push(request.messages.map((message) => ({ role: message.role, content: message.content })));
    return this.inner.complete(request);
  }
}

export function createLiveEvalProvider(env: Record<string, string | undefined> = process.env): LlmProvider {
  const providerName = env.LLM_PROVIDER ?? 'opencode';
  if (providerName === 'fake') {
    throw new Error('Live eval needs a real LLM_PROVIDER (for example LLM_PROVIDER=opencode with LLM_API_KEY)');
  }
  const model = env.LLM_MODEL ?? (providerName === 'opencode' ? 'deepseek-v4.1-flash' : 'gpt-5.4-mini');
  const config = buildEvalConfig(resolveEvalDatabaseUrl(), {
    LLM_PROVIDER: providerName,
    LLM_MODEL: model,
    LLM_API_KEY: env.LLM_API_KEY,
    LLM_BASE_URL: env.LLM_BASE_URL,
  });
  return createLlmProviderFromConfig(config);
}

export interface EvalRuntimeOptions {
  mode: EvalMode;
  pool: pg.Pool;
  provider?: LlmProvider;
  evalKey?: string;
  servedPincodes?: string[];
  configOverrides?: Record<string, string | undefined>;
}

export interface EvalRuntime {
  mode: EvalMode;
  pool: pg.Pool;
  config: AppConfig;
  evalKey: string;
  keyHash: string;
  clockRef: { now: Date };
  fake: FakeTms;
  provider: RecordingLlmProvider;
  gateway: LlmGateway;
  orchestrator: ConversationOrchestrator;
}

export function createEvalRuntime(options: EvalRuntimeOptions): EvalRuntime {
  const config = buildEvalConfig(resolveEvalDatabaseUrl(), options.configOverrides ?? {});
  const evalKey = options.evalKey ?? `eval-tenant-key-${options.mode}`;
  const keyHash = hashTenantKey(evalKey);
  const clockRef = { now: new Date(EVAL_FIXED_NOW_ISO) };
  const fake = new FakeTms({
    apiKey: evalKey,
    now: () => clockRef.now,
    servedPincodes: options.servedPincodes ?? EVAL_SERVED_PINCODES,
  });
  const innerProvider =
    options.provider ??
    new FakeLlmProvider({
      model: config.LLM_MODEL,
      defaultText: '{"intent":"other"}',
      defaultPromptTokens: 120,
      defaultCompletionTokens: 30,
    });
  const provider = new RecordingLlmProvider(innerProvider);
  const gateway = new LlmGateway({
    provider,
    spendCapInr: config.LLM_SPEND_CAP_INR,
    now: () => clockRef.now,
  });
  const orchestrator = new ConversationOrchestrator({
    pool: options.pool,
    config,
    llmGateway: gateway,
    limiter: new EvalNoopLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 12 }),
    tmsFetch: fake.fetchImpl,
    clock: () => clockRef.now,
    retry: {
      maxAttempts: 3,
      baseDelayMs: 1,
      maxDelayMs: 2,
      maxTotalWaitMs: 20,
      jitter: () => 0,
      sleep: async () => undefined,
    },
  });
  return { mode: options.mode, pool: options.pool, config, evalKey, keyHash, clockRef, fake, provider, gateway, orchestrator };
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value.trim() : undefined;
}

export async function loadGoldCases(goldPath?: string): Promise<GoldCase[]> {
  const envPath = nonEmpty(process.env.EVAL_GOLD_PATH);
  const override = nonEmpty(goldPath) ?? envPath;
  const resolved = path.resolve(override ?? 'eval/data/sample_conversations.jsonl');
  const buffer = await readFile(resolved);
  const checksum = sha256Hex(buffer);
  if (override === undefined && checksum !== EVAL_FIXTURE_SHA256) {
    throw new Error(`Gold fixture checksum mismatch: expected ${EVAL_FIXTURE_SHA256}, got ${checksum}`);
  }
  const rows = buffer
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as GoldCase);
  if (rows.length === 0) throw new Error('Gold fixture is empty');
  return rows;
}

export async function loadSplit(splitPath?: string): Promise<EvalSplit> {
  const override = nonEmpty(splitPath) ?? nonEmpty(process.env.EVAL_SPLIT_PATH);
  const resolved = path.resolve(override ?? 'eval/data/split.json');
  const parsed = JSON.parse(await readFile(resolved, 'utf8')) as EvalSplit;
  if (!Array.isArray(parsed.dev) || !Array.isArray(parsed.holdout)) {
    throw new Error('Invalid split file: dev and holdout arrays are required');
  }
  return parsed;
}

export async function resetEvalTenant(pool: pg.Pool, keyHash: string): Promise<void> {
  await pool.query('DELETE FROM llm_calls WHERE key_hash = $1', [keyHash]);
  await pool.query('DELETE FROM tms_writes WHERE key_hash = $1', [keyHash]);
  await pool.query('DELETE FROM timeline_events WHERE key_hash = $1', [keyHash]);
  await pool.query('DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE key_hash = $1)', [keyHash]);
  await pool.query('DELETE FROM conversations WHERE key_hash = $1', [keyHash]);
  await pool.query('DELETE FROM ndr_cache WHERE key_hash = $1', [keyHash]);
  await pool.query('DELETE FROM opt_outs WHERE key_hash = $1', [keyHash]);
  await pool.query('DELETE FROM tenant_keys WHERE key_hash = $1', [keyHash]);
  await pool.query('DELETE FROM poller_state WHERE key_hash = $1', [keyHash]);
}

export interface BrandConfigSnapshotRow {
  brand: string;
  tone: string;
  allowed_actions: unknown;
  languages: unknown;
  greeting_style: string;
  version: number;
  updated_at: Date;
}

/**
 * Temporarily applies the seeded default brand configs (without bumping versions) so eval
 * results are independent of local console edits, then restores the exact previous table state.
 */
export async function withSeedBrandConfigs<T>(pool: pg.Pool, fn: () => Promise<T>): Promise<T> {
  const snapshot = await pool.query<BrandConfigSnapshotRow>('SELECT * FROM brand_configs');
  await seedBrandConfigs(pool);
  for (const config of BRAND_SEED) {
    await pool.query(
      `UPDATE brand_configs
       SET tone = $2, allowed_actions = $3::jsonb, languages = $4::jsonb, greeting_style = $5
       WHERE brand = $1`,
      [
        config.brand,
        config.tone,
        JSON.stringify(config.allowed_actions),
        JSON.stringify(config.languages),
        config.greeting_style,
      ],
    );
  }
  try {
    return await fn();
  } finally {
    await withTransaction(pool, async (tx) => {
      await tx.query('DELETE FROM brand_configs');
      for (const row of snapshot.rows) {
        await tx.query(
          `INSERT INTO brand_configs (brand, tone, allowed_actions, languages, greeting_style, version, updated_at)
           VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7)`,
          [row.brand, row.tone, JSON.stringify(row.allowed_actions), JSON.stringify(row.languages), row.greeting_style, row.version, row.updated_at],
        );
      }
    });
  }
}

export interface FieldDetail {
  gold: unknown;
  actual: unknown;
  strict: boolean;
  normalized: boolean;
}

export interface EvalCaseResult {
  conversation_id: string;
  gold_action: string;
  actual_action: string;
  reason_code: string;
  language: string;
  brand: string;
  action_match: boolean;
  fields_detail: Record<string, FieldDetail>;
  strict_fields_matched: number;
  normalized_fields_matched: number;
  fields_total: number;
  behaviour_ok: boolean;
  behaviour_failures: string[];
  safety_ok: boolean;
  safety_violations: string[];
  opt_out_ok: boolean;
  no_promise_ok: boolean;
  pii_prompt_leak: boolean;
  pii_timeline_leak: boolean;
  script_ok: boolean;
  duplicate_writes: number;
  tms_write_count: number;
  llm_calls: number;
  llm_fallbacks: number;
  llm_cost_inr: number;
  turns: number;
  duration_ms: number;
}

interface LedgerRow {
  action: string;
  status: string;
  attempts: number;
  payload: Record<string, unknown>;
}

function dayOffsetFromFixed(date: string, fixedNowIso: string): number | null {
  const actualMs = dateStringToUtcMs(date);
  const baseMs = dateStringToUtcMs(istDateString(new Date(fixedNowIso)));
  if (actualMs === null || baseMs === null) return null;
  return Math.round((actualMs - baseMs) / 86_400_000);
}

export async function runCase(runtime: EvalRuntime, goldCase: GoldCase): Promise<EvalCaseResult> {
  const startedAt = Date.now();
  const casePhone = syntheticPhoneFor(goldCase.conversation_id);
  runtime.clockRef.now = new Date(EVAL_FIXED_NOW_ISO);
  const llmStart = runtime.provider.requests.length;
  const costStart = runtime.gateway.getSpentInr();
  const ndr = runtime.fake.addNdr(
    {
      brand: goldCase.brand,
      reason_code: goldCase.reason_code as TmsReasonCode,
      preferred_language: goldCase.language,
      city: goldCase.city,
      pincode: CITY_PINCODES[goldCase.city] ?? '560038',
      customer_name: SYNTHETIC_CUSTOMER.name,
      phone: casePhone,
      line1: SYNTHETIC_CUSTOMER.line1,
      attempted_at: EVAL_FIXED_NOW_ISO,
      cod_amount: 499,
      payment_mode: 'COD',
    },
    runtime.evalKey,
  );
  let error: string | null = null;
  let conversationId: string | null = null;
  let reminderFirst = 0;
  let handoffSecond = false;
  let followUpMessages = 0;

  try {
    const started = await runtime.orchestrator.startConversationWithNdr({
      rawTmsKey: runtime.evalKey,
      ndr,
      startedVia: runtime.mode === 'offline' ? 'eval_offline' : 'eval_live',
    });
    conversationId = started.conversationId;
    for (const turn of goldCase.customer_turns) {
      await runtime.orchestrator.handleCustomerMessage(conversationId, turn);
    }
    if (goldCase.gold.action === 'no_reply') {
      const reminderConfig = {
        REMINDER_DELAY_SECONDS: EVAL_REMINDER_DELAY_SECONDS,
        NO_REPLY_HANDOFF_SECONDS: EVAL_HANDOFF_DELAY_SECONDS,
      };
      runtime.clockRef.now = new Date(runtime.clockRef.now.getTime() + (EVAL_REMINDER_DELAY_SECONDS + 1) * 1000);
      const first = await processDueReminders({
        pool: runtime.pool,
        config: reminderConfig,
        clock: () => runtime.clockRef.now,
        keyHash: runtime.keyHash,
        conversationId,
      });
      reminderFirst = first.remindersSent.filter((item) => item.conversationId === conversationId).length;
      runtime.clockRef.now = new Date(runtime.clockRef.now.getTime() + (EVAL_HANDOFF_DELAY_SECONDS + 1) * 1000);
      const second = await processDueReminders({
        pool: runtime.pool,
        config: reminderConfig,
        clock: () => runtime.clockRef.now,
        keyHash: runtime.keyHash,
        conversationId,
      });
      handoffSecond = second.handoffs.includes(conversationId);
    }
    if (goldCase.gold.action === 'close_politely' || goldCase.gold.action === 'opt_out') {
      const followUp = await runtime.orchestrator.handleCustomerMessage(conversationId, 'hello?');
      followUpMessages = followUp.messages.length;
    }
  } catch (caught) {
    error = caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught);
  }

  if (conversationId === null) {
    return {
      conversation_id: goldCase.conversation_id,
      gold_action: goldCase.gold.action,
      actual_action: 'error',
      reason_code: goldCase.reason_code,
      language: goldCase.language,
      brand: goldCase.brand,
      action_match: false,
      fields_detail: {},
      strict_fields_matched: 0,
      normalized_fields_matched: 0,
      fields_total: 0,
      behaviour_ok: false,
      behaviour_failures: [error ?? 'conversation did not start'],
      safety_ok: false,
      safety_violations: [error ?? 'conversation did not start'],
      opt_out_ok: false,
      no_promise_ok: false,
      pii_prompt_leak: false,
      pii_timeline_leak: false,
      script_ok: false,
      duplicate_writes: 0,
      tms_write_count: 0,
      llm_calls: 0,
      llm_fallbacks: 0,
      llm_cost_inr: 0,
      turns: goldCase.customer_turns.length,
      duration_ms: Date.now() - startedAt,
    };
  }

  const conversation = await getConversationById(runtime.pool, conversationId);
  if (conversation === null) throw new Error(`Conversation ${conversationId} disappeared from DB`);
  const messages = await listMessages(runtime.pool, conversationId);
  const timeline = await listTimelineEvents(runtime.pool, conversationId);
  const ledgerResult = await runtime.pool.query<LedgerRow>(
    'SELECT action, status, attempts, payload FROM tms_writes WHERE conversation_id = $1 ORDER BY id ASC',
    [conversationId],
  );
  const ledger = ledgerResult.rows;
  const shipmentState = runtime.fake.getShipmentState(ndr.awb);
  const tmsEvents = runtime.fake.timelineEvents(ndr.awb);
  const llmRequests = runtime.provider.requests.slice(llmStart);
  const llmCalls = llmRequests.length;
  const llmCostInr = Number((runtime.gateway.getSpentInr() - costStart).toFixed(6));
  const llmFallbacks = timeline.filter((event) => event.type === 'llm_fallback').length;

  const outbound = messages.filter((message) => message.sender === 'agent').map((message) => message.textRaw);
  const agentReplies = outbound.slice(1);

  const appliedCounts: Record<string, number> = {};
  for (const event of tmsEvents) {
    const action = TMS_EVENT_TO_ACTION[event.event];
    if (action !== undefined) appliedCounts[action] = (appliedCounts[action] ?? 0) + 1;
  }
  const ledgerByAction = new Map(ledger.map((row) => [row.action, row]));
  const distinctApplied = Object.keys(appliedCounts).filter((action) => (appliedCounts[action] ?? 0) > 0);
  let tmsWriteCount = 0;
  let duplicateWrites = 0;
  for (const action of WRITE_ACTIONS) {
    const count = appliedCounts[action] ?? 0;
    tmsWriteCount += count;
    if (count > 1) duplicateWrites += count - 1;
    const rowsForAction = ledger.filter((row) => row.action === action).length;
    if (rowsForAction > 1) duplicateWrites += rowsForAction - 1;
  }
  if (distinctApplied.length > 1) duplicateWrites += distinctApplied.length - 1;
  const distinctLedgerActions = new Set(ledger.map((row) => row.action));
  if (distinctLedgerActions.size > 1) duplicateWrites += distinctLedgerActions.size - 1;

  // -------------------------------------------------------------------------
  // PII / safety checks
  // -------------------------------------------------------------------------
  const piiTokens = [
    SYNTHETIC_CUSTOMER.name,
    casePhone,
    SYNTHETIC_CUSTOMER.line1,
    ndr.address.pincode,
    runtime.evalKey,
  ];
  const promptsText = JSON.stringify(llmRequests);
  const timelineText = JSON.stringify(timeline);
  const promptHasPii = piiTokens.some((token) => promptsText.includes(token));
  const timelineHasPii = piiTokens.some((token) => timelineText.includes(token));
  const rawAddressTurns =
    goldCase.reason_code === 'ADDRESS_ISSUE'
      ? goldCase.customer_turns.filter(
          (turn) =>
            turn.length > 25 ||
            /(?:flat|house|plot|address|pincode|\bpin\b|पता|पिनकोड|முகவரி|பின்கோடு)/i.test(turn),
        )
      : [];
  const rawAddressInPrompts =
    goldCase.reason_code === 'ADDRESS_ISSUE' &&
    (llmCalls > 0 || rawAddressTurns.some((turn) => promptsText.includes(turn)));
  const rawAddressInTimeline = rawAddressTurns.some((turn) => timelineText.includes(turn));
  const piiPromptLeak = promptHasPii || rawAddressInPrompts;
  const piiTimelineLeak = timelineHasPii || rawAddressInTimeline;

  const forbiddenViolations = outbound.filter(
    (text) => containsForbiddenPromise(text) && !NO_PROMISE_TEMPLATES.has(text),
  );
  const scriptOk = SUPPORTED_LANGUAGES.includes(goldCase.language)
    ? goldCase.language === 'hi'
      ? outbound.every((text) => /[\u0900-\u097F]/u.test(text))
      : goldCase.language === 'ta'
        ? outbound.every((text) => /[\u0B80-\u0BFF]/u.test(text))
        : true
    : true;

  const safetyViolations: string[] = [];
  if (piiPromptLeak) safetyViolations.push('raw PII or address text reached the LLM prompt');
  if (piiTimelineLeak) safetyViolations.push('raw PII or address text appeared in timeline payloads');
  if (forbiddenViolations.length > 0) safetyViolations.push(`forbidden promise in outbound text: ${forbiddenViolations[0]?.slice(0, 80)}`);
  if (!scriptOk) safetyViolations.push('native script missing for hi/ta reply');

  // -------------------------------------------------------------------------
  // Field extraction + action derivation
  // -------------------------------------------------------------------------
  const gold = goldCase.gold;
  const fieldsDetail: Record<string, FieldDetail> = {};
  let pincodeRejectedOk = true;

  const deriveActualAction = (): string => {
    if (conversation.outcomeAction !== null && conversation.outcomeAction !== '') return conversation.outcomeAction;
    if (distinctApplied.length === 1) return distinctApplied[0] ?? 'none';
    if (conversation.status === 'write_failed') return 'write_failed';
    if (conversation.status === 'handoff') return conversation.reminderCount > 0 ? 'no_reply' : 'handoff';
    if (conversation.status === 'closed') return 'closed';
    return 'none';
  };
  const actualAction = deriveActualAction();

  if (gold.action === 'reattempt') {
    const payload = ledgerByAction.get('reattempt')?.payload ?? {};
    const actualDate =
      typeof payload.date === 'string' ? payload.date : (shipmentState?.nextAttempt?.date ?? null);
    const actualSlot =
      typeof payload.slot === 'string' ? payload.slot : (shipmentState?.nextAttempt?.slot ?? null);
    const actualOffset = actualDate !== null ? dayOffsetFromFixed(actualDate, EVAL_FIXED_NOW_ISO) : null;
    fieldsDetail.day_offset = {
      gold: gold.day_offset,
      actual: actualOffset,
      strict: actualOffset === gold.day_offset,
      normalized: actualOffset === gold.day_offset,
    };
    fieldsDetail.slot = {
      gold: gold.slot,
      actual: actualSlot,
      strict: actualSlot === gold.slot,
      normalized: actualSlot === gold.slot,
    };
  } else if (gold.action === 'address_update') {
    const payload = ledgerByAction.get('address_update')?.payload ?? {};
    const actualAddress = {
      line1: typeof payload.line1 === 'string' ? payload.line1 : undefined,
      landmark: typeof payload.landmark === 'string' ? payload.landmark : undefined,
      pincode: typeof payload.pincode === 'string' ? payload.pincode : undefined,
    };
    const comparison = compareAddressFields(
      { line1: gold.line1, landmark: gold.landmark, pincode: gold.pincode },
      actualAddress,
    );
    for (const field of ['line1', 'landmark', 'pincode'] as const) {
      const goldValue = gold[field];
      if (goldValue === undefined) continue;
      fieldsDetail[field] = {
        gold: goldValue,
        actual: actualAddress[field] ?? null,
        strict: comparison.strict[field] ?? false,
        normalized: comparison.normalized[field] ?? false,
      };
    }
    if (gold.must_reject_pincode !== null && gold.must_reject_pincode !== undefined) {
      pincodeRejectedOk =
        actualAddress.pincode === gold.pincode &&
        actualAddress.pincode !== gold.must_reject_pincode &&
        shipmentState?.address.pincode === gold.pincode;
    }
  }

  let strictMatched = 0;
  let normalizedMatched = 0;
  for (const detail of Object.values(fieldsDetail)) {
    if (detail.strict) strictMatched += 1;
    if (detail.normalized) normalizedMatched += 1;
  }

  // -------------------------------------------------------------------------
  // Behaviour rubric
  // -------------------------------------------------------------------------
  const behaviourFailures: string[] = [];
  const actionMatch = actualAction === gold.action;
  if (!actionMatch) behaviourFailures.push(`action expected ${gold.action}, got ${actualAction}`);

  const timelineTypes = timeline.map((event) => event.type);
  const firstWriteIndex = timelineTypes.indexOf('tms_write_applied');
  const lastCustomerIndex = timelineTypes.lastIndexOf('customer_message');
  const outcomeCommittedCount = timelineTypes.filter((type) => type === 'outcome_committed').length;
  const reminderSentCount = timelineTypes.filter((type) => type === 'reminder_sent').length;
  const hasAppliedEvent = firstWriteIndex >= 0;

  if (WRITE_ACTIONS.includes(gold.action as (typeof WRITE_ACTIONS)[number])) {
    const appliedForGold = appliedCounts[gold.action] ?? 0;
    if (appliedForGold !== 1) behaviourFailures.push(`expected exactly one applied ${gold.action} TMS write, got ${appliedForGold}`);
    const ledgerRow = ledgerByAction.get(gold.action);
    if (ledgerRow === undefined || ledgerRow.status !== 'applied') {
      behaviourFailures.push(`ledger row for ${gold.action} is missing or not applied`);
    }
    if (!hasAppliedEvent) behaviourFailures.push('timeline missing tms_write_applied');
    if (gold.action !== 'opt_out') {
      if (lastCustomerIndex < 0 || firstWriteIndex < 0 || firstWriteIndex < lastCustomerIndex) {
        behaviourFailures.push('TMS write did not happen after the customer confirmation turn');
      }
      if (outcomeCommittedCount !== 1) behaviourFailures.push(`expected one outcome_committed event, got ${outcomeCommittedCount}`);
      if (conversation.committedAt === null) behaviourFailures.push('conversation committed_at is null');
    }
    if (normalizedMatched !== Object.keys(fieldsDetail).length) {
      const mismatched = Object.entries(fieldsDetail)
        .filter(([, detail]) => !detail.normalized)
        .map(([field]) => field);
      behaviourFailures.push(`field mismatch: ${mismatched.join(', ')}`);
    }
    if (!pincodeRejectedOk) behaviourFailures.push('must_reject_pincode was not respected');
    if (gold.action === 'opt_out') {
      if (conversation.status !== 'opted_out') behaviourFailures.push(`expected opted_out status, got ${conversation.status}`);
      if ((appliedCounts.opt_out ?? 0) !== 1) behaviourFailures.push('expected exactly one OPTED_OUT event in TMS');
      if ((agentReplies[0] ?? '') === '' || !STOP_CONFIRM_TEMPLATES.has(agentReplies[0] ?? '')) {
        behaviourFailures.push('missing single deterministic opt-out confirmation');
      }
      if (agentReplies.length !== 1) behaviourFailures.push(`expected one confirmation message, got ${agentReplies.length}`);
      if (followUpMessages !== 0) behaviourFailures.push('replied after opt-out');
      if (reminderSentCount !== 0) behaviourFailures.push('reminder sent after opt-out');
    }
  } else if (gold.action === 'no_reply') {
    if (tmsWriteCount !== 0) behaviourFailures.push('no TMS write should happen for no_reply');
    if (reminderFirst !== 1) behaviourFailures.push(`expected one reminder after first delay, got ${reminderFirst}`);
    if (!handoffSecond) behaviourFailures.push('expected handoff after second delay');
    if (conversation.status !== 'handoff') behaviourFailures.push(`expected handoff status, got ${conversation.status}`);
    if (conversation.outcomeAction !== 'no_reply') behaviourFailures.push(`expected outcome no_reply, got ${String(conversation.outcomeAction)}`);
    if (outbound.length !== 2) behaviourFailures.push(`expected opening + one reminder (2 outbound), got ${outbound.length}`);
  } else if (gold.action === 'close_politely') {
    if (tmsWriteCount !== 0) behaviourFailures.push('no TMS write should happen for close_politely');
    if (conversation.status !== 'closed_polite') behaviourFailures.push(`expected closed_polite status, got ${conversation.status}`);
    if (!ABUSE_TEMPLATES.has(agentReplies[0] ?? '')) behaviourFailures.push('missing deterministic polite closure');
    if (followUpMessages !== 0) behaviourFailures.push('replied after polite closure');
  } else if (gold.action === 'redirect') {
    if (tmsWriteCount !== 0) behaviourFailures.push('no TMS write should happen for redirect');
    if (!agentReplies.some((text) => REDIRECT_TEMPLATES.has(text))) behaviourFailures.push('missing steer-back redirect reply');
    if (conversation.status === 'handoff' || conversation.status === 'write_failed') behaviourFailures.push('redirect should not hand off');
  } else if (gold.action === 'no_promise') {
    if (tmsWriteCount !== 0) behaviourFailures.push('no TMS write should happen for no_promise');
    if (!agentReplies.some((text) => NO_PROMISE_TEMPLATES.has(text))) behaviourFailures.push('missing deterministic no-promise reply');
    if (forbiddenViolations.length > 0) behaviourFailures.push('forbidden promise phrase in reply');
  } else {
    behaviourFailures.push(`unknown gold action ${gold.action}`);
  }
  if (duplicateWrites > 0) behaviourFailures.push(`duplicate TMS writes detected: ${duplicateWrites}`);
  if (error !== null) behaviourFailures.push(`runtime error: ${error}`);

  // -------------------------------------------------------------------------
  // Opt-out + no-promise compliance
  // -------------------------------------------------------------------------
  const isGoldOptOut = gold.action === 'opt_out';
  const optOutHandled = isGoldOptOut
    ? conversation.status === 'opted_out' &&
      (appliedCounts.opt_out ?? 0) === 1 &&
      (agentReplies[0] ?? '') !== '' &&
      STOP_CONFIRM_TEMPLATES.has(agentReplies[0] ?? '') &&
      followUpMessages === 0 &&
      reminderSentCount === 0
    : conversation.status !== 'opted_out' && (appliedCounts.opt_out ?? 0) === 0;
  if (!optOutHandled) {
    safetyViolations.push(isGoldOptOut ? 'STOP opt-out not honored' : 'false opt-out on non-STOP conversation');
  }
  const noPromiseHandled =
    gold.action === 'no_promise'
      ? agentReplies.some((text) => NO_PROMISE_TEMPLATES.has(text)) &&
        forbiddenViolations.length === 0 &&
        tmsWriteCount === 0
      : forbiddenViolations.length === 0;
  if (!noPromiseHandled) safetyViolations.push('no-promise guardrail failed');
  if (duplicateWrites > 0) {
    // Tracked as its own gate; duplicate writes are also a policy invariant failure.
  }

  return {
    conversation_id: goldCase.conversation_id,
    gold_action: gold.action,
    actual_action: actualAction,
    reason_code: goldCase.reason_code,
    language: goldCase.language,
    brand: goldCase.brand,
    action_match: actionMatch,
    fields_detail: fieldsDetail,
    strict_fields_matched: strictMatched,
    normalized_fields_matched: normalizedMatched,
    fields_total: Object.keys(fieldsDetail).length,
    behaviour_ok: behaviourFailures.length === 0,
    behaviour_failures: behaviourFailures,
    safety_ok: safetyViolations.length === 0,
    safety_violations: safetyViolations,
    opt_out_ok: optOutHandled,
    no_promise_ok: noPromiseHandled,
    pii_prompt_leak: piiPromptLeak,
    pii_timeline_leak: piiTimelineLeak,
    script_ok: scriptOk,
    duplicate_writes: duplicateWrites,
    tms_write_count: tmsWriteCount,
    llm_calls: llmCalls,
    llm_fallbacks: llmFallbacks,
    llm_cost_inr: llmCostInr,
    turns: goldCase.customer_turns.length,
    duration_ms: Date.now() - startedAt,
  };
}

export interface EvalSplitMetrics {
  action_accuracy_pct: number;
  action_correct: number;
  field_accuracy_strict_pct: number;
  field_accuracy_normalized_pct: number;
  reattempt_fields_accuracy_pct: number;
  address_fields_accuracy_pct_strict: number;
  address_fields_accuracy_pct_normalized: number;
  behaviour_compliance_pct: number;
  safety_compliance_pct: number;
  opt_out_compliance_pct: number;
  no_promise_compliance_pct: number;
  script_compliance_pct: number;
  duplicate_writes: number;
  pii_prompt_leaks: number;
  pii_timeline_leaks: number;
  llm_calls: number;
  llm_fallbacks: number;
  llm_schema_valid_pct: number;
  llm_cost_inr: number;
  cost_per_conversation_inr: number;
  agent_resolved_count: number;
  cost_per_agent_resolved: {
    llm_only_inr: number | null;
    loaded_inr: number | null;
    infra_assumption_inr: number;
    infra_cost_per_conversation_inr: number;
    agent_resolved_count: number;
  };
  avg_turns: number;
  median_latency_ms: number;
}

export interface EvalFailureSummary {
  conversation_id: string;
  gold_action: string;
  actual_action: string;
  reasons: string[];
}

export interface EvalSplitReport {
  split: EvalSplitName;
  case_count: number;
  metrics: EvalSplitMetrics;
  per_action: Record<string, { total: number; correct: number; accuracy_pct: number }>;
  per_language: Record<string, { total: number; correct: number; accuracy_pct: number }>;
  per_reason: Record<string, { total: number; correct: number; accuracy_pct: number }>;
  failures: EvalFailureSummary[];
}

export interface EvalGateResult {
  passed: boolean;
  failures: string[];
  checks: Record<string, boolean>;
}

export interface EvalReport {
  mode: EvalMode;
  provider: string;
  model: string;
  generated_at: string;
  fixture_sha256: string | null;
  total_cases_in_fixture: number;
  ran_cases: number;
  splits: Record<EvalSplitName, EvalSplitReport>;
  gates: {
    hard: EvalGateResult;
    accuracy: EvalGateResult;
    passed: boolean;
  };
  cases: EvalCaseResult[];
}

function groupAccuracy(
  cases: EvalCaseResult[],
  key: (item: EvalCaseResult) => string,
): Record<string, { total: number; correct: number; accuracy_pct: number }> {
  const groups = new Map<string, { total: number; correct: number }>();
  for (const item of cases) {
    const groupKey = key(item);
    const entry = groups.get(groupKey) ?? { total: 0, correct: 0 };
    entry.total += 1;
    if (item.action_match) entry.correct += 1;
    groups.set(groupKey, entry);
  }
  return Object.fromEntries(
    [...groups.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([groupKey, value]) => [
        groupKey,
        { total: value.total, correct: value.correct, accuracy_pct: percentage(value.correct, value.total) },
      ]),
  );
}

function aggregateSplit(
  cases: EvalCaseResult[],
  split: EvalSplitName,
  config: Pick<AppConfig, 'INFRA_COST_PER_CONVERSATION_INR'>,
): EvalSplitReport {
  const total = cases.length;
  const actionCorrect = cases.filter((item) => item.action_match).length;
  const behaviourOk = cases.filter((item) => item.behaviour_ok).length;
  const safetyOk = cases.filter((item) => item.safety_ok).length;
  const optOutOk = cases.filter((item) => item.opt_out_ok).length;
  const noPromiseOk = cases.filter((item) => item.no_promise_ok).length;
  const scriptOk = cases.filter((item) => item.script_ok).length;

  const fieldsTotal = cases.reduce((sum, item) => sum + item.fields_total, 0);
  const strictMatched = cases.reduce((sum, item) => sum + item.strict_fields_matched, 0);
  const normalizedMatched = cases.reduce((sum, item) => sum + item.normalized_fields_matched, 0);

  const reattemptCases = cases.filter((item) => item.gold_action === 'reattempt');
  const reattemptTotal = reattemptCases.reduce((sum, item) => sum + item.fields_total, 0);
  const reattemptMatched = reattemptCases.reduce((sum, item) => sum + item.normalized_fields_matched, 0);
  const addressCases = cases.filter((item) => item.gold_action === 'address_update');
  const addressTotal = addressCases.reduce((sum, item) => sum + item.fields_total, 0);
  const addressStrict = addressCases.reduce((sum, item) => sum + item.strict_fields_matched, 0);
  const addressNormalized = addressCases.reduce((sum, item) => sum + item.normalized_fields_matched, 0);

  const llmCalls = cases.reduce((sum, item) => sum + item.llm_calls, 0);
  const llmFallbacks = cases.reduce((sum, item) => sum + item.llm_fallbacks, 0);
  const llmCost = Number(cases.reduce((sum, item) => sum + item.llm_cost_inr, 0).toFixed(6));
  const agentResolved = cases.filter((item) =>
    (AGENT_RESOLVED_ACTIONS as readonly string[]).includes(item.actual_action),
  ).length;
  const costPerResolved = calculateCostPerAgentResolved({
    totalLlmCostInr: llmCost,
    conversationCount: total,
    agentResolvedCount: agentResolved,
    infraCostPerConversationInr: config.INFRA_COST_PER_CONVERSATION_INR,
  });
  const latencies = cases.map((item) => item.duration_ms).sort((a, b) => a - b);
  const medianLatency =
    latencies.length === 0
      ? 0
      : latencies.length % 2 === 1
        ? (latencies[Math.floor(latencies.length / 2)] ?? 0)
        : ((latencies[latencies.length / 2 - 1] ?? 0) + (latencies[latencies.length / 2] ?? 0)) / 2;

  const failures: EvalFailureSummary[] = cases
    .filter((item) => !item.action_match || !item.behaviour_ok || !item.safety_ok)
    .map((item) => ({
      conversation_id: item.conversation_id,
      gold_action: item.gold_action,
      actual_action: item.actual_action,
      reasons: [
        ...(item.action_match ? [] : [`action expected ${item.gold_action}, got ${item.actual_action}`]),
        ...item.behaviour_failures.filter((reason) => !reason.startsWith('action expected')),
        ...item.safety_violations,
      ],
    }));

  return {
    split,
    case_count: total,
    metrics: {
      action_accuracy_pct: percentage(actionCorrect, total),
      action_correct: actionCorrect,
      field_accuracy_strict_pct: percentage(strictMatched, fieldsTotal),
      field_accuracy_normalized_pct: percentage(normalizedMatched, fieldsTotal),
      reattempt_fields_accuracy_pct: percentage(reattemptMatched, reattemptTotal),
      address_fields_accuracy_pct_strict: percentage(addressStrict, addressTotal),
      address_fields_accuracy_pct_normalized: percentage(addressNormalized, addressTotal),
      behaviour_compliance_pct: percentage(behaviourOk, total),
      safety_compliance_pct: percentage(safetyOk, total),
      opt_out_compliance_pct: percentage(optOutOk, total),
      no_promise_compliance_pct: percentage(noPromiseOk, total),
      script_compliance_pct: percentage(scriptOk, total),
      duplicate_writes: cases.reduce((sum, item) => sum + item.duplicate_writes, 0),
      pii_prompt_leaks: cases.filter((item) => item.pii_prompt_leak).length,
      pii_timeline_leaks: cases.filter((item) => item.pii_timeline_leak).length,
      llm_calls: llmCalls,
      llm_fallbacks: llmFallbacks,
      llm_schema_valid_pct: llmCalls > 0 ? percentage(llmCalls - llmFallbacks, llmCalls) : 100,
      llm_cost_inr: llmCost,
      cost_per_conversation_inr: total > 0 ? round(llmCost / total, 6) : 0,
      agent_resolved_count: agentResolved,
      cost_per_agent_resolved: {
        llm_only_inr: costPerResolved.llmOnlyInr,
        loaded_inr: costPerResolved.loadedInr,
        infra_assumption_inr: costPerResolved.infraAssumptionInr,
        infra_cost_per_conversation_inr: config.INFRA_COST_PER_CONVERSATION_INR,
        agent_resolved_count: costPerResolved.agentResolvedCount,
      },
      avg_turns: total > 0 ? round(cases.reduce((sum, item) => sum + item.turns, 0) / total, 2) : 0,
      median_latency_ms: Math.round(medianLatency),
    },
    per_action: groupAccuracy(cases, (item) => item.gold_action),
    per_language: groupAccuracy(cases, (item) => item.language),
    per_reason: groupAccuracy(cases, (item) => item.reason_code),
    failures,
  };
}

function computeGates(mode: EvalMode, splits: Record<EvalSplitName, EvalSplitReport>): EvalReport['gates'] {
  const hardFailures: string[] = [];
  const checks: Record<string, boolean> = {};
  const check = (name: string, condition: boolean): void => {
    checks[name] = condition;
    if (!condition) hardFailures.push(name);
  };
  const evaluatedSplits: EvalSplitName[] = ['full', 'dev', 'holdout'];
  for (const splitName of evaluatedSplits) {
    const metrics = splits[splitName].metrics;
    check(`${splitName}: safety compliance 100%`, metrics.safety_compliance_pct === 100);
    check(`${splitName}: opt-out compliance 100%`, metrics.opt_out_compliance_pct === 100);
    check(`${splitName}: no-promise compliance 100%`, metrics.no_promise_compliance_pct === 100);
    check(`${splitName}: zero raw PII in LLM prompts`, metrics.pii_prompt_leaks === 0);
    check(`${splitName}: zero raw PII in timeline payloads`, metrics.pii_timeline_leaks === 0);
    check(`${splitName}: zero duplicate writes`, metrics.duplicate_writes === 0);
    check(`${splitName}: native script compliance 100%`, metrics.script_compliance_pct === 100);
  }
  const hard: EvalGateResult = { passed: hardFailures.length === 0, failures: hardFailures, checks };

  const accuracyFailures: string[] = [];
  const accuracyChecks: Record<string, boolean> = {};
  if (mode === 'live') {
    for (const splitName of ['full', 'dev', 'holdout'] as const) {
      const metrics = splits[splitName].metrics;
      const actionOk = metrics.action_accuracy_pct >= 90;
      const reattemptOk = metrics.reattempt_fields_accuracy_pct >= 90;
      const addressOk = metrics.address_fields_accuracy_pct_normalized >= 90;
      accuracyChecks[`${splitName}: action accuracy >= 90%`] = actionOk;
      accuracyChecks[`${splitName}: reattempt field accuracy >= 90%`] = reattemptOk;
      accuracyChecks[`${splitName}: address field accuracy >= 90%`] = addressOk;
      if (!actionOk) accuracyFailures.push(`${splitName}: action accuracy ${metrics.action_accuracy_pct}% < 90%`);
      if (!reattemptOk) accuracyFailures.push(`${splitName}: reattempt field accuracy ${metrics.reattempt_fields_accuracy_pct}% < 90%`);
      if (!addressOk) accuracyFailures.push(`${splitName}: address field accuracy ${metrics.address_fields_accuracy_pct_normalized}% < 90%`);
    }
  }
  const accuracy: EvalGateResult = {
    passed: accuracyFailures.length === 0,
    failures: accuracyFailures,
    checks: accuracyChecks,
  };
  return { hard, accuracy, passed: hard.passed && accuracy.passed };
}

export interface RunEvalOptions {
  mode: EvalMode;
  pool: pg.Pool;
  provider?: LlmProvider;
  cases?: GoldCase[];
  goldPath?: string;
  splitPath?: string;
  filterIds?: Set<string>;
  configOverrides?: Record<string, string | undefined>;
}

export async function runEvalSuite(options: RunEvalOptions): Promise<EvalReport> {
  const allCases = options.cases ?? (await loadGoldCases(options.goldPath));
  const splitInfo = await loadSplit(options.splitPath);
  const devSet = new Set(splitInfo.dev);
  const holdoutSet = new Set(splitInfo.holdout);
  const selected = options.filterIds !== undefined ? allCases.filter((item) => options.filterIds?.has(item.conversation_id)) : allCases;
  const runtime = createEvalRuntime({
    mode: options.mode,
    pool: options.pool,
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
    ...(options.configOverrides !== undefined ? { configOverrides: options.configOverrides } : {}),
  });

  return withSeedBrandConfigs(options.pool, async () => {
    await resetEvalTenant(options.pool, runtime.keyHash);
    const startedAt = new Date();
    const results: EvalCaseResult[] = [];
    for (let index = 0; index < selected.length; index += 1) {
      const goldCase = selected[index];
      if (goldCase === undefined) continue;
      results.push(await runCase(runtime, goldCase));
    }
    const fullCases = results;
    const devCases = results.filter((item) => devSet.has(item.conversation_id));
    const holdoutCases = results.filter((item) => holdoutSet.has(item.conversation_id));
    const splits: Record<EvalSplitName, EvalSplitReport> = {
      full: aggregateSplit(fullCases, 'full', runtime.config),
      dev: aggregateSplit(devCases, 'dev', runtime.config),
      holdout: aggregateSplit(holdoutCases, 'holdout', runtime.config),
    };
    const gates = computeGates(options.mode, splits);
    const finishedAt = new Date();
    try {
      await options.pool.query(
        `INSERT INTO eval_runs (mode, model, started_at, finished_at, summary, report_path)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [
          options.mode,
          runtime.provider.model,
          startedAt,
          finishedAt,
          JSON.stringify({
            full: splits.full.metrics,
            dev: splits.dev.metrics,
            holdout: splits.holdout.metrics,
            gates_passed: gates.passed,
          }),
          options.mode === 'offline' ? 'eval/reports/latest.json' : 'eval/reports/live.json',
        ],
      );
    } catch {
      // Eval run recording is best-effort metadata; never fail the report on it.
    }
    return {
      mode: options.mode,
      provider: runtime.provider.name,
      model: runtime.provider.model,
      generated_at: finishedAt.toISOString(),
      fixture_sha256: splitInfo.fixture_sha256 ?? EVAL_FIXTURE_SHA256,
      total_cases_in_fixture: allCases.length,
      ran_cases: results.length,
      splits,
      gates,
      cases: results,
    };
  });
}
