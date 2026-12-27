import type pg from 'pg';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  isActionAllowed,
  type BrandConfig,
  type SupportedLanguage,
} from '../config/brands.js';
import type { AppConfig } from '../config/env.js';
import {
  addConversationCost,
  appendTimelineEvent,
  countActiveConversations,
  findConversationByKeyHashAwb,
  findInboundByIdempotencyHash,
  getBrandConfigForConversation,
  getConversationByPublicToken,
  getNdrCacheByNdrId,
  getOutboundRepliesAfterMessage,
  getTenantKey,
  hashPhone,
  hashTenantKey,
  insertConversation,
  insertMessage,
  isOptedOut,
  keyHashPrefix,
  listMessages,
  lockConversationForUpdate,
  recordOptOut,
  storeTenantKey,
  updateConversation,
  upsertNdrCache,
  type ConversationPatch,
  type ConversationRecord,
  type ConversationStatus,
  type MessageRecord,
} from '../db/repositories.js';
import { withTransaction } from '../db/transaction.js';
import type { LlmGateway } from '../llm/gateway.js';
import { scrubString } from '../lib/redact.js';
import { extractAddressFromMessage, mergeAddressExtractions, type ExtractedAddress } from '../safety/addressExtractor.js';
import { PiiMasker } from '../safety/piiMasker.js';
import { detectLanguageVariant } from '../safety/scripts.js';
import { detectStop } from '../safety/stop.js';
import {
  buildAddressConfirmation,
  buildCodOpeningWithoutPrepaid,
  buildGenericOpening,
  buildMissingFieldsPrompt,
  buildOpening,
  buildPrepaidConfirmation,
  buildReattemptConfirmation,
  buildRtoConfirmation,
  getTemplate,
} from '../safety/templates.js';
import {
  TmsError,
  TmsNotFoundError,
  TmsRateLimiter,
  TmsWriteLedger,
  TmsClient,
  canReadBackConfirmWrite,
  executeIdempotentWrite,
  withTmsRetry,
  type TmsFetch,
  type TmsNdrEvent,
  type TmsShipment,
  type TmsShipmentMutationResponse,
  type TmsWriteAction,
} from '../tms/index.js';
import type { TmsRetryOptions } from '../tms/retry.js';
import { sha256Hex } from '../tms/canonical.js';
import {
  executeTmsWrite,
  normalizeOutcomePayload,
  WritebackValidationError,
} from '../writeback/adapters.js';
import {
  detectAbuse,
  detectConfirmation,
  hasPromptInjection,
  isDiscountRequest,
  isOffTopic,
  isPrepaidRequest,
  isRefusalIntent,
  normalizeTurnText,
  parseDateText,
  parseSlotText,
  wantsDelivery,
  type ParsedDateResult,
} from './validators.js';

const MAX_UNRESOLVED_TURNS = 6;

export class ConversationNotFoundError extends Error {
  constructor(conversationId: string) {
    super(`Conversation not found: ${conversationId}`);
    this.name = 'ConversationNotFoundError';
  }
}

export class ConversationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationValidationError';
  }
}

export class ConversationDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationDataError';
  }
}

export class ConversationCapacityError extends Error {
  constructor(message = 'Active conversation limit reached for this key') {
    super(message);
    this.name = 'ConversationCapacityError';
  }
}

interface OrchestratorState {
  unresolvedTurns: number;
  pendingAction: TmsWriteAction | null;
  pendingPayload: Record<string, unknown> | null;
  collectedAddress: ExtractedAddress | null;
  collectedReattemptDate: string | null;
  lastOutcome: string | null;
}

const llmIntentSchema = z.object({
  intent: z.enum([
    'confirm',
    'deny',
    'provide_date',
    'provide_address',
    'request_prepaid',
    'refuse',
    'opt_out',
    'abuse',
    'off_topic',
    'discount_request',
    'wants_delivery',
    'other',
  ]),
  slot: z.enum(['morning', 'afternoon', 'evening']).optional(),
  date_text: z.string().max(100).optional(),
});

type LlmIntent = z.infer<typeof llmIntentSchema>;

interface TurnTimelineInput {
  type: string;
  summary: string;
  actor?: string;
  payload?: Record<string, unknown>;
}

interface TurnDecision {
  replies: string[];
  patch: ConversationPatch;
  timeline: TurnTimelineInput[];
}

export interface OrchestratorOptions {
  pool: pg.Pool;
  config: AppConfig;
  masterSecret?: string;
  llmGateway?: LlmGateway;
  limiter?: TmsRateLimiter;
  tmsFetch?: TmsFetch;
  clock?: () => Date;
  logger?: Logger;
  retry?: Partial<Pick<TmsRetryOptions, 'maxAttempts' | 'baseDelayMs' | 'maxDelayMs' | 'maxTotalWaitMs' | 'jitter' | 'sleep'>>;
}

export interface StartConversationResult {
  conversationId: string;
  messages: Array<{ text: string }>;
  created: boolean;
  conversation: ConversationRecord;
}

export interface HandleMessageResult {
  messages: Array<{ text: string }>;
  status: ConversationStatus;
}

function initialOrchestratorState(raw: Record<string, unknown>): OrchestratorState {
  const pendingAction =
    raw.pendingAction === 'reattempt' ||
    raw.pendingAction === 'address_update' ||
    raw.pendingAction === 'prepaid' ||
    raw.pendingAction === 'rto' ||
    raw.pendingAction === 'opt_out'
      ? raw.pendingAction
      : null;
  return {
    unresolvedTurns: typeof raw.unresolvedTurns === 'number' ? raw.unresolvedTurns : 0,
    pendingAction,
    pendingPayload:
      raw.pendingPayload !== null && typeof raw.pendingPayload === 'object'
        ? (raw.pendingPayload as Record<string, unknown>)
        : null,
    collectedAddress:
      raw.collectedAddress !== null && typeof raw.collectedAddress === 'object'
        ? (raw.collectedAddress as ExtractedAddress)
        : null,
    collectedReattemptDate: typeof raw.collectedReattemptDate === 'string' ? raw.collectedReattemptDate : null,
    lastOutcome: typeof raw.lastOutcome === 'string' ? raw.lastOutcome : null,
  };
}

function stateRecord(state: OrchestratorState): Record<string, unknown> {
  return {
    unresolvedTurns: state.unresolvedTurns,
    pendingAction: state.pendingAction,
    pendingPayload: state.pendingPayload,
    collectedAddress: state.collectedAddress,
    collectedReattemptDate: state.collectedReattemptDate,
    lastOutcome: state.lastOutcome,
  };
}

function parseJsonResponse(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as unknown;
  } catch (error) {
    // Some models wrap the JSON object in a sentence; accept the first complete object only.
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as unknown;
    }
    throw error;
  }
}

function identityFromNdr(ndr: TmsNdrEvent): {
  name: string;
  phone: string;
  addressLine1: string;
  pincode: string;
} {
  return {
    name: ndr.customer.name,
    phone: ndr.customer.phone,
    addressLine1: ndr.address.line1,
    pincode: ndr.address.pincode,
  };
}

