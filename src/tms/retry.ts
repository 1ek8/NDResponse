import {
  TmsAbortError,
  TmsError,
  TmsRateLimitError,
  TmsValidationError,
} from './errors.js';
import type { TmsRateLimiter, TmsRequestPriority } from './limiter.js';

export interface TmsRetryLogEntry {
  operation: string | undefined;
  attempt: number;
  maxAttempts: number;
  priority: TmsRequestPriority;
  waitMs: number;
  status: number | undefined;
  errorCode: string | undefined;
}

export interface TmsRetryOptions {
  limiter?: TmsRateLimiter;
  keyHash?: string;
  priority?: TmsRequestPriority;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Returns a value in [0, 1); defaults to Math.random. */
  jitter?: () => number;
  /** Bound on total retry sleep time; when exceeded the last error is thrown. */
  maxTotalWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** Safe metadata only: no request bodies, headers, keys, or PII. */
  onAttempt?: (entry: TmsRetryLogEntry) => void;
  operation?: string;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 5000;
const DEFAULT_MAX_TOTAL_WAIT_MS = 15_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isRetryableTmsError(error: unknown): error is TmsError {
  return error instanceof TmsError && error.retryable;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function validateNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new TmsValidationError(`${name} must be a non-negative integer`);
  }
}

function delayForAttempt(
  error: unknown,
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitter: () => number,
): number {
  if (error instanceof TmsRateLimitError && error.retryAfterMs !== undefined) {
    return Math.max(0, error.retryAfterMs);
  }
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  const random = Math.min(1, Math.max(0, jitter()));
  return Math.max(0, Math.min(maxDelayMs, exponential + Math.floor(random * baseDelayMs)));
}

export async function withTmsRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: TmsRetryOptions = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const maxTotalWaitMs = options.maxTotalWaitMs ?? DEFAULT_MAX_TOTAL_WAIT_MS;
  const jitter = options.jitter ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const priority = options.priority ?? 'high';

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TmsValidationError('maxAttempts must be an integer >= 1');
  }
  validateNonNegativeInteger('baseDelayMs', baseDelayMs);
  validateNonNegativeInteger('maxDelayMs', maxDelayMs);
  validateNonNegativeInteger('maxTotalWaitMs', maxTotalWaitMs);
  if (options.limiter !== undefined && (options.keyHash === undefined || options.keyHash.length === 0)) {
    throw new TmsValidationError('keyHash is required when a TMS rate limiter is provided');
  }
  if (isAborted(options.signal)) {
    throw new TmsAbortError();
  }

  let waitedMs = 0;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isAborted(options.signal)) throw new TmsAbortError();

    if (options.limiter !== undefined && options.keyHash !== undefined) {
      await options.limiter.acquire(options.keyHash, {
        priority,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    }
    if (isAborted(options.signal)) throw new TmsAbortError();

    try {
      const result = await operation(attempt);
      options.onAttempt?.({
        operation: options.operation,
        attempt,
        maxAttempts,
        priority,
        waitMs: 0,
        status: undefined,
        errorCode: undefined,
      });
      return result;
    } catch (error) {
      lastError = error;
      if (isAborted(options.signal) || error instanceof TmsAbortError) {
        throw error instanceof TmsAbortError ? error : new TmsAbortError();
      }
      if (!isRetryableTmsError(error) || attempt >= maxAttempts) {
        options.onAttempt?.({
          operation: options.operation,
          attempt,
          maxAttempts,
          priority,
          waitMs: 0,
          status: error instanceof TmsError ? error.status : undefined,
          errorCode: error instanceof TmsError ? error.code : 'UNKNOWN',
        });
        throw error;
      }

      const delayMs = delayForAttempt(error, attempt, baseDelayMs, maxDelayMs, jitter);
      const entry: TmsRetryLogEntry = {
        operation: options.operation,
        attempt,
        maxAttempts,
        priority,
        waitMs: delayMs,
        status: error.status,
        errorCode: error.code,
      };

      if (waitedMs + delayMs > maxTotalWaitMs) {
        options.onAttempt?.({ ...entry, waitMs: 0 });
        throw error;
      }

      options.onAttempt?.(entry);
      if (delayMs > 0) await sleep(delayMs);
      waitedMs += delayMs;
      if (isAborted(options.signal)) throw new TmsAbortError();
    }
  }

  throw lastError instanceof Error ? lastError : new Error('TMS retry exhausted');
}
