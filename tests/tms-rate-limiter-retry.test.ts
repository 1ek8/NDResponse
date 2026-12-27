import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TmsAbortError,
  TmsAuthError,
  TmsConflictError,
  TmsConfigurationError,
  TmsNetworkError,
  TmsNotFoundError,
  TmsParseError,
  TmsRateLimitError,
  TmsRateLimiter,
  TmsServerError,
  TmsValidationError,
  withTmsRetry,
  type TmsRetryLogEntry,
} from '../src/tms/index.js';

describe('TmsRateLimiter', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows a burst of 30 requests/min per key and makes the next request wait for a refill', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const limiter = new TmsRateLimiter();

    const burst = Array.from({ length: 30 }, () => limiter.acquire('tenant-a', { priority: 'high' }));
    await Promise.all(burst);
    expect(limiter.snapshot('tenant-a').tokens).toBeCloseTo(0, 5);

    let settled = false;
    const waiting = limiter.acquire('tenant-a', { priority: 'high' }).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(limiter.snapshot('tenant-a').highWaiting).toBe(1);

    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(settled).toBe(true);
  });

  it('keeps separate buckets per tenant key', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const limiter = new TmsRateLimiter();

    await Promise.all(Array.from({ length: 30 }, () => limiter.acquire('tenant-a')));
    let bResolved = false;
    await limiter.acquire('tenant-b').then(() => {
      bResolved = true;
    });
    expect(bResolved).toBe(true);
    expect(limiter.snapshot('tenant-a').tokens).toBeCloseTo(0, 5);
    expect(limiter.snapshot('tenant-b').tokens).toBeCloseTo(29, 5);
  });

  it('caps poller traffic at the poll budget per minute', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const limiter = new TmsRateLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 12 });

    await Promise.all(Array.from({ length: 12 }, () => limiter.acquire('tenant-poll', { priority: 'poll' })));
    expect(limiter.snapshot('tenant-poll').tokens).toBeCloseTo(18, 5);
    expect(limiter.snapshot('tenant-poll').pollTokens).toBeCloseTo(0, 5);

    let settled = false;
    const waiting = limiter.acquire('tenant-poll', { priority: 'poll' }).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(settled).toBe(true);
  });

  it('gives high-priority writes/hooks tokens ahead of waiting poller traffic and keeps a reserve', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const limiter = new TmsRateLimiter({
      limitPerMinute: 30,
      pollBudgetPerMinute: 12,
      highPriorityReserve: 6,
    });

    await Promise.all(Array.from({ length: 30 }, () => limiter.acquire('tenant-priority', { priority: 'high' })));

    let pollSettled = false;
    let highSettled = false;
    const pollPromise = limiter.acquire('tenant-priority', { priority: 'poll' }).then(() => {
      pollSettled = true;
    });
    const highPromise = limiter.acquire('tenant-priority', { priority: 'high' }).then(() => {
      highSettled = true;
    });
    await Promise.resolve();
    expect(pollSettled).toBe(false);
    expect(highSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(2000);
    await highPromise;
    expect(highSettled).toBe(true);
    expect(pollSettled).toBe(false);

    // Poll waits until shared tokens exceed the reserve of 6 for high-priority traffic.
    await vi.advanceTimersByTimeAsync(13_999);
    expect(pollSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pollPromise;
    expect(pollSettled).toBe(true);
    expect(limiter.snapshot('tenant-priority').tokens).toBeGreaterThanOrEqual(6);
  });

  it('rejects waiting requests when aborted and cleans up the waiter queue', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const limiter = new TmsRateLimiter();
    await Promise.all(Array.from({ length: 30 }, () => limiter.acquire('tenant-abort')));

    const controller = new AbortController();
    const waiting = limiter.acquire('tenant-abort', { priority: 'high', signal: controller.signal });
    await Promise.resolve();
    expect(limiter.snapshot('tenant-abort').highWaiting).toBe(1);
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(TmsAbortError);
    expect(limiter.snapshot('tenant-abort').highWaiting).toBe(0);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      limiter.acquire('tenant-abort', { priority: 'high', signal: preAborted.signal }),
    ).rejects.toBeInstanceOf(TmsAbortError);
  });

  it('validates configuration and acquire inputs', async () => {
    expect(() => new TmsRateLimiter({ limitPerMinute: 31 })).toThrow(TmsConfigurationError);
    expect(() => new TmsRateLimiter({ limitPerMinute: 0 })).toThrow(TmsConfigurationError);
    expect(() => new TmsRateLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 0 })).toThrow(
      TmsConfigurationError,
    );
    expect(() => new TmsRateLimiter({ limitPerMinute: 30, pollBudgetPerMinute: 31 })).toThrow(
      TmsConfigurationError,
    );
    expect(() => new TmsRateLimiter({ limitPerMinute: 30, highPriorityReserve: 30 })).toThrow(
      TmsConfigurationError,
    );

    const limiter = new TmsRateLimiter();
    await expect(limiter.acquire('')).rejects.toBeInstanceOf(TmsValidationError);
    await expect(limiter.acquire('key', { priority: 'urgent' as never })).rejects.toBeInstanceOf(
      TmsValidationError,
    );
  });
});