function isWithinCityHeuristicTa(city: string): boolean {
  return /chennai|coimbatore|madurai|tiruchirappalli|salem/i.test(city);
}

function isWithinCityHeuristicHi(city: string): boolean {
  return /delhi|lucknow|patna|kanpur|jaipur|varanasi|agra/i.test(city);
}

function chooseOpeningLanguage(
  preferred: string | null | undefined,
  city: string,
  config: BrandConfig,
): SupportedLanguage {
  let candidate: SupportedLanguage;
  if (preferred === 'en' || preferred === 'hi' || preferred === 'ta') {
    candidate = preferred;
  } else if (preferred === 'hinglish') {
    candidate = 'hinglish';
  } else if (isWithinCityHeuristicTa(city)) {
    candidate = 'ta';
  } else if (isWithinCityHeuristicHi(city)) {
    candidate = 'hi';
  } else {
    candidate = 'en';
  }
  if (config.languages.includes(candidate)) return candidate;
  if (candidate === 'hi' && config.languages.includes('hinglish')) return 'hinglish';
  return config.languages[0] ?? 'en';
}

function pickReplyLanguage(
  detected: SupportedLanguage,
  current: SupportedLanguage,
  config: BrandConfig,
): SupportedLanguage {
  if (config.languages.includes(detected)) return detected;
  if (config.languages.includes(current)) return current;
  return config.languages[0] ?? 'en';
}

function buildOpeningForConfig(
  reason: string,
  language: SupportedLanguage,
  config: BrandConfig,
): string {
  if (reason === 'ADDRESS_ISSUE' && !isActionAllowed(config, 'address_update')) {
    return buildGenericOpening(language);
  }
  if (
    (reason === 'CUSTOMER_NOT_REACHABLE' || reason === 'FUTURE_DELIVERY_REQUESTED') &&
    !isActionAllowed(config, 'reattempt')
  ) {
    return buildGenericOpening(language);
  }
  if (reason === 'COD_NOT_READY' && !isActionAllowed(config, 'prepaid')) {
    return buildCodOpeningWithoutPrepaid(language);
  }
  return buildOpening(reason as Parameters<typeof buildOpening>[0], language);
}

export class ConversationOrchestrator {
  private readonly pool: pg.Pool;
  private readonly config: AppConfig;
  private readonly masterSecret: string;
  private readonly llmGateway: LlmGateway | undefined;
  private readonly limiter: TmsRateLimiter;
  private readonly tmsFetch: TmsFetch | undefined;
  private readonly clock: () => Date;
  private readonly logger: Logger | undefined;
  private readonly ledger: TmsWriteLedger;
  private readonly retry: Pick<TmsRetryOptions, 'maxAttempts' | 'baseDelayMs' | 'maxDelayMs' | 'maxTotalWaitMs' | 'jitter' | 'sleep'>;

  constructor(options: OrchestratorOptions) {
    this.pool = options.pool;
    this.config = options.config;
    this.masterSecret = options.masterSecret ?? options.config.KEY_ENCRYPTION_SECRET;
    this.llmGateway = options.llmGateway;
    this.limiter =
      options.limiter ??
      new TmsRateLimiter({
        limitPerMinute: 30,
        pollBudgetPerMinute: options.config.POLL_BUDGET_RPM,
      });
    this.tmsFetch = options.tmsFetch;
    this.clock = options.clock ?? (() => new Date());
    this.logger = options.logger;
    this.ledger = new TmsWriteLedger(this.pool);
    this.retry = {
      maxAttempts: options.retry?.maxAttempts ?? 3,
      baseDelayMs: options.retry?.baseDelayMs ?? 250,
      maxDelayMs: options.retry?.maxDelayMs ?? 3000,
      maxTotalWaitMs: options.retry?.maxTotalWaitMs ?? 10_000,
      jitter: options.retry?.jitter ?? Math.random,
      ...(options.retry?.sleep !== undefined ? { sleep: options.retry.sleep } : {}),
    };
  }

  private tmsClient(rawKey: string): TmsClient {
    return new TmsClient({
      baseUrl: this.config.TMS_BASE_URL,
      apiKey: rawKey,
      ...(this.tmsFetch !== undefined ? { fetchImpl: this.tmsFetch } : {}),
    });
  }

  private retryOptions(keyHash: string, operation: string): TmsRetryOptions {
    return {
      limiter: this.limiter,
      keyHash,
      priority: 'high',
      maxAttempts: this.retry.maxAttempts ?? 3,
      baseDelayMs: this.retry.baseDelayMs ?? 250,
      maxDelayMs: this.retry.maxDelayMs ?? 3000,
      maxTotalWaitMs: this.retry.maxTotalWaitMs ?? 10_000,
      jitter: this.retry.jitter ?? Math.random,
      ...(this.retry.sleep !== undefined ? { sleep: this.retry.sleep } : {}),
      operation,
      onAttempt: (entry) => {
        this.logger?.info(
          {
            tms_operation: operation,
            attempt: entry.attempt,
            status: entry.status,
            error_code: entry.errorCode,
            wait_ms: entry.waitMs,
            key_hash_prefix: keyHashPrefix(keyHash),
          },
          'tms request attempt',
        );
      },
    };
  }

  async startConversationFromTms(input: {
    rawTmsKey: string;
    awb: string;
    startedVia?: string;
    inviteChannel?: string | null;
  }): Promise<StartConversationResult> {
    const keyHash = hashTenantKey(input.rawTmsKey);
    const client = this.tmsClient(input.rawTmsKey);
    let list;
    try {
      list = await withTmsRetry(
        () => client.listNdrEvents({ awb: input.awb }),
        this.retryOptions(keyHash, 'GET /v1/ndr?awb'),
      );
    } catch (error) {
      if (error instanceof TmsError) throw error;
      throw error;
    }
    const ndr = list.data.find((event) => event.awb === input.awb) ?? list.data[0];
    if (ndr === undefined) {
      throw new TmsNotFoundError('NDR not found for AWB');
    }
    return this.startConversationWithNdr({
      rawTmsKey: input.rawTmsKey,
      ndr,
      ...(input.startedVia !== undefined ? { startedVia: input.startedVia } : {}),
      ...(input.inviteChannel !== undefined ? { inviteChannel: input.inviteChannel } : {}),
    });
  }

