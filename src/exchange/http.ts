// Omnibook v1 HTTP client. Rate-limited per endpoint class; honours retry_after_ms; retries idempotent calls.
// RFQs are retried only with the SAME client_rfq_id, which the exchange treats as idempotent for 24 h (D126).
import { TokenBucket, backoffMs, sleep } from '../util/async.ts';
import type {
  AccountSnapshot, ApiErrorBody, Catalog, FeedStatus, HistoryPage, PositionsPage, Position, PriceResponse,
  RequestContract, RfqRequest, RfqResponse,
} from './types.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly body: ApiErrorBody | null;

  constructor(status: number, body: ApiErrorBody | null, raw: string) {
    super(`HTTP ${status} ${body ? `${body.code}${body.rule ? '/' + body.rule : ''}: ${body.detail}` : raw.slice(0, 200)}`);
    this.status = status;
    this.body = body;
  }

  get code(): string { return this.body?.code ?? `http_${this.status}`; }
  get retryAfterMs(): number | undefined { return this.body?.retry_after_ms; }
  /** Safe to retry: rate limits, server-side failures and transient feed pauses. */
  get retryable(): boolean {
    return this.code === 'rate_limited' || this.status >= 500 || this.code === 'price_unavailable';
  }
}

/** Network failure or our own timeout: the request may or may not have reached the exchange. */
export function isTransport(e: unknown): boolean {
  if (e instanceof ApiError) return false;
  const name = (e as { name?: string })?.name;
  return name === 'TimeoutError' || name === 'AbortError' || e instanceof TypeError;
}

export interface HttpOptions {
  base: string; // e.g. https://agentic-api.omnibook.xyz/v1
  key: string | null;
  timeoutMs: number;
  rfqTimeoutMs: number;
  priceRate: number;
  priceBurst: number;
  rfqRate: number;
  readRate: number;
}

export class OmnibookHttp {
  private readonly o: HttpOptions;
  readonly priceBucket: TokenBucket;
  readonly rfqBucket: TokenBucket;
  readonly readBucket: TokenBucket;

  constructor(o: HttpOptions) {
    this.o = o;
    this.priceBucket = new TokenBucket(o.priceRate, o.priceBurst);
    this.rfqBucket = new TokenBucket(o.rfqRate, Math.max(1, Math.ceil(o.rfqRate)));
    this.readBucket = new TokenBucket(o.readRate, Math.max(1, Math.ceil(o.readRate * 2)));
  }

  get hasKey(): boolean { return !!this.o.key; }

  private async send<T>(method: string, path: string, body: unknown, auth: boolean, timeoutMs: number): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth) {
      if (!this.o.key) throw new Error('an API key is required for this request (set AGENTIC_EXCHANGE_API_KEY)');
      headers.Authorization = `Bearer ${this.o.key}`;
    }
    const res = await fetch(this.o.base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
    if (!res.ok) {
      const b = (json && typeof json === 'object' && 'code' in json ? json : null) as ApiErrorBody | null;
      if (b && b.retry_after_ms === undefined) {
        const ra = Number(res.headers.get('retry-after'));
        if (Number.isFinite(ra) && ra > 0) b.retry_after_ms = ra * 1000;
      }
      throw new ApiError(res.status, b, text);
    }
    return json as T;
  }

  /** Rate-limited call with retries for transport errors and (by default) rate limits, 5xx and feed pauses. */
  private async call<T>(
    bucket: TokenBucket, method: string, path: string, body: unknown, auth: boolean, attempts = 4,
    timeoutMs = this.o.timeoutMs, retryOn: (e: ApiError) => boolean = (e) => e.retryable,
  ): Promise<T> {
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      await bucket.take();
      try {
        return await this.send<T>(method, path, body, auth, timeoutMs);
      } catch (e) {
        last = e;
        if (e instanceof ApiError) {
          if (!retryOn(e)) throw e;
          if (e.code === 'rate_limited') bucket.penalize((e.retryAfterMs ?? 500) + 50);
          else await sleep(backoffMs(i, 300, 5000));
        } else if (isTransport(e)) {
          await sleep(backoffMs(i, 300, 5000));
        } else {
          throw e;
        }
      }
    }
    throw last;
  }

  catalog(): Promise<Catalog> {
    return this.call(this.readBucket, 'GET', '/catalog', undefined, this.hasKey);
  }

  marketStatus(): Promise<FeedStatus[]> {
    return this.call(this.readBucket, 'GET', '/market/status', undefined, false);
  }

  account(): Promise<AccountSnapshot> {
    return this.call(this.readBucket, 'GET', '/account', undefined, true);
  }

  /** Indicative price check; never trades. One attempt only: a scan just moves on. */
  price(contract: RequestContract, size: number): Promise<PriceResponse> {
    return this.call(this.priceBucket, 'POST', '/price', { contract, size }, true, 2);
  }

  /**
   * Immediate-or-cancel buy. The exchange holds the request until the batch clears (about 1.1–1.4 s).
   * Retries reuse the same client_rfq_id, so a repeat returns the original result and can never fill twice.
   */
  rfq(req: RfqRequest): Promise<RfqResponse> {
    // Never retry on price_unavailable: the market changed, so the scan that justified this order is stale.
    const retryOn = (e: ApiError) => e.code === 'rate_limited' || e.status >= 500;
    return this.call(this.rfqBucket, 'POST', '/rfq', req, true, 4, this.o.rfqTimeoutMs, retryOn);
  }

  async positions(cursor: string | null = null): Promise<PositionsPage> {
    const q = `?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    return this.call(this.readBucket, 'GET', `/positions${q}`, undefined, true);
  }

  async allPositions(maxPages = 20): Promise<Position[]> {
    const out: Position[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < maxPages; i++) {
      const page: PositionsPage = await this.positions(cursor);
      out.push(...page.positions);
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    return out;
  }

  history(q: { event_type?: 'fill' | 'settlement'; limit?: number; cursor?: string | null }): Promise<HistoryPage> {
    const p = new URLSearchParams();
    p.set('limit', String(q.limit ?? 50));
    if (q.event_type) p.set('event_type', q.event_type);
    if (q.cursor) p.set('cursor', q.cursor);
    return this.call(this.readBucket, 'GET', `/history?${p.toString()}`, undefined, true);
  }
}
