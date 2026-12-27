import { TmsAbortError, TmsConfigurationError, TmsValidationError } from './errors.js';

export type TmsRequestPriority = 'high' | 'poll';

export interface TmsRateLimiterOptions {
  /** Hard per-key limit, capped at the TMS sandbox limit of 30 requests/minute. */
  limitPerMinute?: number;
  /** Maximum requests/minute the background poller may consume for a key. */
  pollBudgetPerMinute?: number;
  /** Tokens kept available for high-priority write/hook traffic when polling. */
  highPriorityReserve?: number;
}

export interface AcquireOptions {
  priority?: TmsRequestPriority;
  signal?: AbortSignal;
}

interface Waiter {
  priority: TmsRequestPriority;
  resolve: () => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  active: boolean;
}

interface KeyState {
  tokens: number;
  lastRefillAt: number;
  pollTokens: number;
  pollLastRefillAt: number;
  highWaiters: Waiter[];
  pollWaiters: Waiter[];
  timer: ReturnType<typeof setTimeout> | undefined;
}

const WINDOW_MS = 60_000;
const DEFAULT_LIMIT_PER_MINUTE = 30;
const DEFAULT_POLL_BUDGET_PER_MINUTE = 12;
const DEFAULT_HIGH_PRIORITY_RESERVE = 6;

/**
 * In-memory per-key token-bucket limiter.
 *
 * High-priority requests (writes and eval hooks) may consume the full key bucket.
 * Poller requests are additionally capped by `pollBudgetPerMinute` and only grant
 * when shared tokens remain above the reserve kept for high-priority traffic.
 * Single process only: the deployment runs one replica (`REPLICA_COUNT=1`).
 */
export class TmsRateLimiter {
  private readonly limitPerMinute: number;
  private readonly pollBudgetPerMinute: number;
  private readonly highPriorityReserve: number;
  private readonly keys = new Map<string, KeyState>();

  constructor(options: TmsRateLimiterOptions = {}) {
    const limit = options.limitPerMinute ?? DEFAULT_LIMIT_PER_MINUTE;
    const pollBudget = options.pollBudgetPerMinute ?? DEFAULT_POLL_BUDGET_PER_MINUTE;
    const reserve = options.highPriorityReserve ?? DEFAULT_HIGH_PRIORITY_RESERVE;

    if (!Number.isInteger(limit) || limit < 1 || limit > 30) {
      throw new TmsConfigurationError('TMS rate limit must be an integer between 1 and 30 requests/minute');
    }
    if (!Number.isInteger(pollBudget) || pollBudget < 1 || pollBudget > limit) {
      throw new TmsConfigurationError('TMS poll budget must be an integer between 1 and the rate limit');
    }
    if (!Number.isInteger(reserve) || reserve < 0 || reserve >= limit) {
      throw new TmsConfigurationError('TMS high-priority reserve must be an integer between 0 and limit - 1');
    }

    this.limitPerMinute = limit;
    this.pollBudgetPerMinute = pollBudget;
    this.highPriorityReserve = reserve;
  }