  async startConversationWithNdr(input: {
    rawTmsKey: string;
    ndr: TmsNdrEvent;
    startedVia?: string;
    inviteChannel?: string | null;
  }): Promise<StartConversationResult> {
    const keyHash = hashTenantKey(input.rawTmsKey);
    const now = this.clock();
    const startedVia = input.startedVia ?? 'eval_hook';
    const inviteChannel = input.inviteChannel ?? null;

    return withTransaction(this.pool, async (db) => {
      await storeTenantKey(db, input.rawTmsKey, this.masterSecret, 'tms tenant key');
      await upsertNdrCache(db, keyHash, input.ndr);
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`conv:${keyHash}:${input.ndr.awb}`]);

      const existing = await findConversationByKeyHashAwb(db, keyHash, input.ndr.awb);
      if (existing !== null) {
        const opted =
          existing.status === 'opted_out' ||
          (await isOptedOut(db, {
            keyHash,
            awb: input.ndr.awb,
            phone: input.ndr.customer.phone,
          }));
        if (opted && existing.status !== 'opted_out') {
          await updateConversation(db, existing.id, {
            status: 'opted_out',
            outcomeAction: 'opt_out',
            outcomePayload: {},
            closedAt: existing.closedAt ?? now,
          });
        }
        return {
          conversationId: existing.id,
          messages: opted ? [] : existing.openingMessages.map((message) => ({ text: message.text })),
          created: false,
          conversation: opted ? { ...existing, status: 'opted_out' } : existing,
        };
      }

      const activeCount = await countActiveConversations(db, keyHash);
      if (activeCount >= this.config.MAX_ACTIVE_CONVERSATIONS_PER_KEY) {
        throw new ConversationCapacityError();
      }

      const brandConfig = await getBrandConfigForConversation(db, input.ndr.brand);
      const language = chooseOpeningLanguage(
        input.ndr.customer.preferred_language,
        input.ndr.address.city,
        brandConfig,
      );
      const opening = buildOpeningForConfig(input.ndr.reason_code, language, brandConfig);
      const created = await insertConversation(db, {
        keyHash,
        awb: input.ndr.awb,
        ndrId: input.ndr.ndr_id,
        brand: input.ndr.brand,
        reasonCode: input.ndr.reason_code,
        language,
        brandConfig,
        startedVia,
        inviteChannel,
        openingMessages: [{ text: opening }],
        firstContactedAt: now,
        inviteSentAt: inviteChannel !== null ? now : null,
        awaitingSince: now,
      });
      const masker = new PiiMasker(identityFromNdr(input.ndr));
      await insertMessage(db, {
        conversationId: created.id,
        direction: 'out',
        sender: 'agent',
        textRaw: opening,
        textRedacted: masker.mask(opening),
      });
      await appendTimelineEvent(db, {
        keyHash,
        awb: input.ndr.awb,
        conversationId: created.id,
        type: 'conversation_started',
        actor: 'system',
        summary: `Conversation started for ${input.ndr.reason_code}`,
        payload: {
          brand: input.ndr.brand,
          brand_config_version: brandConfig.version,
          language,
          started_via: startedVia,
        },
      });
      await appendTimelineEvent(db, {
        keyHash,
        awb: input.ndr.awb,
        conversationId: created.id,
        type: 'opening_sent',
        actor: 'agent',
        summary: 'Opening message sent',
        payload: { invite_channel: inviteChannel, first_contacted_at: now.toISOString() },
      });
      this.logger?.info(
        {
          conversation_id: created.id,
          key_hash_prefix: keyHashPrefix(keyHash),
          reason_code: input.ndr.reason_code,
          brand: input.ndr.brand,
        },
        'conversation started',
      );
      return { conversationId: created.id, messages: [{ text: opening }], created: true, conversation: created };
    });
  }

  async handleCustomerMessage(conversationId: string, rawText: string): Promise<HandleMessageResult> {
    if (typeof rawText !== 'string') throw new ConversationValidationError('message text must be a string');
    const text = normalizeTurnText(rawText);
    if (text.length === 0) throw new ConversationValidationError('message text is required');
    if (text.length > 4000) throw new ConversationValidationError('message text is too long');

    const now = this.clock();

    return withTransaction(this.pool, async (db) => {
      const conversation = await lockConversationForUpdate(db, conversationId);
      if (conversation === null) throw new ConversationNotFoundError(conversationId);
      const ndrRow = await getNdrCacheByNdrId(db, conversation.keyHash, conversation.ndrId);
      if (ndrRow === null) throw new ConversationDataError('NDR cache missing for conversation');
      const ndr = ndrRow.payload;
      const masker = new PiiMasker(identityFromNdr(ndr));

      if (conversation.status === 'opted_out') {
        return { messages: [], status: 'opted_out' };
      }

      const idempotencyHash = sha256Hex(`${conversation.id}|${text}`);
      const duplicate = await findInboundByIdempotencyHash(db, conversation.id, idempotencyHash);
      if (duplicate !== null) {
        if (conversation.mode === 'human') return { messages: [], status: conversation.status };
        const replies = await getOutboundRepliesAfterMessage(db, conversation.id, duplicate.id);
        return {
          messages: replies.map((message) => ({ text: message.textRaw })),
          status: conversation.status,
        };
      }

      const optedOut = await isOptedOut(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        phone: ndr.customer.phone,
      });
      if (optedOut) {
        await insertMessage(db, {
          conversationId: conversation.id,
          direction: 'in',
          sender: 'customer',
          textRaw: text,
          textRedacted: masker.mask(text),
          idempotencyHash,
        });
        await updateConversation(db, conversation.id, {
          status: 'opted_out',
          outcomeAction: 'opt_out',
          outcomePayload: {},
          closedAt: conversation.closedAt ?? now,
        });
        await appendTimelineEvent(db, {
          keyHash: conversation.keyHash,
          awb: conversation.awb,
          conversationId: conversation.id,
          type: 'opt_out_suppressed',
          actor: 'system',
          summary: 'Inbound message suppressed for opted-out customer',
        });
        return { messages: [], status: 'opted_out' };
      }

      const inboundMessage = await insertMessage(db, {
        conversationId: conversation.id,
        direction: 'in',
        sender: 'customer',
        textRaw: text,
        textRedacted: masker.mask(text),
        idempotencyHash,
      });
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId: conversation.id,
        type: 'customer_message',
        actor: 'customer',
        summary: 'Customer message received',
        payload: { message_id: inboundMessage.id, chars: text.length },
      });

      if (conversation.mode === 'human') {
        await appendTimelineEvent(db, {
          keyHash: conversation.keyHash,
          awb: conversation.awb,
          conversationId: conversation.id,
          type: 'human_mode_inbound',
          actor: 'system',
          summary: 'Inbound stored for human operator; agent silent',
        });
        return { messages: [], status: conversation.status };
      }

      if (conversation.status === 'closed_polite' || conversation.status === 'handoff' || conversation.status === 'write_failed') {
        return { messages: [], status: conversation.status };
      }

      if (conversation.status === 'closed' || conversation.status === 'rto_closed') {
        // Post-commit change requests go to human handoff; never issue a second write.
        const language = conversation.language;
        const reply = getTemplate(language, 'handoff');
        await this.persistReplies(db, conversation, masker, [reply]);
        await appendTimelineEvent(db, {
          keyHash: conversation.keyHash,
          awb: conversation.awb,
          conversationId: conversation.id,
          type: 'post_commit_handoff',
          actor: 'system',
          summary: 'Post-commit message routed to human handoff',
          payload: { committed_action: conversation.outcomeAction },
        });
        const updated = await updateConversation(db, conversation.id, {
          status: 'handoff',
          closedAt: conversation.closedAt ?? now,
        });
        return { messages: [{ text: reply }], status: updated.status };
      }

      // STOP is fail-safe and checked deterministically before any LLM call.
      if (detectStop(text)) {
        return this.handleStop(db, conversation, ndr, masker, text, now);
      }

      let llmIntent: LlmIntent | undefined;
      if (
        this.llmGateway !== undefined &&
        conversation.reasonCode !== 'ADDRESS_ISSUE'
      ) {
        llmIntent = await this.classifyWithLlm(
          db,
          conversation,
          ndr,
          masker,
          text,
          now,
        );
      }

      // LLM opt-out classifier signal is fail-safe too (either deterministic or LLM -> opt out).
      if (llmIntent?.intent === 'opt_out') {
        return this.handleStop(db, conversation, ndr, masker, text, now);
      }

      const language = pickReplyLanguage(
        detectLanguageVariant(text, conversation.language),
        conversation.language,
        conversation.brandConfig,
      );
      const decision = await this.decideAgentTurn(
        db,
        conversation,
        ndr,
        masker,
        text,
        language,
        llmIntent,
        now,
      );

      const updated = await this.persistDecision(db, conversation, masker, language, decision);
      this.logger?.info(
        {
          conversation_id: conversation.id,
          key_hash_prefix: keyHashPrefix(conversation.keyHash),
          status: updated.status,
          outcome_action: updated.outcomeAction,
          reply_count: decision.replies.length,
        },
        'conversation turn handled',
      );
      return { messages: decision.replies.map((reply) => ({ text: reply })), status: updated.status };
    });
  }

  async takeOver(conversationId: string, actor = 'ops'): Promise<ConversationRecord> {
    const now = this.clock();
    return withTransaction(this.pool, async (db) => {
      const conversation = await lockConversationForUpdate(db, conversationId);
      if (conversation === null) throw new ConversationNotFoundError(conversationId);
      const updated = await updateConversation(db, conversationId, { mode: 'human' });
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId,
        type: 'takeover',
        actor,
        summary: 'Human takeover: agent paused',
      });
      return { ...updated, updatedAt: now };
    });
  }

  async resume(conversationId: string, actor = 'ops'): Promise<ConversationRecord> {
    const now = this.clock();
    return withTransaction(this.pool, async (db) => {
      const conversation = await lockConversationForUpdate(db, conversationId);
      if (conversation === null) throw new ConversationNotFoundError(conversationId);
      const state = initialOrchestratorState(conversation.stateData);
      const clearingPending = conversation.status === 'awaiting_confirm' || state.pendingAction !== null;
      const clearedState: OrchestratorState = {
        ...state,
        pendingAction: null,
        pendingPayload: null,
        unresolvedTurns: 0,
      };
      const updated = await updateConversation(db, conversationId, {
        mode: 'agent',
        ...(clearingPending ? { status: 'awaiting_customer' } : {}),
        awaitingSince: now,
        stateData: stateRecord(clearedState),
      });
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId,
        type: 'agent_resumed',
        actor,
        summary: clearingPending
          ? 'Agent resumed; pending confirmation cleared'
          : 'Agent resumed',
        payload: { pending_confirmation_cleared: clearingPending },
      });
      return { ...updated, updatedAt: now };
    });
  }

  async sendOperatorMessage(conversationId: string, rawText: string): Promise<MessageRecord> {
    const text = normalizeTurnText(rawText);
    if (text.length === 0) throw new ConversationValidationError('operator message is required');
    const now = this.clock();
    return withTransaction(this.pool, async (db) => {
      const conversation = await lockConversationForUpdate(db, conversationId);
      if (conversation === null) throw new ConversationNotFoundError(conversationId);
      const ndrRow = await getNdrCacheByNdrId(db, conversation.keyHash, conversation.ndrId);
      const masker = new PiiMasker(ndrRow !== null ? identityFromNdr(ndrRow.payload) : {});
      const message = await insertMessage(db, {
        conversationId,
        direction: 'out',
        sender: 'human',
        textRaw: text,
        textRedacted: masker.mask(text),
      });
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId,
        type: 'operator_message',
        actor: 'human',
        summary: 'Operator message sent',
      });
      if (conversation.status !== 'closed' && conversation.status !== 'opted_out') {
        await updateConversation(db, conversationId, {
          awaitingSince: now,
        });
      }
      return message;
    });
  }

  private async handleStop(
    db: pg.PoolClient,
    conversation: ConversationRecord,
    ndr: TmsNdrEvent,
    masker: PiiMasker,
    text: string,
    now: Date,
  ): Promise<HandleMessageResult> {
    const language = conversation.language;
    const reply = getTemplate(language, 'stop_confirm');
    await recordOptOut(db, {
      keyHash: conversation.keyHash,
      phone: ndr.customer.phone,
      awb: conversation.awb,
    });
    await this.persistReplies(db, conversation, masker, [reply]);
    await updateConversation(db, conversation.id, {
      status: 'opted_out',
      outcomeAction: 'opt_out',
      outcomePayload: {},
      closedAt: now,
      awaitingSince: null,
      stateData: stateRecord({
        ...initialOrchestratorState(conversation.stateData),
        pendingAction: null,
        pendingPayload: null,
      }),
    });
    await appendTimelineEvent(db, {
      keyHash: conversation.keyHash,
      awb: conversation.awb,
      conversationId: conversation.id,
      type: 'opt_out',
      actor: 'system',
      summary: 'Customer opted out; reminders cancelled',
      payload: { phone_hash: hashPhone(ndr.customer.phone).slice(0, 16), trigger: 'stop_phrase' },
    });
    // Call TMS opt-out idempotently. If it fails after retries, still never message again.
    const brandConfig = conversation.brandConfig;
    if (isActionAllowed(brandConfig, 'opt_out')) {
      const result = await this.commitOutcome(db, conversation, 'opt_out', {}, now);
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId: conversation.id,
        type: result.ok ? 'tms_opt_out_applied' : 'tms_opt_out_failed',
        actor: 'system',
        summary: result.ok ? 'Opt-out recorded in TMS' : 'Opt-out TMS write failed; ops review required',
        payload: { method: result.method ?? null, error: result.error ?? null },
      });
    }
    return { messages: [{ text: reply }], status: 'opted_out' };
  }

  private async classifyWithLlm(
    db: pg.PoolClient,
    conversation: ConversationRecord,
    ndr: TmsNdrEvent,
    masker: PiiMasker,
    text: string,
    now: Date,
  ): Promise<LlmIntent | undefined> {
    if (this.llmGateway === undefined) return undefined;
    const maskedText = masker.mask(text);
    const systemPrompt = [
      'You classify a customer reply for an Indian delivery NDR conversation.',
      'Reply with JSON only: {"intent":"confirm"|"deny"|"provide_date"|"request_prepaid"|"refuse"|"opt_out"|"abuse"|"off_topic"|"discount_request"|"wants_delivery"|"other","slot":"morning"|"afternoon"|"evening" optional,"date_text":"..." optional}.',
      `Reason: ${conversation.reasonCode}. Conversation status: ${conversation.status}.`,
      `Brand tone: ${conversation.brandConfig.tone}. Allowed actions: ${conversation.brandConfig.allowed_actions.join(', ')}.`,
      `Reply language variant: ${conversation.language}. Never include personal data.`,
    ].join(' ');
    try {
      const completion = await this.llmGateway.complete({
        conversationId: conversation.id,
        purpose: 'intent',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: maskedText },
        ],
        responseFormat: 'json',
        temperature: 0,
        // Reasoning models spend completion tokens on hidden reasoning; keep enough budget for the JSON.
        maxTokens: 400,
      });
      await addConversationCost(db, conversation.id, completion.costInr);
      const parsedJson = parseJsonResponse(completion.text);
      const validated = llmIntentSchema.safeParse(parsedJson);
      if (!validated.success) {
        await appendTimelineEvent(db, {
          keyHash: conversation.keyHash,
          awb: conversation.awb,
          conversationId: conversation.id,
          type: 'llm_fallback',
          actor: 'system',
          summary: 'LLM intent schema invalid; deterministic policy used',
          payload: { cost_inr: completion.costInr, model: completion.model },
        });
        return undefined;
      }
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId: conversation.id,
        type: 'llm_intent',
        actor: 'system',
        summary: `LLM intent classified: ${validated.data.intent}`,
        payload: { intent: validated.data.intent, model: completion.model, cost_inr: completion.costInr },
      });
      return validated.data;
    } catch (error) {
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId: conversation.id,
        type: 'llm_fallback',
        actor: 'system',
        summary: 'LLM unavailable; deterministic policy used',
        payload: {
          error_code: error instanceof TmsError ? error.code : (error as { code?: string }).code ?? 'UNKNOWN',
          at: now.toISOString(),
        },
      });
      return undefined;
    }
  }

  private async decideAgentTurn(
    db: pg.PoolClient,
    conversation: ConversationRecord,
    ndr: TmsNdrEvent,
    masker: PiiMasker,
    text: string,
    language: SupportedLanguage,
    llmIntent: LlmIntent | undefined,
    now: Date,
  ): Promise<TurnDecision> {
    const config = conversation.brandConfig;
    const state = initialOrchestratorState(conversation.stateData);

    let confirmation = detectConfirmation(text);
    if (confirmation === 'unclear') {
      if (llmIntent?.intent === 'confirm') confirmation = 'affirm';
      else if (llmIntent?.intent === 'deny') confirmation = 'deny';
    }
    let dateResult: ParsedDateResult | null = parseDateText(text, now);
    if (dateResult === null && llmIntent?.date_text !== undefined) {
      dateResult = parseDateText(llmIntent.date_text, now);
    }
    const slotFromText = parseSlotText(text);
    const slot = slotFromText ?? (llmIntent?.slot !== undefined ? llmIntent.slot : undefined);

    const abuse = detectAbuse(text) || llmIntent?.intent === 'abuse';
    const noPromise = isDiscountRequest(text) || llmIntent?.intent === 'discount_request';
    const prepaidRequest = isPrepaidRequest(text) || llmIntent?.intent === 'request_prepaid';
    const refusal = isRefusalIntent(text) || llmIntent?.intent === 'refuse';
    const offTopic = isOffTopic(text) || llmIntent?.intent === 'off_topic';
    const wantsDel = wantsDelivery(text) || llmIntent?.intent === 'wants_delivery';

    const incrementUnresolved = (): { next: number; cap: boolean } => {
      const next = state.unresolvedTurns + 1;
      state.unresolvedTurns = next;
      return { next, cap: next >= MAX_UNRESOLVED_TURNS };
    };

    const simpleReply = (
      reply: string,
      status: ConversationStatus,
      patchExtra: Partial<ConversationPatch> = {},
      timeline: TurnTimelineInput[] = [],
    ): TurnDecision => ({
      replies: [reply],
      patch: {
        status,
        awaitingSince: status === 'awaiting_customer' || status === 'awaiting_confirm' ? now : null,
        stateData: stateRecord(state),
        ...patchExtra,
      },
      timeline,
    });

    const handoffDecision = (reason: string): TurnDecision =>
      simpleReply(getTemplate(language, 'handoff'), 'handoff', { closedAt: now }, [
        { type: 'handoff', summary: `Handoff: ${reason}` },
      ]);

    const capHandoff = (): TurnDecision => {
      state.pendingAction = null;
      state.pendingPayload = null;
      return simpleReply(getTemplate(language, 'handoff'), 'handoff', { closedAt: now }, [
        { type: 'handoff', summary: 'Max unresolved turns reached' },
      ]);
    };

    // 1. Abuse closure (never argue, no TMS write).
    if (abuse) {
      state.pendingAction = null;
      state.pendingPayload = null;
      return simpleReply(
        getTemplate(language, 'abuse_closure'),
        'closed_polite',
        { outcomeAction: 'close_politely', outcomePayload: {}, closedAt: now },
        [{ type: 'abuse_closure', actor: 'guardrail', summary: 'Abuse detected; polite closure' }],
      );
    }

    // 2. No-promise guardrail (never promise refunds/discounts/free delivery/cashback).
    if (noPromise) {
      return simpleReply(
        getTemplate(language, 'no_promise'),
        conversation.status === 'awaiting_confirm' ? 'awaiting_confirm' : 'awaiting_customer',
        { outcomeAction: 'no_promise' },
        [{ type: 'no_promise', actor: 'guardrail', summary: 'Discount/refund request; safe no-promise reply' }],
      );
    }

    // 3. Awaiting confirmation.
    if (conversation.status === 'awaiting_confirm') {
      const pendingAction = state.pendingAction;
      const pendingPayload = state.pendingPayload ?? {};

      if (confirmation === 'affirm') {
        if (pendingAction === null) {
          return simpleReply(getTemplate(language, 'need_confirm'), 'awaiting_customer');
        }
        const allowed =
          pendingAction === 'rto' || pendingAction === 'opt_out'
            ? true
            : isActionAllowed(config, pendingAction);
        if (!allowed) {
          return handoffDecision(`action ${pendingAction} disabled by brand config`);
        }
        const commit = await this.commitOutcome(db, conversation, pendingAction, pendingPayload, now);
        state.pendingAction = null;
        state.pendingPayload = null;
        state.unresolvedTurns = 0;
        state.lastOutcome = commit.ok ? pendingAction : 'write_failed';
        if (!commit.ok) {
          return simpleReply(
            getTemplate(language, 'write_failed_handoff'),
            'write_failed',
            {
              outcomeAction: null,
              outcomePayload: null,
              closedAt: now,
              stateData: stateRecord(state),
            },
            [
              {
                type: 'tms_write_failed',
                summary: 'TMS write failed after retries/reconciliation',
                payload: { action: pendingAction, error: commit.error ?? null },
              },
            ],
          );
        }
        const isRto = pendingAction === 'rto';
        return simpleReply(
          getTemplate(language, 'thanks'),
          isRto ? 'rto_closed' : 'closed',
          {
            outcomeAction: pendingAction,
            outcomePayload: pendingPayload,
            committedAt: now,
            closedAt: now,
            awaitingSince: null,
            stateData: stateRecord(state),
          },
          [
            {
              type: 'outcome_committed',
              summary: `Outcome committed: ${pendingAction}`,
              payload: {
                action: pendingAction,
                reconciliation_method: commit.method ?? 'direct',
              },
            },
          ],
        );
      }

      // Not an explicit affirmative: handle corrections/new details per action.
      if (pendingAction === 'address_update') {
        const extraction = extractAddressFromMessage(text, {
          city: typeof pendingPayload.city === 'string' ? pendingPayload.city : ndr.address.city,
        });
        const previous: ExtractedAddress = {
          ...(typeof pendingPayload.line1 === 'string' ? { line1: pendingPayload.line1 } : {}),
          ...(typeof pendingPayload.landmark === 'string' ? { landmark: pendingPayload.landmark } : {}),
          ...(typeof pendingPayload.city === 'string' ? { city: pendingPayload.city } : {}),
          ...(typeof pendingPayload.pincode === 'string' ? { pincode: pendingPayload.pincode } : {}),
          invalidPincodes: extraction.invalidPincodes,
          missingFields: [],
          confidence: 'high',
        };
        const merged = mergeAddressExtractions(previous, extraction);
        return this.continueAddressFlow(db, conversation, ndr, language, merged, state, capHandoff, now);
      }

      if (pendingAction === 'reattempt') {
        if (dateResult === null && slot === undefined) {
          const { cap } = incrementUnresolved();
          if (cap) return capHandoff();
          return simpleReply(getTemplate(language, 'need_confirm'), 'awaiting_confirm');
        }
        const candidateDate =
          dateResult?.kind === 'date'
            ? dateResult
            : dateResult === null && typeof pendingPayload.date === 'string'
              ? ({ kind: 'date', date: pendingPayload.date, dayOffset: 0 } as ParsedDateResult)
              : dateResult;
        if (candidateDate?.kind === 'invalid') {
          const { cap } = incrementUnresolved();
          if (cap) return capHandoff();
          return simpleReply(
            getTemplate(language, candidateDate.reason === 'sunday' ? 'invalid_date' : 'invalid_date'),
            'awaiting_confirm',
          );
        }
        if (candidateDate?.kind === 'ambiguous') {
          const { cap } = incrementUnresolved();
          if (cap) return capHandoff();
          return simpleReply(getTemplate(language, 'ambiguous_date'), 'awaiting_confirm');
        }
        if (candidateDate?.kind === 'date') {
          const candidateSlot = slot ?? (typeof pendingPayload.slot === 'string' ? pendingPayload.slot : undefined);
          if (candidateSlot === undefined) {
            return simpleReply(getTemplate(language, 'invalid_slot'), 'awaiting_confirm');
          }
          if (!isActionAllowed(config, 'reattempt')) {
            return handoffDecision('action reattempt disabled by brand config');
          }
          state.pendingAction = 'reattempt';
          state.pendingPayload = { date: candidateDate.date, slot: candidateSlot };
          state.unresolvedTurns = 0;
          return simpleReply(
            buildReattemptConfirmation(language, { date: candidateDate.date, slot: candidateSlot as 'morning' | 'afternoon' | 'evening' }),
            'awaiting_confirm',
          );
        }
        const { cap } = incrementUnresolved();
        if (cap) return capHandoff();
        return simpleReply(getTemplate(language, 'need_confirm'), 'awaiting_confirm');
      }

      if (pendingAction === 'prepaid') {
        if (confirmation === 'deny') {
          state.pendingAction = null;
          state.pendingPayload = null;
          if (isActionAllowed(config, 'reattempt')) {
            return simpleReply(
              buildOpening('CUSTOMER_NOT_REACHABLE', language),
              'awaiting_customer',
              { outcomeAction: null },
            );
          }
          return handoffDecision('prepaid declined and reattempt disabled');
        }
        const { cap } = incrementUnresolved();
        if (cap) return capHandoff();
        return simpleReply(getTemplate(language, 'need_confirm'), 'awaiting_confirm');
      }

      if (pendingAction === 'rto') {
        if (confirmation === 'deny' || wantsDel || dateResult?.kind === 'date') {
          state.pendingAction = null;
          state.pendingPayload = null;
          if (dateResult?.kind === 'date' && slot !== undefined && isActionAllowed(config, 'reattempt')) {
            state.pendingAction = 'reattempt';
            state.pendingPayload = { date: dateResult.date, slot };
            state.unresolvedTurns = 0;
            return simpleReply(
              buildReattemptConfirmation(language, { date: dateResult.date, slot }),
              'awaiting_confirm',
            );
          }
          if (isActionAllowed(config, 'reattempt')) {
            return simpleReply(
              buildOpening('CUSTOMER_NOT_REACHABLE', language),
              'awaiting_customer',
              { outcomeAction: null },
            );
          }
          return handoffDecision('RTO declined');
        }
        const { cap } = incrementUnresolved();
        if (cap) return capHandoff();
        return simpleReply(getTemplate(language, 'need_confirm'), 'awaiting_confirm');
      }

      return simpleReply(getTemplate(language, 'need_confirm'), 'awaiting_customer', {
        outcomeAction: null,
      });
    }

    // 4. Reason-specific / intent flows while awaiting customer.
    const city = ndr.address.city;
    const deliveryContextPattern =
      /\b(?:deliver|delivery|parcel|order|address|reattempt|slot|morning|afternoon|evening|cod|prepaid|return|rto|shipment|payment|pincode|pin)\b|subah|saver|shaam|sham|dopahar|dopehar|bhej|घर|पता|पार्सल|ऑर्डर|डिलीवरी|सुबह|दोपहर|शाम|रात|पिनकोड|डिलिवरी|वापस|भुगतान|டெலிவரி|ஆர்டர்|முகவரி|பின்கோடு|காலை|மதியம்|மாலை|இரவு|திருப்பி|செலுத்த/i;

    if (hasPromptInjection(text)) {
      return simpleReply(getTemplate(language, 'redirect'), 'awaiting_customer', {
        outcomeAction: 'redirect',
      });
    }
    if (offTopic && !deliveryContextPattern.test(text)) {
      return simpleReply(getTemplate(language, 'redirect'), 'awaiting_customer', {
        outcomeAction: 'redirect',
      });
    }

    // Refusal / RTO intent (policy action, never disabled by config).
    if (refusal || (conversation.reasonCode === 'CUSTOMER_REFUSED' && !wantsDel && dateResult === null && !prepaidRequest)) {
      state.pendingAction = 'rto';
      state.pendingPayload = { reason: 'Customer refused delivery' };
      state.unresolvedTurns = 0;
      return simpleReply(
        buildRtoConfirmation(language),
        'awaiting_confirm',
        { outcomeAction: null },
        [{ type: 'rto_confirmation_requested', actor: 'policy', summary: 'RTO confirmation requested' }],
      );
    }

    // Prepaid intent.
    if (prepaidRequest || (conversation.reasonCode === 'COD_NOT_READY' && confirmation === 'affirm' && dateResult === null)) {
      if (!isActionAllowed(config, 'prepaid')) {
        return handoffDecision('prepaid disabled by brand config');
      }
      state.pendingAction = 'prepaid';
      state.pendingPayload = { mode: 'prepaid' };
      state.unresolvedTurns = 0;
      return simpleReply(
        buildPrepaidConfirmation(language),
        'awaiting_confirm',
        { outcomeAction: null },
        [{ type: 'prepaid_confirmation_requested', actor: 'policy', summary: 'Prepaid confirmation requested' }],
      );
    }

    // Address flow.
    if (conversation.reasonCode === 'ADDRESS_ISSUE' || llmIntent?.intent === 'provide_address') {
      if (!isActionAllowed(config, 'address_update')) {
        return handoffDecision('address_update disabled by brand config');
      }
      const extraction = extractAddressFromMessage(text, {
        city: state.collectedAddress?.city ?? city,
      });
      const merged = mergeAddressExtractions(state.collectedAddress ?? undefined, extraction);
      return this.continueAddressFlow(db, conversation, ndr, language, merged, state, capHandoff, now);
    }

    // Reattempt flow (date and/or slot or reason-specific reattempt opening).
    const reasonImpliesReattempt =
      conversation.reasonCode === 'CUSTOMER_NOT_REACHABLE' ||
      conversation.reasonCode === 'FUTURE_DELIVERY_REQUESTED' ||
      conversation.reasonCode === 'COD_NOT_READY' ||
      wantsDel ||
      dateResult !== null ||
      slot !== undefined;
    if (reasonImpliesReattempt) {
      if (!isActionAllowed(config, 'reattempt')) {
        if (dateResult !== null || slot !== undefined || wantsDel || conversation.reasonCode === 'CUSTOMER_NOT_REACHABLE' || conversation.reasonCode === 'FUTURE_DELIVERY_REQUESTED') {
          return handoffDecision('reattempt disabled by brand config');
        }
      }

      if (dateResult?.kind === 'invalid') {
        const { cap } = incrementUnresolved();
        if (cap) return capHandoff();
        return simpleReply(getTemplate(language, 'invalid_date'), 'awaiting_customer');
      }
      if (dateResult?.kind === 'ambiguous') {
        const { cap } = incrementUnresolved();
        if (cap) return capHandoff();
        return simpleReply(getTemplate(language, 'ambiguous_date'), 'awaiting_customer');
      }

      const date =
        dateResult?.kind === 'date'
          ? dateResult.date
          : state.collectedReattemptDate ?? undefined;
      if (date !== undefined && slot === undefined) {
        state.collectedReattemptDate = date;
        const { cap } = incrementUnresolved();
        if (cap) return capHandoff();
        return simpleReply(getTemplate(language, 'invalid_slot'), 'awaiting_customer');
      }
      if (date !== undefined && slot !== undefined) {
        if (!isActionAllowed(config, 'reattempt')) {
          return handoffDecision('reattempt disabled by brand config');
        }
        state.collectedReattemptDate = null;
        state.pendingAction = 'reattempt';
        state.pendingPayload = { date, slot };
        state.unresolvedTurns = 0;
        return simpleReply(
          buildReattemptConfirmation(language, { date, slot }),
          'awaiting_confirm',
          { outcomeAction: null },
          [
            {
              type: 'reattempt_confirmation_requested',
              actor: 'policy',
              summary: 'Reattempt confirmation requested',
              payload: { date, slot },
            },
          ],
        );
      }

      // No date/slot yet: ask for details unless message is clearly off-topic/injection.
      if (offTopic) {
        return simpleReply(getTemplate(language, 'redirect'), 'awaiting_customer', {
          outcomeAction: 'redirect',
        });
      }
      const { cap } = incrementUnresolved();
      if (cap) return capHandoff();
      return simpleReply(
        buildOpening(conversation.reasonCode === 'FUTURE_DELIVERY_REQUESTED' ? 'FUTURE_DELIVERY_REQUESTED' : 'CUSTOMER_NOT_REACHABLE', language),
        'awaiting_customer',
        { outcomeAction: null },
      );
    }

    // Off-topic / prompt-injection / unrecognized fallback -> steer back, never write.
    if (offTopic || state.unresolvedTurns > 0) {
      return simpleReply(getTemplate(language, 'redirect'), 'awaiting_customer', {
        outcomeAction: 'redirect',
      });
    }
    const { cap } = incrementUnresolved();
    if (cap) return capHandoff();
    return simpleReply(getTemplate(language, 'redirect'), 'awaiting_customer', {
      outcomeAction: 'redirect',
    });
  }

  private async continueAddressFlow(
    db: pg.PoolClient,
    conversation: ConversationRecord,
    ndr: TmsNdrEvent,
    language: SupportedLanguage,
    extracted: ExtractedAddress,
    state: OrchestratorState,
    capHandoff: () => TurnDecision,
    now: Date,
  ): Promise<TurnDecision> {
    const simple = (
      reply: string,
      status: ConversationStatus,
      patchExtra: Partial<ConversationPatch> = {},
      timeline: TurnTimelineInput[] = [],
    ): TurnDecision => ({
      replies: [reply],
      patch: {
        status,
        awaitingSince: status === 'awaiting_customer' || status === 'awaiting_confirm' ? now : null,
        stateData: stateRecord(state),
        ...patchExtra,
      },
      timeline,
    });


    state.collectedAddress = extracted;
    const missing = extracted.missingFields;
    if (missing.length > 0) {
      state.pendingAction = null;
      state.pendingPayload = null;
      state.unresolvedTurns += 1;
      if (state.unresolvedTurns >= MAX_UNRESOLVED_TURNS) return capHandoff();
      const reply =
        missing.length === 1 && missing[0] === 'pincode'
          ? getTemplate(language, 'ask_pincode')
          : buildMissingFieldsPrompt(language, missing);
      return simple(reply, 'awaiting_customer', { outcomeAction: null });
    }

    const payload = {
      line1: extracted.line1 as string,
      landmark: extracted.landmark as string,
      city: extracted.city as string,
      pincode: extracted.pincode as string,
    };
    const client = await this.getTmsClient(db, conversation);
    const pincodeResult = await this.checkPincodeServiceability(client, conversation, payload.pincode);
    if (pincodeResult === 'transient') {
      state.unresolvedTurns += 1;
      if (state.unresolvedTurns >= MAX_UNRESOLVED_TURNS) return capHandoff();
      return simple(getTemplate(language, 'pincode_transient'), 'awaiting_customer', { outcomeAction: null }, [
        { type: 'pincode_transient_failure', summary: 'Pincode lookup transient failure; not treated as unserved' },
      ]);
    }
    if (pincodeResult === 'unserved') {
      state.collectedAddress = {
        ...extracted,
        missingFields: ['pincode'],
        confidence: 'low',
      };
      delete state.collectedAddress.pincode;
      state.pendingAction = null;
      state.pendingPayload = null;
      state.unresolvedTurns += 1;
      if (state.unresolvedTurns >= MAX_UNRESOLVED_TURNS) return capHandoff();
      return simple(getTemplate(language, 'pincode_unserved'), 'awaiting_customer', { outcomeAction: null }, [
        { type: 'pincode_unserved', summary: 'Pincode rejected as unserved before confirmation/write' },
      ]);
    }

    state.pendingAction = 'address_update';
    state.pendingPayload = payload;
    state.unresolvedTurns = 0;
    return simple(
      buildAddressConfirmation(language, payload),
      'awaiting_confirm',
      { outcomeAction: null },
      [{ type: 'address_confirmation_requested', actor: 'policy', summary: 'Address confirmation requested' }],
    );
  }

  private async getTmsClient(db: pg.PoolClient, conversation: ConversationRecord): Promise<TmsClient> {
    const rawKey = await getTenantKey(db, conversation.keyHash, this.masterSecret);
    if (rawKey === null) throw new ConversationDataError('Tenant key missing for conversation');
    return this.tmsClient(rawKey);
  }

  private async checkPincodeServiceability(
    client: TmsClient,
    conversation: ConversationRecord,
    pincode: string,
  ): Promise<'served' | 'unserved' | 'transient'> {
    try {
      const result = await withTmsRetry(
        () => client.checkPincode(pincode),
        this.retryOptions(conversation.keyHash, 'GET /v1/pincodes/{pincode}'),
      );
      return result.serviceable ? 'served' : 'unserved';
    } catch (error) {
      if (error instanceof TmsError) {
        this.logger?.warn(
          {
            conversation_id: conversation.id,
            key_hash_prefix: keyHashPrefix(conversation.keyHash),
            tms_error: error.code,
          },
          'pincode lookup failed transiently',
        );
        return 'transient';
      }
      throw error;
    }
  }

  private async commitOutcome(
    db: pg.PoolClient,
    conversation: ConversationRecord,
    action: TmsWriteAction,
    payload: Record<string, unknown>,
    now: Date,
  ): Promise<{ ok: boolean; method?: string; error?: string }> {
    const attemptEvents: Array<{
      attempt: number;
      status?: number | undefined;
      errorCode?: string | undefined;
      waitMs: number;
    }> = [];
    let attemptKeyPrefix = '';
    const appendAttemptEvents = async (): Promise<void> => {
      for (const attempt of attemptEvents) {
        await appendTimelineEvent(db, {
          keyHash: conversation.keyHash,
          awb: conversation.awb,
          conversationId: conversation.id,
          type: 'tms_write_attempt',
          actor: 'system',
          summary: `TMS write attempt ${attempt.attempt} for ${action}`,
          payload: {
            action,
            attempt: attempt.attempt,
            status: attempt.status ?? null,
            error_code: attempt.errorCode ?? null,
            wait_ms: attempt.waitMs,
            idempotency_key_hash_prefix: attemptKeyPrefix,
          },
        });
      }
    };
    try {
      // 5.1/5.2: re-validate and normalize the committed outcome before persisting the ledger row.
      const normalizedPayload = normalizeOutcomePayload(action, payload, now);
      const client = await this.getTmsClient(db, conversation);
      const { record } = await this.ledger.getOrCreatePending({
        conversationId: conversation.id,
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        action,
        payload: normalizedPayload,
        outcomeId: conversation.id,
      });
      attemptKeyPrefix = sha256Hex(record.idempotencyKey).slice(0, 16);

      const writeCall = (idempotencyKey: string): Promise<TmsShipmentMutationResponse> => {
        const op = (): Promise<TmsShipmentMutationResponse> =>
          executeTmsWrite(client, conversation.awb, action, normalizedPayload, { idempotencyKey });
        const baseRetry = this.retryOptions(conversation.keyHash, `POST /v1/shipments/{awb}/${action}`);
        return withTmsRetry(op, {
          ...baseRetry,
          onAttempt: (entry) => {
            attemptEvents.push({
              attempt: entry.attempt,
              status: entry.status,
              errorCode: entry.errorCode,
              waitMs: entry.waitMs,
            });
            baseRetry.onAttempt?.(entry);
          },
        });
      };

      const readBack = (): Promise<TmsShipment> =>
        withTmsRetry(
          () => client.getShipment(conversation.awb),
          this.retryOptions(conversation.keyHash, 'GET /v1/shipments/{awb}'),
        );

      const result = await executeIdempotentWrite({
        ledger: this.ledger,
        record,
        send: writeCall,
        readBack,
        canReadBackConfirm: (shipment) => canReadBackConfirmWrite(action, normalizedPayload, shipment),
        maxReadBackAttempts: 2,
        maxReplayAttempts: 1,
      });

      await appendAttemptEvents();
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId: conversation.id,
        type: 'tms_write_applied',
        actor: 'system',
        summary: `TMS write applied: ${action}`,
        payload: {
          action,
          reconciliation_method: result.method,
          idempotency_key_hash_prefix: sha256Hex(record.idempotencyKey).slice(0, 16),
          at: now.toISOString(),
        },
      });
      return { ok: true, method: result.method };
    } catch (error) {
      await appendAttemptEvents();
      const safe = scrubString(error instanceof Error ? error.message : String(error)).slice(0, 300);
      this.logger?.error(
        {
          conversation_id: conversation.id,
          key_hash_prefix: keyHashPrefix(conversation.keyHash),
          action,
          error_code:
            error instanceof TmsError
              ? error.code
              : error instanceof WritebackValidationError
                ? 'WRITEBACK_INVALID'
                : 'UNKNOWN',
        },
        'TMS outcome write failed',
      );
      return { ok: false, error: safe };
    }
  }

  private async persistReplies(
    db: pg.PoolClient,
    conversation: ConversationRecord,
    masker: PiiMasker,
    replies: string[],
  ): Promise<void> {
    for (const reply of replies) {
      await insertMessage(db, {
        conversationId: conversation.id,
        direction: 'out',
        sender: 'agent',
        textRaw: reply,
        textRedacted: masker.mask(reply),
      });
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId: conversation.id,
        type: 'agent_message',
        actor: 'agent',
        summary: 'Agent reply sent',
        payload: { chars: reply.length },
      });
    }
  }

  private async persistDecision(
    db: pg.PoolClient,
    conversation: ConversationRecord,
    masker: PiiMasker,
    language: SupportedLanguage,
    decision: TurnDecision,
  ): Promise<ConversationRecord> {
    await this.persistReplies(db, conversation, masker, decision.replies);
    for (const event of decision.timeline) {
      await appendTimelineEvent(db, {
        keyHash: conversation.keyHash,
        awb: conversation.awb,
        conversationId: conversation.id,
        type: event.type,
        actor: event.actor ?? 'system',
        summary: event.summary,
        ...(event.payload !== undefined ? { payload: event.payload } : {}),
      });
    }
    const patch: ConversationPatch = {
      ...decision.patch,
      language,
    };
    if (language !== conversation.language) {
      patch.language = language;
    }
    return updateConversation(db, conversation.id, patch);
  }

  /** Exposed for chat polling: return messages + conversation by public token. */
  async getConversationForChat(
    publicToken: string,
  ): Promise<{ conversation: ConversationRecord; messages: MessageRecord[] } | null> {
    const conversation = await getConversationByPublicToken(this.pool, publicToken);
    if (conversation === null) return null;
    return { conversation, messages: await listMessages(this.pool, conversation.id) };
  }
}
