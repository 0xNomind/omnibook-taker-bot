// Local mock of the Omnibook v1 API subset the taker uses, for end-to-end testing without an API key.
// Behaviour follows the published schemas: makers quote with the exchange formula, RFQs are batched every 100-300 ms
// and priced one second later at the then-current spot, cheapest maker first (each at its own price), requester cash
// sweep per D91, client_rfq_id idempotency, rate limits, and settlement on the last trade before T.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { frameFor, prob, priceTicks, totalVariance, type GridKey, type VolGrid } from '../model/pricing.ts';
import type { SpotFeed } from '../market/feeds.ts';
import type { Contract, Fill, HistoryEvent, RequestContract, RfqRequest, RfqResponse, Settlement } from '../exchange/types.ts';
import { TokenBucket } from '../util/async.ts';
import type { Logger } from '../util/log.ts';

export interface MockMaker {
  name: string;
  vols: VolGrid;
  edges: Record<GridKey, number>;
  sizePerRequest: number;
  collateralMicro: number;
  shiftBps: number;
}

const flat = (v: number): VolGrid => ({ '1m': v, '5m': v, '15m': v, '1h': v, '4h': v, '1d': v });
const edges = (e1m: number, e5m: number, rest: number): Record<GridKey, number> => ({ '1m': e1m, '5m': e5m, '15m': rest, '1h': rest, '4h': rest, '1d': rest });

/** A careful house maker, a maker whose vol is far too high (sells ITM too cheap), and a bearish maker. */
export const DEFAULT_MAKERS: MockMaker[] = [
  { name: 'house', vols: flat(0.55), edges: edges(0.06, 0.04, 0.03), sizePerRequest: 50, collateralMicro: 5_000e6, shiftBps: 0 },
  { name: 'hi-vol', vols: flat(1.4), edges: edges(0.02, 0.02, 0.02), sizePerRequest: 4, collateralMicro: 300e6, shiftBps: 0 },
  { name: 'bear', vols: flat(0.5), edges: edges(0.03, 0.03, 0.03), sizePerRequest: 3, collateralMicro: 200e6, shiftBps: -3 },
];

interface Pos { fill: Fill; up: boolean; K: number; T: number; lockedMicro: number; makerIdx: number; makerLockMicro: number }
interface Queued { req: RfqRequest; resolve: (r: { status: number; body: unknown }) => void }

const MOCK_TICK = '0.10';

export class MockExchange {
  private readonly feed: SpotFeed;
  private readonly makers: MockMaker[];
  private readonly makerUsed: number[];
  private readonly log: Logger | undefined;
  private server: Server | null = null;
  private availableMicro: number;
  private readonly startingMicro: number;
  private dayStartEquityMicro: number;
  private utcDay = new Date().toISOString().slice(0, 10);
  private readonly positions = new Map<string, Pos>();
  private readonly history: HistoryEvent[] = [];
  private readonly rfqs = new Map<string, { payload: string; result: Promise<{ status: number; body: unknown }> }>();
  private queue: Queued[] = [];
  private seq = 0;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private stopped = false;
  private readonly priceBucket = new TokenBucket(20, 40);
  private readonly rfqBucket = new TokenBucket(20, 40);
  readonly stats = { prices: 0, rfqs: 0, fills: 0, settlements: 0, makerPnlMicro: [] as number[] };

