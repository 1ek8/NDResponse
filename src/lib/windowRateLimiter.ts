/**
 * Simple in-memory sliding-window rate limiter for inbound HTTP requests.
 * Single-replica only, consistent with REPLICA_COUNT=1.
 */
export class WindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('window rate limit must be >= 1');
  }

  check(key: string): { allowed: boolean; retryAfterSeconds?: number; remaining: number } {
    const now = this.now();
    const cutoff = now - this.windowMs;
    const existing = (this.hits.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
    if (existing.length >= this.limit) {
      const oldest = existing[0] ?? now;
      const retryAfterMs = Math.max(0, oldest + this.windowMs - now);
      this.hits.set(key, existing);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        remaining: 0,
      };
    }
    existing.push(now);
    this.hits.set(key, existing);
    return { allowed: true, remaining: Math.max(0, this.limit - existing.length) };
  }

  reset(key?: string): void {
    if (key === undefined) this.hits.clear();
    else this.hits.delete(key);
  }
}
