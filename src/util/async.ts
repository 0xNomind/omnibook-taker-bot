// Small async primitives: sleep, a token-bucket rate limiter and capped exponential backoff.

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Token bucket: `take()` resolves when a token is available. Use `penalize(ms)` after a server rate_limited reply. */
export class TokenBucket {
  private tokens: number;
  private last = Date.now();
  private blockedUntil = 0;
  private readonly rate: number;
  private readonly burst: number;

  constructor(ratePerSec: number, burst: number) {
    if (!(ratePerSec > 0) || !(burst >= 1)) throw new Error('bad rate limit');
    this.rate = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
  }

  private refill(now: number): void {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
  }

  async take(): Promise<void> {
    for (;;) {
      const now = Date.now();
      if (now < this.blockedUntil) {
        await sleep(this.blockedUntil - now);
        continue;
      }
      this.refill(now);
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await sleep(Math.ceil(((1 - this.tokens) / this.rate) * 1000));
    }
  }

  /** Non-blocking: take a token if one is available right now. */
  tryTake(): boolean {
    const now = Date.now();
    if (now < this.blockedUntil) return false;
    this.refill(now);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  penalize(ms: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, Date.now() + Math.max(0, ms));
    this.tokens = 0;
  }
}

export function backoffMs(attempt: number, baseMs = 500, maxMs = 30_000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 16));
  return Math.round(exp * (0.5 + Math.random() * 0.5));
}