describe('withTmsRetry', () => {
  const noSleep = vi.fn(async () => undefined);

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns on first success and records safe attempt metadata', async () => {
    const logs: TmsRetryLogEntry[] = [];
    const operation = vi.fn(async () => 'ok');

    const result = await withTmsRetry(operation, {
      operation: 'GET /v1/ndr',
      sleep: noSleep,
      onAttempt: (entry) => logs.push(entry),
    });

    expect(result).toBe('ok');
    expect(operation).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
    expect(logs).toEqual([
      {
        operation: 'GET /v1/ndr',
        attempt: 1,
        maxAttempts: 3,
        priority: 'high',
        waitMs: 0,
        status: undefined,
        errorCode: undefined,
      },
    ]);
    expect(Object.keys(logs[0] ?? {}).sort()).toEqual([
      'attempt',
      'errorCode',
      'maxAttempts',
      'operation',
      'priority',
      'status',
      'waitMs',
    ]);
  });

  it('retries 5xx errors with exponential backoff and jitter', async () => {
    const logs: TmsRetryLogEntry[] = [];
    const sleep = vi.fn(async () => undefined);
    let calls = 0;
    const operation = vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw new TmsServerError(500, 'upstream timeout');
      return 'recovered';
    });

    const result = await withTmsRetry(operation, {
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 5000,
      jitter: () => 0.5,
      sleep,
      onAttempt: (entry) => logs.push(entry),
    });

    expect(result).toBe('recovered');
    expect(operation).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[150], [250]]);
    expect(logs).toEqual([
      {
        operation: undefined,
        attempt: 1,
        maxAttempts: 3,
        priority: 'high',
        waitMs: 150,
        status: 500,
        errorCode: 'SERVER',
      },
      {
        operation: undefined,
        attempt: 2,
        maxAttempts: 3,
        priority: 'high',
        waitMs: 250,
        status: 500,
        errorCode: 'SERVER',
      },
      {
        operation: undefined,
        attempt: 3,
        maxAttempts: 3,
        priority: 'high',
        waitMs: 0,
        status: undefined,
        errorCode: undefined,
      },
    ]);
  });

  it('honours 429 Retry-After exactly instead of exponential backoff', async () => {
    const sleep = vi.fn(async () => undefined);
    let calls = 0;
    const operation = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TmsRateLimitError('rate limited', { retryAfterMs: 2000 });
      return 'ok';
    });

    await expect(
      withTmsRetry(operation, { baseDelayMs: 100, jitter: () => 0, sleep }),
    ).resolves.toBe('ok');
    expect(sleep.mock.calls).toEqual([[2000]]);
  });

  it('retries network and timeout errors until maxAttempts then rethrows the last error', async () => {
    const sleep = vi.fn(async () => undefined);
    const networkError = new TmsNetworkError();
    const operation = vi.fn(async () => {
      throw networkError;
    });

    await expect(
      withTmsRetry(operation, { maxAttempts: 2, baseDelayMs: 50, jitter: () => 0, sleep }),
    ).rejects.toBe(networkError);
    expect(operation).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls).toEqual([[50]]);
  });

  it('does not retry non-retryable errors', async () => {
    const sleep = vi.fn(async () => undefined);
    const errors: Error[] = [
      new TmsAuthError(401, 'unauthorized'),
      new TmsNotFoundError('not found'),
      new TmsConflictError('conflict'),
      new TmsValidationError('bad input'),
      new TmsParseError(200, 'bad json'),
      new TmsAbortError(),
    ];

    for (const error of errors) {
      const operation = vi.fn(async () => {
        throw error;
      });
      await expect(
        withTmsRetry(operation, { maxAttempts: 3, sleep }),
      ).rejects.toBe(error);
      expect(operation).toHaveBeenCalledTimes(1);
    }
    expect(sleep).not.toHaveBeenCalled();
  });

  it('stops retrying when the total wait budget would be exceeded', async () => {
    const sleep = vi.fn(async () => undefined);
    const error = new TmsServerError(503, 'unavailable');
    const operation = vi.fn(async () => {
      throw error;
    });

    await expect(
      withTmsRetry(operation, {
        maxAttempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 100,
        jitter: () => 0,
        maxTotalWaitMs: 150,
        sleep,
      }),
    ).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls).toEqual([[100]]);
  });

  it('respects abort signals before and during retries', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const operation = vi.fn(async () => 'ok');
    await expect(
      withTmsRetry(operation, { signal: preAborted.signal, sleep: noSleep }),
    ).rejects.toBeInstanceOf(TmsAbortError);
    expect(operation).not.toHaveBeenCalled();

    const controller = new AbortController();
    const abortingSleep = vi.fn(async () => {
      controller.abort();
    });
    const flaky = vi.fn(async () => {
      throw new TmsServerError(500, 'fail');
    });
    await expect(
      withTmsRetry(flaky, {
        maxAttempts: 3,
        baseDelayMs: 10,
        jitter: () => 0,
        sleep: abortingSleep,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(TmsAbortError);
    expect(flaky).toHaveBeenCalledTimes(1);
    expect(abortingSleep).toHaveBeenCalledTimes(1);
  });

  it('acquires a limiter slot before each attempt with the requested priority', async () => {
    const acquire = vi.fn(async () => undefined);
    const limiter = { acquire } as unknown as TmsRateLimiter;
    const operation = vi.fn(async () => 'ok');

    await expect(
      withTmsRetry(operation, {
        limiter,
        keyHash: 'tenant-hash',
        priority: 'poll',
        sleep: noSleep,
      }),
    ).resolves.toBe('ok');

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire).toHaveBeenCalledWith('tenant-hash', { priority: 'poll' });
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('validates retry options', async () => {
    const operation = vi.fn(async () => 'ok');
    await expect(withTmsRetry(operation, { maxAttempts: 0 })).rejects.toBeInstanceOf(
      TmsValidationError,
    );
    await expect(withTmsRetry(operation, { baseDelayMs: -1 })).rejects.toBeInstanceOf(
      TmsValidationError,
    );
    await expect(
      withTmsRetry(operation, {
        limiter: new TmsRateLimiter(),
        sleep: noSleep,
      }),
    ).rejects.toBeInstanceOf(TmsValidationError);
    expect(operation).not.toHaveBeenCalled();
  });
});
