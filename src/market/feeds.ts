// Spot price feeds. Omnibook prices and settles BTCUSDT on Binance USD-M perpetual *last trade* prices, so the
// primary feed is Binance's aggTrade stream (note: Binance moved it to /market/ws/...; the old /ws/ path is silent).
import { backoffMs } from '../util/async.ts';
import type { Logger } from '../util/log.ts';

export interface SpotFeed {
  readonly name: string;
  start(): void;
  stop(): void;
  /** latest trade: price, exchange trade time, local receive time */
  last(): { p: number; t: number; rx: number } | null;
  /** price of the last trade strictly before T, if the buffer covers T (and a trade at/after T proves finality) */
  lastBefore(T: number): { p: number; t: number } | null;
  onTrade(cb: (t: number, p: number) => void): void;
}

/** Ring buffer of (time, price) pairs, append-only in time order. */
class TradeRing {
  private readonly ts: Float64Array;
  private readonly ps: Float64Array;
  private head = 0; // next write slot
  private n = 0;

  constructor(cap: number) {
    this.ts = new Float64Array(cap);
    this.ps = new Float64Array(cap);
  }

  push(t: number, p: number): void {
    this.ts[this.head] = t;
    this.ps[this.head] = p;
    this.head = (this.head + 1) % this.ts.length;
    if (this.n < this.ts.length) this.n++;
  }

  private at(i: number): number { return (this.head - this.n + i + this.ts.length) % this.ts.length; }

  /** last trade with time < T, requiring a later trade with time >= T (the "witness" that proves finality). */
  lastBefore(T: number): { p: number; t: number } | null {
    if (this.n === 0) return null;
    const first = this.ts[this.at(0)];
    const newest = this.ts[this.at(this.n - 1)];
    if (first >= T || newest < T) return null; // buffer does not bracket T
    let lo = 0, hi = this.n - 1; // binary search: largest i with ts < T
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.ts[this.at(mid)] < T) lo = mid; else hi = mid - 1;
    }
    const j = this.at(lo);
    return { p: this.ps[j], t: this.ts[j] };
  }
}

export class BinanceTradeFeed implements SpotFeed {
  readonly name = 'binance-usdm-aggTrade';
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private lastId = -1;
  private lastTrade: { p: number; t: number; rx: number } | null = null;
  private readonly ring = new TradeRing(250_000);
  private readonly cbs: ((t: number, p: number) => void)[] = [];
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private openedAt = 0;
  private readonly url: string;
  private readonly log: Logger;

  constructor(wsBase: string, symbol: string, log: Logger) {
    this.url = `${wsBase}/${symbol.toLowerCase()}@aggTrade`;
    this.log = log;
  }

  onTrade(cb: (t: number, p: number) => void): void { this.cbs.push(cb); }
  last(): { p: number; t: number; rx: number } | null { return this.lastTrade; }
  lastBefore(T: number): { p: number; t: number } | null { return this.ring.lastBefore(T); }

  start(): void {
    this.stopped = false;
    this.connect();
    // A socket that is open but silent (e.g. a moved endpoint) is as bad as a closed one: recycle it.
    this.watchdog = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const since = Math.max(this.lastTrade?.rx ?? 0, this.openedAt);
      if (Date.now() - since > 15_000) {
        this.log.warn('binance_feed_silent', { secs: Math.round((Date.now() - since) / 1000) });
        this.ws.close();
      }
    }, 5000);
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.ws?.close();
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => { this.attempt = 0; this.openedAt = Date.now(); this.log.info('binance_feed_open', { url: this.url }); };
    ws.onmessage = (ev) => {
      try {
        const m = JSON.parse(String(ev.data)) as { e?: string; a: number; p: string; T: number };
        if (m.e !== 'aggTrade' || m.a <= this.lastId) return; // dedupe across reconnects
        this.lastId = m.a;
        const p = Number(m.p);
        if (!(p > 0)) return;
        const rx = Date.now();
        this.lastTrade = { p, t: m.T, rx };
        this.ring.push(m.T, p);
        for (const cb of this.cbs) cb(m.T, p);
      } catch { /* ignore malformed frame */ }
    };
    ws.onerror = () => { /* onclose follows */ };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      const wait = backoffMs(this.attempt++, 500, 15_000);
      this.log.warn('binance_feed_closed', { reconnect_ms: wait });
      setTimeout(() => this.connect(), wait);
    };
  }
}