  constructor(o: { feed: SpotFeed; startingUsd: number; makers?: MockMaker[]; log?: Logger }) {
    this.feed = o.feed;
    this.makers = o.makers ?? DEFAULT_MAKERS;
    this.makerUsed = this.makers.map(() => 0);
    this.stats.makerPnlMicro = this.makers.map(() => 0);
    this.log = o.log;
    this.startingMicro = Math.round(o.startingUsd * 1e6);
    this.availableMicro = this.startingMicro;
    this.dayStartEquityMicro = this.startingMicro;
  }

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => { this.route(req, res).catch((e) => this.send(res, 500, { code: 'internal', detail: String(e) })); });
    await new Promise<void>((r) => this.server!.listen(port, '127.0.0.1', () => r()));
    const addr = this.server.address();
    const p = typeof addr === 'object' && addr ? addr.port : port;
    this.scheduleBatch();
    const tick = () => { if (this.stopped) return; this.settleDue(); this.timers.push(setTimeout(tick, 250)); };
    tick();
    return `http://127.0.0.1:${p}/v1`;
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.server?.close();
    this.server?.closeAllConnections?.();
  }

  // ------------------------------------------------------------------ http plumbing

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private err(res: ServerResponse, status: number, code: string, detail: string, extra: Record<string, unknown> = {}): void {
    this.send(res, status, { code, detail, ...extra });
  }

  private async body(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const s = Buffer.concat(chunks).toString('utf8');
    return s ? JSON.parse(s) : undefined;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname.replace(/^\/v1/, '');
    const authed = /^Bearer aex_[A-Za-z0-9_-]+$/.test(req.headers.authorization ?? '');
    const needAuth = !['/catalog', '/market/status'].includes(path);
    if (needAuth && !authed) return this.err(res, 401, 'unauthorized', 'Invalid or missing credentials');
    this.rollDay();

    if (req.method === 'GET' && path === '/catalog') return this.send(res, 200, this.catalog(authed));
    if (req.method === 'GET' && path === '/market/status') {
      const last = this.feed.last();
      const live = !!last && Date.now() - last.rx < 2000;
      return this.send(res, 200, [{ asset: 'BTCUSDT', status: live ? 'live' : 'paused', since: Date.now() }]);
    }
    if (req.method === 'GET' && path === '/account') return this.send(res, 200, this.account());
    if (req.method === 'GET' && path === '/positions') {
      const positions = [...this.positions.values()].map((p) => ({ fill: p.fill, locked: p.lockedMicro }));
      return this.send(res, 200, { account_id: 'mock', as_of: Date.now(), head_cursor: String(this.seq), snapshot_cursor: String(this.seq), next_cursor: null, positions });
    }
    if (req.method === 'GET' && path === '/history') {
      const type = url.searchParams.get('event_type');
      const limit = Math.min(200, Number(url.searchParams.get('limit') ?? 50));
      const events = this.history.filter((e) => !type || e.type === type).slice(-limit).reverse();
      return this.send(res, 200, { account_id: 'mock', as_of: Date.now(), head_cursor: String(this.seq), snapshot_cursor: String(this.seq), next_cursor: null, events });
    }
    if (req.method === 'POST' && path === '/price') {
      if (!this.priceBucket.tryTake()) return this.err(res, 429, 'rate_limited', 'Price check limit exceeded', { retry_after_ms: 100 });
      this.stats.prices++;
      const b = (await this.body(req)) as { contract: RequestContract; size: number };
      const bad = this.validateContract(b?.contract) ?? (Number.isInteger(b?.size) && b.size >= 1 ? null : 'size');
      if (bad) return this.err(res, 422, 'validation', `invalid ${bad}`, { field: bad, rule: 'schema' });
      const S = this.spot();
      if (S === null) return this.err(res, 503, 'price_unavailable', 'feed paused', { cause: 'market_paused' });
      return this.send(res, 200, this.priceCheck(b.contract, b.size, S));
    }
    if (req.method === 'POST' && path === '/rfq') {
      if (!this.rfqBucket.tryTake()) return this.err(res, 429, 'rate_limited', 'RFQ limit exceeded', { retry_after_ms: 100 });
      const b = (await this.body(req)) as RfqRequest;
      const bad = this.validateContract(b?.contract) ??
        (typeof b?.client_rfq_id === 'string' && b.client_rfq_id.length >= 1 ? null : 'client_rfq_id') ??
        (Number.isInteger(b?.size) && b.size >= 1 ? null : 'size') ??
        (Number.isInteger(b?.limit_price) && b.limit_price >= 1 && b.limit_price <= 999 ? null : 'limit_price') ??
        (b.mode === 'instant' && b.side === 'buy_yes' ? null : 'side');
      if (bad) return this.err(res, 422, 'validation', `invalid ${bad}`, { field: bad, rule: 'schema' });
      const payload = JSON.stringify(b);
      const prior = this.rfqs.get(b.client_rfq_id);
      if (prior) {
        if (prior.payload !== payload) return this.err(res, 409, 'conflict', 'client_rfq_id reused with a different payload', { field: 'client_rfq_id', rule: 'idempotency_conflict' });
        const r = await prior.result;
        return this.send(res, r.status, r.body);
      }
      this.stats.rfqs++;
      const result = new Promise<{ status: number; body: unknown }>((resolve) => this.queue.push({ req: b, resolve }));
      this.rfqs.set(b.client_rfq_id, { payload, result });
      const r = await result;
      return this.send(res, r.status, r.body);
    }
    return this.err(res, 404, 'not_found', `no route ${req.method} ${path}`);
  }

  // ------------------------------------------------------------------ exchange logic

  private spot(): number | null {
    const last = this.feed.last();
    return last && Date.now() - last.rx < 2000 ? last.p : null;
  }

  private validateContract(c: RequestContract | undefined): string | null {
    if (!c || c.payoff !== 'binary' || c.combine !== 'all' || !Array.isArray(c.legs) || c.legs.length !== 1) return 'contract';
    const l = c.legs[0];
    if (l.source !== 'binance-usdm-perp' || l.asset !== 'BTCUSDT') return 'contract.legs.0.asset';
    if (l.op !== '>=' && l.op !== '<=') return 'contract.legs.0.op';
    if (typeof l.strike !== 'string' || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(l.strike)) return 'contract.legs.0.strike';
    const cents = Math.round(Number(l.strike) * 100);
    if (Math.abs(Number(l.strike) * 100 - cents) > 1e-6 || cents % 10 !== 0 || cents <= 0) return 'contract.legs.0.strike'; // tick 0.10
    if ((l.length_s === undefined) === (l.T === undefined)) return 'contract.legs.0.length_s';
    if (l.length_s !== undefined && !(Number.isInteger(l.length_s) && l.length_s % 60 === 0 && l.length_s >= 60 && l.length_s <= 86400)) return 'contract.legs.0.length_s';
    if (l.T !== undefined && !(Number.isInteger(l.T) && l.T % 60000 === 0 && l.T - Date.now() >= 60000 && l.T - Date.now() <= 86400000)) return 'contract.legs.0.T';
    return null;
  }

  /** Each maker's quote for one request at spot S: ticks and size available (size cap, then collateral). */
  private quotes(c: RequestContract, S: number, now: number): { m: number; ticks: number; avail: number }[] {
    const l = c.legs[0];
    const tauS = l.length_s ?? (l.T! - now) / 1000;
    if (!(tauS > 0)) return [];
    const up = l.op === '>=';
    const K = Number(l.strike);
    const out: { m: number; ticks: number; avail: number }[] = [];
    this.makers.forEach((mk, i) => {
      const S2 = S * (1 + mk.shiftBps / 10_000);
      const P = prob(S2, K, totalVariance(mk.vols, tauS), up);
      const ticks = priceTicks(P, mk.edges[frameFor(tauS * 1000)]);
      if (ticks === null) return;
      const free = mk.collateralMicro - this.makerUsed[i];
      const avail = Math.min(mk.sizePerRequest, Math.floor(free / ((1000 - ticks) * 1000)));
      if (avail >= 1) out.push({ m: i, ticks, avail });
    });
    out.sort((a, b) => a.ticks - b.ticks || Math.random() - 0.5);
    return out;
  }

  private priceCheck(c: RequestContract, size: number, S: number): unknown {
    const now = Date.now();
    const qs = this.quotes(c, S, now);
    if (!qs.length) return { evaluated_at: now, best: null, sweep: null };
    const b = qs[0];
    const premium = b.ticks * b.avail * 1000;
    const best = { price: b.ticks, available_size: b.avail, premium, fee: Math.floor(premium / 100), net_premium: premium - Math.floor(premium / 100) };
    const levels: { price: number; size: number }[] = [];
    let left = size;
    let cash = this.availableMicro;
    for (const q of qs) {
      if (left <= 0) break;
      const n = Math.min(left, q.avail, Math.floor(cash / (q.ticks * 1000)));
      if (n <= 0) break;
      left -= n;
      cash -= n * q.ticks * 1000;
      const lv = levels[levels.length - 1];
      if (lv && lv.price === q.ticks) lv.size += n; else levels.push({ price: q.ticks, size: n });
    }
    const swSize = levels.reduce((s, l) => s + l.size, 0);
    const swPrem = levels.reduce((s, l) => s + l.price * l.size * 1000, 0);
    const sweep = swSize ? { size: swSize, premium: swPrem, average_micro: Math.ceil(swPrem / swSize), worst_price: levels[levels.length - 1].price, levels } : null;
    return { evaluated_at: now, best, sweep };
  }

  private scheduleBatch(): void {
    if (this.stopped) return;
    this.timers.push(setTimeout(() => {
      const batch = this.queue;
      this.queue = [];
      if (batch.length) this.timers.push(setTimeout(() => this.clear(batch), 1000)); // priced one second later
      this.scheduleBatch();
    }, 100 + Math.random() * 200));
  }

  private clear(batch: Queued[]): void {
    const S = this.spot();
    const now = Date.now();
    for (const q of [...batch].sort(() => Math.random() - 0.5)) {
      if (S === null) { q.resolve({ status: 503, body: { code: 'price_unavailable', detail: 'feed paused', cause: 'market_paused' } }); continue; }
      q.resolve({ status: 200, body: this.execute(q.req, S, now) });
    }
  }

  private execute(r: RfqRequest, S: number, now: number): RfqResponse {
    const leg = r.contract.legs[0];
    const T = leg.length_s !== undefined ? now + leg.length_s * 1000 : leg.T!;
    const contract: Contract = { payoff: 'binary', combine: 'all', legs: [{ ...leg, T, ...(leg.length_s !== undefined ? { settlement_rule: 'last_trade_before_t' as const } : {}) }] };
    const contractId = 'c-' + randomUUID();
    const rfqId = 'r-' + randomUUID();
    const qs = this.quotes(r.contract, S, now);
    const within = qs.filter((q) => q.ticks <= r.limit_price);
    const fills: Fill[] = [];
    let left = r.size;
    let cashLimited = false;
    for (const q of within) {
      if (left <= 0) break;
      let n = Math.min(left, q.avail);
      const afford = Math.floor(this.availableMicro / (q.ticks * 1000));
      if (afford < n) { n = afford; cashLimited = true; }
      if (n <= 0) break;
      const cost = q.ticks * n * 1000;
      const makerLock = (1000 - q.ticks) * n * 1000;
      this.availableMicro -= cost;
      this.makerUsed[q.m] += makerLock;
      left -= n;
      const fill: Fill = { fill_id: 'f-' + randomUUID(), rfq_id: rfqId, client_rfq_id: r.client_rfq_id, contract_id: contractId, contract, role: 'requester', size: n, price: q.ticks, fee: 0, filled_at: now, agent_id: null };
      fills.push(fill);
      this.positions.set(fill.fill_id, { fill, up: leg.op === '>=', K: Number(leg.strike), T, lockedMicro: cost, makerIdx: q.m, makerLockMicro: makerLock });
      this.history.push({ type: 'fill', cursor: String(++this.seq), occurred_at: now, payload: fill });
      this.stats.fills++;
      this.log?.debug('mock_fill', { maker: this.makers[q.m].name, price: q.ticks, size: n, strike: leg.strike, op: leg.op, length_s: leg.length_s });
      if (cashLimited) break;
    }
    const filled = r.size - left;
    if (filled === 0) {
      const cause = !qs.length ? 'no_maker_quote' : this.availableMicro < (within[0]?.ticks ?? 1000) * 1000 && within.length ? 'insufficient_funds' : 'price_above_limit';
      const reason = cause === 'insufficient_funds'
        ? { code: 'insufficient_funds', detail: 'cannot afford one contract', cause }
        : { code: 'conflict', rule: 'no_liquidity_within_limit', detail: 'nothing within limit', cause };
      return { rfq_id: rfqId, client_rfq_id: r.client_rfq_id, requested_size: r.size, fills: [], rejected_size: r.size, reason, status: 'rejected' };
    }
    if (left > 0) {
      const reason = cashLimited
        ? { code: 'conflict', rule: 'insufficient_funds', detail: 'remainder not affordable', cause: 'insufficient_funds' }
        : { code: 'conflict', rule: 'no_liquidity_within_limit', detail: 'maker size used up', cause: 'maker_size_used_up' };
      return { rfq_id: rfqId, client_rfq_id: r.client_rfq_id, requested_size: r.size, fills, rejected_size: left, reason, status: 'partially_filled' };
    }
    return { rfq_id: rfqId, client_rfq_id: r.client_rfq_id, requested_size: r.size, fills, rejected_size: 0, reason: null, status: 'filled' };
  }

  private settleDue(): void {
    const now = Date.now();
    for (const [id, p] of this.positions) {
      if (now < p.T + 1000) continue; // finality grace
      const px = this.feed.lastBefore(p.T);
      if (!px && now < p.T + 15 * 60_000) continue;
      const stale = px !== null && p.T - px.t > 10_000;
      const voided = !px || stale;
      const win = !voided && (p.up ? px!.p >= p.K : px!.p <= p.K);
      const payout = voided ? p.lockedMicro : win ? p.fill.size * 1_000_000 : 0;
      this.availableMicro += payout;
      this.makerUsed[p.makerIdx] -= p.makerLockMicro;
      // maker keeps the premium net of its 1% fee and pays $1 a contract when the taker wins
      this.stats.makerPnlMicro[p.makerIdx] += voided ? 0 : Math.round(p.lockedMicro * 0.99) - (win ? p.fill.size * 1_000_000 : 0);
      this.positions.delete(id);
      const s: Settlement = {
        fill_id: p.fill.fill_id, rfq_id: p.fill.rfq_id, contract_id: p.fill.contract_id, contract: p.fill.contract, role: 'requester', size: p.fill.size,
        settled_at: now, payout, fee_refund: 0, outcome: voided ? 'no_result' : win ? 'win' : 'loss', settlement_candle: null,
        settlement_price: px ? { source: 'binance-usdm-perp', asset: 'BTCUSDT', rule: 'last_trade_before_t', T: p.T, price: String(px.p), agg_trade_id: 0, trade_time: px.t, witness_agg_trade_id: 1, witness_trade_time: p.T, stale, path: 'ws_final' } : null,
      };
      this.history.push({ type: 'settlement', cursor: String(++this.seq), occurred_at: now, payload: s, fill: p.fill });
      this.stats.settlements++;
    }
  }

  private equityMicro(): number {
    let locked = 0;
    for (const p of this.positions.values()) locked += p.lockedMicro;
    return this.availableMicro + locked;
  }

  private rollDay(): void {
    const d = new Date().toISOString().slice(0, 10);
    if (d !== this.utcDay) { this.utcDay = d; this.dayStartEquityMicro = this.equityMicro(); }
  }

  private account(): unknown {
    const eq = this.equityMicro();
    return {
      account_id: 'mock', as_of: Date.now(), utc_day: this.utcDay, available: this.availableMicro, locked: eq - this.availableMicro,
      profit_today: eq - this.dayStartEquityMicro, profit_all_time: eq - this.startingMicro, total_grants: this.startingMicro,
    };
  }

  private catalog(authed: boolean): unknown {
    return {
      account_id: authed ? 'mock' : 'public',
      capabilities: {
        exact_expiry: { available: true, finality_grace_ms: 1000, length_max_s: 86400, length_min_s: 60, length_step_s: 60, settlement_rule: 'last_trade_before_t', source: 'binance-usdm-perp', stale_after_ms: { BTCUSDT: 10000 }, start: 'filled_at' },
        sides: ['buy_yes'], rfq_modes: ['instant'], dry_run: true,
      },
      limits: { price: { burst: 40, per_second: 20 }, rfq: { burst: 40, per_second: 20 }, max_sheet_ttl_s: 60 },
      model_versions: ['std-v1', 'std-v2', 'std-v3'],
      price_rules: { encoding: 'integer_thousandths', max: 999, min: 1, step: 1 },
      protocol_version: '1',
      size_rules: { min: 1, step: 1 },
      sources: [{ asset_class: 'crypto', assets: [{ asset: 'BTCUSDT', tick_size: MOCK_TICK }], id: 'binance-usdm-perp', observable: 'price', quote_currency: 'USDT', settlement: 'usdm_perp_1m_candle_close_ending_at_T' }],
      time_rules: { alignment_ms: 60000, clock: 'UTC', encoding: 'unix_ms', max_horizon_ms: 86400000, min_horizon_ms: 60000 },
    };
  }
}
