import type pg from 'pg';
import type { Logger } from 'pino';
import { ConversationCapacityError, type ConversationOrchestrator } from '../agent/orchestrator.js';
import type { AppConfig } from '../config/env.js';
import {
  appendTimelineEvent,
  hashTenantKey,
  isOptedOut,
  keyHashPrefix,
  upsertNdrCache,
} from '../db/repositories.js';
import {
  TmsClient,
  TmsError,
  iterateNdrEvents,
  withTmsRetry,
  type TmsFetch,
  type TmsNdrListResponse,
  type TmsRateLimiter,
} from '../tms/index.js';
import type { ListNdrParams, TmsRequestOptions } from '../tms/types.js';
import { createInviteAdapter, type InviteAdapter } from './invites.js';

export interface PollerOptions {
  pool: pg.Pool;
  config: Pick<
    AppConfig,
    | 'TMS_BASE_URL'
    | 'APP_BASE_URL'
    | 'AUTO_START_NDRS'
    | 'INVITE_CHANNEL'
    | 'POLL_BUDGET_RPM'
    | 'MAX_ACTIVE_CONVERSATIONS_PER_KEY'
  >;
  orchestrator: ConversationOrchestrator;
  limiter: TmsRateLimiter;
  rawTmsKey?: string | undefined;
  tmsFetch?: TmsFetch | undefined;
  clock?: () => Date;
  logger?: Logger;
  inviteAdapter?: InviteAdapter;
  maxPages?: number;
  signal?: AbortSignal | undefined;
}

export interface PollResult {
  fetched: number;
  cached: number;
  started: number;
  skippedExisting: number;
  skippedOptOut: number;
  capacityReached: boolean;
  errorCode: string | null;
}

function emptyResult(): PollResult {
  return {
    fetched: 0,
    cached: 0,
    started: 0,
    skippedExisting: 0,
    skippedOptOut: 0,
    capacityReached: false,
    errorCode: null,
  };
}

/**
 * One poll pass over the tenant's open NDR feed:
 * - paginated `GET /v1/ndr?status=open` using the poll-priority limiter budget
 * - every NDR is cached for metrics
 * - when AUTO_START_NDRS is enabled, opted-out phones/AWBs are skipped, conversations are
 *   started through the same orchestrator, and the mock invite adapter sends the chat link
 * - repeat polls are deduped by DB state (ndr_cache, opt_outs, active/unique conversation)
 */
