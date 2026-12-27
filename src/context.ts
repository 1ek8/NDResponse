import type pg from 'pg';
import type { Logger } from 'pino';
import { ConversationOrchestrator } from './agent/orchestrator.js';
import type { AppConfig } from './config/env.js';
import { createPool } from './db/client.js';
import { insertLlmCall } from './db/repositories.js';
import { sha256Hex } from './tms/canonical.js';
import type { TmsFetch } from './tms/types.js';
import { TmsRateLimiter } from './tms/limiter.js';
import { LlmGateway } from './llm/gateway.js';
import { createLlmProviderFromConfig } from './llm/factory.js';
import { WindowRateLimiter } from './lib/windowRateLimiter.js';

export interface AppContextOptions {
  config: AppConfig;
  logger: Logger;
  pool?: pg.Pool;
  orchestrator?: ConversationOrchestrator;
  llmGateway?: LlmGateway;
  limiter?: TmsRateLimiter;
  tmsFetch?: TmsFetch;
  clock?: () => Date;
}

export interface AppContext {
  config: AppConfig;
  logger: Logger;
  pool: pg.Pool;
  ownsPool: boolean;
  clock: () => Date;
  llmGateway: LlmGateway | undefined;
  orchestrator: ConversationOrchestrator;
  limiter: TmsRateLimiter;
  hookRateLimiter: WindowRateLimiter;
  chatSendRateLimiter: WindowRateLimiter;
  chatReadRateLimiter: WindowRateLimiter;
  loginRateLimiter: WindowRateLimiter;
}

export function createAppContext(options: AppContextOptions): AppContext {
  const { config, logger } = options;
  const clock = options.clock ?? (() => new Date());
  const pool = options.pool ?? createPool(config.DATABASE_URL, { max: 10 });
  const ownsPool = options.pool === undefined;

  let llmGateway = options.llmGateway;
  if (llmGateway === undefined) {
    const provider = createLlmProviderFromConfig(config);
    llmGateway = new LlmGateway({
      provider,
      spendCapInr: config.LLM_SPEND_CAP_INR,
      now: clock,
      onTrace: async (trace) => {
        let keyHash = sha256Hex('ndresponse:system');
        if (trace.conversationId !== undefined) {
          const result = await pool.query<{ key_hash: string }>(
            'SELECT key_hash FROM conversations WHERE id = $1',
            [trace.conversationId],
          );
          keyHash = result.rows[0]?.key_hash ?? keyHash;
        }
        await insertLlmCall(pool, keyHash, trace);
      },
    });
  }

  const limiter =
    options.limiter ??
    new TmsRateLimiter({
      limitPerMinute: 30,
      pollBudgetPerMinute: config.POLL_BUDGET_RPM,
    });
  const orchestrator =
    options.orchestrator ??
    new ConversationOrchestrator({
      pool,
      config,
      llmGateway,
      limiter,
      ...(options.tmsFetch !== undefined ? { tmsFetch: options.tmsFetch } : {}),
      clock,
      logger,
    });

  return {
    config,
    logger,
    pool,
    ownsPool,
    clock,
    llmGateway,
    orchestrator,
    limiter,
    hookRateLimiter: new WindowRateLimiter(config.HOOK_RATE_LIMIT_PER_MIN, 60_000),
    chatSendRateLimiter: new WindowRateLimiter(30, 60_000),
    chatReadRateLimiter: new WindowRateLimiter(180, 60_000),
    loginRateLimiter: new WindowRateLimiter(5, 60_000),
  };
}
