import type pg from 'pg';
import type { Logger } from 'pino';
import type { ConversationOrchestrator } from '../agent/orchestrator.js';
import type { AppConfig } from '../config/env.js';
import type { TmsFetch } from '../tms/types.js';
import type { TmsRateLimiter } from '../tms/limiter.js';
import { createInviteAdapter, type InviteAdapter } from './invites.js';
import { NdrPoller } from './poller.js';
import { ReminderScheduler } from './scheduler.js';

export interface StartWorkersOptions {
  pool: pg.Pool;
  config: AppConfig;
  orchestrator: ConversationOrchestrator;
  limiter: TmsRateLimiter;
  logger: Logger;
  tmsFetch?: TmsFetch | undefined;
  clock?: () => Date;
  inviteAdapter?: InviteAdapter;
  pollerIntervalMs?: number;
  schedulerIntervalMs?: number;
}

export interface WorkerHandle {
  scheduler: ReminderScheduler;
  poller: NdrPoller | null;
  stop: () => Promise<void>;
}

/**
 * Starts the in-process background worker for the single replica deployment:
 * - reminder/no-reply scheduler (always)
 * - TMS poller for the demo tenant when TMS_DEMO_KEY is configured
 */
export function startWorkers(options: StartWorkersOptions): WorkerHandle {
  const { config, logger } = options;
  const clock = options.clock ?? (() => new Date());

  const scheduler = new ReminderScheduler({
    pool: options.pool,
    config,
    clock,
    logger,
    ...(options.schedulerIntervalMs !== undefined ? { intervalMs: options.schedulerIntervalMs } : {}),
  });
  scheduler.start();

  let poller: NdrPoller | null = null;
  const rawTmsKey = config.TMS_DEMO_KEY;
  if (rawTmsKey !== undefined && rawTmsKey.trim().length > 0) {
    // Only construct the invite adapter when a poller can actually auto-start; this keeps
    // startup loud for unsupported channels instead of failing silently in the background.
    const inviteAdapter =
      options.inviteAdapter ??
      (config.AUTO_START_NDRS ? createInviteAdapter(config.INVITE_CHANNEL, logger) : undefined);
    poller = new NdrPoller({
      pool: options.pool,
      config,
      orchestrator: options.orchestrator,
      limiter: options.limiter,
      rawTmsKey,
      ...(options.tmsFetch !== undefined ? { tmsFetch: options.tmsFetch } : {}),
      clock,
      logger,
      ...(inviteAdapter !== undefined ? { inviteAdapter } : {}),
      ...(options.pollerIntervalMs !== undefined
        ? { intervalMs: options.pollerIntervalMs }
        : { intervalMs: config.POLL_INTERVAL_SECONDS * 1000 }),
    });
    poller.start();
    logger.info(
      {
        poll_interval_seconds: config.POLL_INTERVAL_SECONDS,
        auto_start_ndrs: config.AUTO_START_NDRS,
        invite_channel: config.INVITE_CHANNEL,
      },
      'TMS poller started',
    );
  } else {
    logger.info({}, 'TMS poller idle: TMS_DEMO_KEY is not configured');
  }

  let stopped = false;
  return {
    scheduler,
    poller,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      scheduler.stop();
      if (poller !== null) await poller.stop();
    },
  };
}