export async function pollNdrEventsOnce(options: PollerOptions): Promise<PollResult> {
  const result = emptyResult();
  const rawKey = options.rawTmsKey;
  if (rawKey === undefined || rawKey.trim().length === 0) return result;
  const keyHash = hashTenantKey(rawKey);
  const clock = options.clock ?? (() => new Date());
  const client = new TmsClient({
    baseUrl: options.config.TMS_BASE_URL,
    apiKey: rawKey,
    ...(options.tmsFetch !== undefined ? { fetchImpl: options.tmsFetch } : {}),
  });
  const inviteAdapter = options.inviteAdapter ?? createInviteAdapter(options.config.INVITE_CHANNEL, options.logger);

  const source = {
    listNdrEvents: (params?: ListNdrParams, requestOptions?: TmsRequestOptions): Promise<TmsNdrListResponse> =>
      withTmsRetry(() => client.listNdrEvents(params, requestOptions), {
        limiter: options.limiter,
        keyHash,
        priority: 'poll',
        maxAttempts: 3,
        baseDelayMs: 250,
        maxDelayMs: 3000,
        maxTotalWaitMs: 15_000,
        operation: 'GET /v1/ndr (poll)',
        ...(requestOptions?.signal !== undefined
          ? { signal: requestOptions.signal }
          : options.signal !== undefined
            ? { signal: options.signal }
            : {}),
      }),
  };

  try {
    for await (const ndr of iterateNdrEvents(source, {
      status: 'open',
      perPage: 50,
      ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })) {
      result.fetched += 1;
      await upsertNdrCache(options.pool, keyHash, ndr);
      result.cached += 1;

      if (!options.config.AUTO_START_NDRS) continue;
      if (result.capacityReached) continue;

      const optedOut = await isOptedOut(options.pool, {
        keyHash,
        awb: ndr.awb,
        phone: ndr.customer.phone,
      });
      if (optedOut) {
        result.skippedOptOut += 1;
        continue;
      }

      try {
        const started = await options.orchestrator.startConversationWithNdr({
          rawTmsKey: rawKey,
          ndr,
          startedVia: 'poller',
          inviteChannel: options.config.INVITE_CHANNEL,
        });
        if (!started.created) {
          result.skippedExisting += 1;
          continue;
        }
        const invite = await inviteAdapter.send({
          channel: inviteAdapter.channel,
          conversationId: started.conversationId,
          publicToken: started.conversation.publicToken,
          brand: started.conversation.brand,
          language: started.conversation.language,
          appBaseUrl: options.config.APP_BASE_URL,
        });
        await appendTimelineEvent(options.pool, {
          keyHash,
          awb: ndr.awb,
          conversationId: started.conversationId,
          type: 'invite_sent',
          actor: 'system',
          summary: `Chat invite sent via ${invite.channel}`,
          payload: {
            channel: invite.channel,
            mock_message_id: invite.messageId,
            invite_sent_at: clock().toISOString(),
          },
        });
        result.started += 1;
      } catch (error) {
        if (error instanceof ConversationCapacityError) {
          result.capacityReached = true;
          options.logger?.warn(
            { key_hash_prefix: keyHashPrefix(keyHash) },
            'poller paused auto-start: active conversation limit reached',
          );
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof TmsError) {
      result.errorCode = error.code;
      options.logger?.warn(
        { key_hash_prefix: keyHashPrefix(keyHash), tms_error: error.code },
        'poller pass failed',
      );
    } else {
      throw error;
    }
  }

  await options.pool.query(
    `INSERT INTO poller_state (key_hash, last_polled_at, last_ndr_count, last_error, updated_at)
     VALUES ($1, $2, $3, $4, $2)
     ON CONFLICT (key_hash) DO UPDATE SET
       last_polled_at = EXCLUDED.last_polled_at,
       last_ndr_count = EXCLUDED.last_ndr_count,
       last_error = EXCLUDED.last_error,
       updated_at = EXCLUDED.updated_at`,
    [keyHash, clock(), result.fetched, result.errorCode],
  );

  options.logger?.info(
    {
      key_hash_prefix: keyHashPrefix(keyHash),
      fetched: result.fetched,
      started: result.started,
      skipped_existing: result.skippedExisting,
      skipped_opt_out: result.skippedOptOut,
      error_code: result.errorCode,
    },
    'poller pass completed',
  );

  return result;
}

export interface NdrPollerOptions extends PollerOptions {
  intervalMs?: number;
}

/** Background poller loop with non-overlapping runs and graceful stop. */
export class NdrPoller {
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private running = false;
  private readonly abort = new AbortController();

  constructor(private readonly options: NdrPollerOptions) {
    this.intervalMs = options.intervalMs ?? 60_000;
  }

  start(): void {
    if (this.stopped || this.timer !== undefined || this.running) return;
    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  async runOnce(): Promise<PollResult> {
    return pollNdrEventsOnce(this.options);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    this.running = true;
    try {
      await pollNdrEventsOnce({ ...this.options, signal: this.abort.signal });
    } catch (error) {
      this.options.logger?.error(
        { err: { name: error instanceof Error ? error.name : 'Unknown' } },
        'poller pass threw',
      );
    } finally {
      this.running = false;
    }
    if (!this.stopped) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.tick();
      }, this.intervalMs);
    }
  }
}
