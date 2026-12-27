import type pg from 'pg';
import type { Logger } from 'pino';
import { processDueReminders, type ReminderResult } from '../agent/reminders.js';
import type { AppConfig } from '../config/env.js';

export interface ReminderSchedulerOptions {
  pool: pg.Pool;
  config: Pick<AppConfig, 'REMINDER_DELAY_SECONDS' | 'NO_REPLY_HANDOFF_SECONDS'>;
  clock?: () => Date;
  logger?: Logger;
  intervalMs?: number;
  /** Optional hook used by tests to observe each run. */
  onRun?: (result: ReminderResult) => void;
}

/**
 * Background reminder/handoff loop. Each tick calls the DB-claimed processor so
 * overlapping ticks, restarts and multiple callers never send a reminder twice.
 */
export class ReminderScheduler {
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private running = false;

  constructor(private readonly options: ReminderSchedulerOptions) {
    this.intervalMs = options.intervalMs ?? 15_000;
  }

  start(): void {
    if (this.stopped || this.timer !== undefined || this.running) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, 0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  async runOnce(): Promise<ReminderResult> {
    const result = await processDueReminders({
      pool: this.options.pool,
      config: this.options.config,
      ...(this.options.clock !== undefined ? { clock: this.options.clock } : {}),
      ...(this.options.logger !== undefined ? { logger: this.options.logger } : {}),
    });
    this.options.onRun?.(result);
    return result;
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (error) {
      this.options.logger?.error(
        { err: { name: error instanceof Error ? error.name : 'Unknown' } },
        'reminder scheduler tick failed',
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