/** Offline geometric Brownian motion feed on a price tick grid; used when Binance is unreachable or with --sim-spot. */
export class SimFeed implements SpotFeed {
  readonly name = 'sim-gbm';
  private p: number;
  private readonly vol: number;
  private readonly tick: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTrade: { p: number; t: number; rx: number } | null = null;
  private readonly ring = new TradeRing(100_000);
  private readonly cbs: ((t: number, p: number) => void)[] = [];

  private readonly places: number;

  constructor(start: number, vol: number, tick: number) {
    this.p = start;
    this.vol = vol;
    this.tick = tick;
    this.places = Math.max(0, Math.ceil(-Math.log10(tick) - 1e-9));
  }

  onTrade(cb: (t: number, p: number) => void): void { this.cbs.push(cb); }
  last(): { p: number; t: number; rx: number } | null { return this.lastTrade; }
  lastBefore(T: number): { p: number; t: number } | null { return this.ring.lastBefore(T); }

  start(): void {
    const dt = 0.1;
    const sd = this.vol * Math.sqrt(dt / 31_536_000);
    this.timer = setInterval(() => {
      const u1 = Math.random() || 1e-12, u2 = Math.random();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      const next = Math.round((this.p * Math.exp(sd * z - 0.5 * sd * sd)) / this.tick) * this.tick;
      this.p = Math.max(this.tick, Number(next.toFixed(this.places)));
      const t = Date.now();
      this.lastTrade = { p: this.p, t, rx: t };
      this.ring.push(t, this.p);
      for (const cb of this.cbs) cb(t, this.p);
    }, dt * 1000);
  }

  stop(): void { if (this.timer) clearInterval(this.timer); }
}

/** Binance REST: settlement-rule price (last aggTrade strictly before T) when the in-memory buffer can't answer. */
export async function binanceLastTradeBefore(restBase: string, symbol: string, T: number): Promise<{ p: number; t: number } | null> {
  const url = `${restBase}/fapi/v1/aggTrades?symbol=${symbol}&startTime=${T - 10_000}&endTime=${T + 2000}&limit=1000`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return null;
  const rows = (await res.json()) as { p: string; T: number }[];
  let best: { p: number; t: number } | null = null;
  let witnessed = false;
  for (const r of rows) {
    if (r.T < T) best = { p: Number(r.p), t: r.T };
    else { witnessed = true; break; }
  }
  return witnessed ? best : null;
}

/** Omnibook's public per-second last-trade history (binance-usdm-perp, up to 900 s; oldest first), for a warm start. */
export async function omnibookRecentTicks(apiBase: string, asset: string, seconds = 900): Promise<{ t: number; p: number }[]> {
  const res = await fetch(`${apiBase}/market/${asset}/ticks?seconds=${seconds}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`ticks HTTP ${res.status}`);
  const body = (await res.json()) as { ticks: [number, string][] };
  return body.ticks.map(([t, p]) => ({ t, p: Number(p) })).filter((x) => x.p > 0);
}

/** 1-minute closes for seeding the slow vol estimate (Binance klines; oldest first). */
export async function binanceCloses(restBase: string, symbol: string, limit = 1000): Promise<{ t: number; p: number }[]> {
  const url = `${restBase}/fapi/v1/klines?symbol=${symbol}&interval=1m&limit=${Math.min(limit, 1500)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`klines HTTP ${res.status}`);
  const rows = (await res.json()) as [number, string, string, string, string][];
  const now = Date.now();
  return rows.filter((k) => k[0] + 60_000 <= now).map((k) => ({ t: k[0] + 60_000, p: Number(k[4]) }));
}