  acquire(keyHash: string, options: AcquireOptions = {}): Promise<void> {
    if (typeof keyHash !== 'string' || keyHash.trim().length === 0) {
      return Promise.reject(new TmsValidationError('keyHash is required for TMS rate limiting'));
    }
    const priority = options.priority ?? 'high';
    if (priority !== 'high' && priority !== 'poll') {
      return Promise.reject(new TmsValidationError('priority must be high or poll'));
    }
    if (options.signal?.aborted === true) {
      return Promise.reject(new TmsAbortError());
    }

    const state = this.getState(keyHash);
    this.refill(state);

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        resolve,
        reject,
        active: true,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      };
      if (options.signal !== undefined) {
        const onAbort = (): void => {
          if (!waiter.active) return;
          waiter.active = false;
          if (priority === 'high') {
            state.highWaiters = state.highWaiters.filter((item) => item !== waiter);
          } else {
            state.pollWaiters = state.pollWaiters.filter((item) => item !== waiter);
          }
          reject(new TmsAbortError());
          this.pump(keyHash, state);
        };
        waiter.onAbort = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (priority === 'high') state.highWaiters.push(waiter);
      else state.pollWaiters.push(waiter);
      this.pump(keyHash, state);
    });
  }

  /** Test/debug inspection; never contains secrets. */
  snapshot(keyHash: string): {
    tokens: number;
    pollTokens: number;
    highWaiting: number;
    pollWaiting: number;
  } {
    const state = this.getState(keyHash);
    this.refill(state);
    return {
      tokens: state.tokens,
      pollTokens: state.pollTokens,
      highWaiting: state.highWaiters.length,
      pollWaiting: state.pollWaiters.length,
    };
  }

  private getState(keyHash: string): KeyState {
    const existing = this.keys.get(keyHash);
    if (existing !== undefined) return existing;
    const now = Date.now();
    const state: KeyState = {
      tokens: this.limitPerMinute,
      lastRefillAt: now,
      pollTokens: this.pollBudgetPerMinute,
      pollLastRefillAt: now,
      highWaiters: [],
      pollWaiters: [],
      timer: undefined,
    };
    this.keys.set(keyHash, state);
    return state;
  }

  private refill(state: KeyState): void {
    const now = Date.now();
    const elapsedShared = Math.max(0, now - state.lastRefillAt);
    if (elapsedShared > 0) {
      state.tokens = Math.min(
        this.limitPerMinute,
        state.tokens + (elapsedShared * this.limitPerMinute) / WINDOW_MS,
      );
      state.lastRefillAt = now;
    }
    const elapsedPoll = Math.max(0, now - state.pollLastRefillAt);
    if (elapsedPoll > 0) {
      state.pollTokens = Math.min(
        this.pollBudgetPerMinute,
        state.pollTokens + (elapsedPoll * this.pollBudgetPerMinute) / WINDOW_MS,
      );
      state.pollLastRefillAt = now;
    }
  }

  private canGrantHigh(state: KeyState): boolean {
    return state.highWaiters.length > 0 && state.tokens >= 1;
  }

  private canGrantPoll(state: KeyState): boolean {
    return (
      state.pollWaiters.length > 0 &&
      state.tokens >= 1 &&
      state.tokens > this.highPriorityReserve &&
      state.pollTokens >= 1
    );
  }

  private settle(waiter: Waiter): void {
    if (!waiter.active) return;
    waiter.active = false;
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
  }

  private pump(keyHash: string, state: KeyState): void {
    this.refill(state);

    while (this.canGrantHigh(state)) {
      const waiter = state.highWaiters.shift();
      if (waiter === undefined) break;
      if (!waiter.active) continue;
      this.settle(waiter);
      state.tokens -= 1;
      waiter.resolve();
    }

    while (this.canGrantPoll(state)) {
      const waiter = state.pollWaiters.shift();
      if (waiter === undefined) break;
      if (!waiter.active) continue;
      this.settle(waiter);
      state.tokens -= 1;
      state.pollTokens -= 1;
      waiter.resolve();
    }

    if (state.highWaiters.length === 0 && state.pollWaiters.length === 0) {
      if (state.timer !== undefined) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      return;
    }

    const nextWakes: number[] = [];
    if (state.highWaiters.length > 0 && state.tokens < 1) {
      const needed = ((1 - state.tokens) * WINDOW_MS) / this.limitPerMinute;
      nextWakes.push(Math.max(1, Math.ceil(needed)));
    }
    if (state.pollWaiters.length > 0) {
      let pollWait = 1;
      if (state.pollTokens < 1) {
        const neededPoll = ((1 - state.pollTokens) * WINDOW_MS) / this.pollBudgetPerMinute;
        pollWait = Math.max(pollWait, Math.ceil(neededPoll));
      }
      if (state.tokens <= this.highPriorityReserve) {
        const neededShared =
          ((this.highPriorityReserve + 1 - state.tokens) * WINDOW_MS) / this.limitPerMinute;
        pollWait = Math.max(pollWait, Math.ceil(neededShared));
      }
      nextWakes.push(pollWait);
    }

    const waitMs = Math.max(1, Math.min(...(nextWakes.length > 0 ? nextWakes : [1])));

    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      this.pump(keyHash, state);
    }, waitMs);
  }
}
