// Broker abstraction: the bot's only path to account state, orders and settlements.
//  - ExchangeBroker: the Omnibook API (real exchange, or the local mock exchange in --mode=mock).
//  - PaperBroker:    simulated fills at the scanned prices, settled with the exchange's rule on Binance prices.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from '../util/async.ts';
import { binanceLastTradeBefore, type SpotFeed } from '../market/feeds.ts';
import type { OmnibookHttp } from '../exchange/http.ts';
import type { AccountSnapshot, Contract, Fill, RfqRequest, RfqResponse, Settlement } from '../exchange/types.ts';
import type { Opportunity } from '../strategy/decide.ts';

export interface OpenRow {
  fillId: string;
  clientRfqId: string | null;
  contractId: string;
  up: boolean;
  T: number;
  costMicro: number;
  fill: Fill;
}

export interface Broker {
  readonly kind: 'exchange' | 'paper';
  account(): Promise<AccountSnapshot>;
  buy(req: RfqRequest, opp: Opportunity): Promise<RfqResponse>;
  openPositions(): Promise<OpenRow[]>;
  /** Settlement records for any of `fillIds` that have settled (may repeat; the caller dedupes). */
  settlements(fillIds: Set<string>): Promise<Settlement[]>;
}

const isUp = (c: Contract) => c.legs[0].op === '>=';

export class ExchangeBroker implements Broker {
  readonly kind = 'exchange';
  private readonly http: OmnibookHttp;

  constructor(http: OmnibookHttp) { this.http = http; }

  account(): Promise<AccountSnapshot> { return this.http.account(); }

  buy(req: RfqRequest): Promise<RfqResponse> { return this.http.rfq(req); }

  async openPositions(): Promise<OpenRow[]> {
    const rows = await this.http.allPositions();
    return rows
      .filter((r) => r.fill.role === 'requester')
      .map((r) => ({
        fillId: r.fill.fill_id, clientRfqId: r.fill.client_rfq_id, contractId: r.fill.contract_id,
        up: isUp(r.fill.contract), T: r.fill.contract.legs[0].T, costMicro: r.locked, fill: r.fill,
      }));
  }

  async settlements(fillIds: Set<string>): Promise<Settlement[]> {
    const out: Settlement[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const h = await this.http.history({ event_type: 'settlement', limit: 100, cursor });
      let ours = 0;
      for (const ev of h.events) {
        if (ev.type === 'settlement' && fillIds.has(ev.payload.fill_id)) { out.push(ev.payload); ours++; }
      }
      // Keep paging only while a whole page was ours (a backlog after downtime); otherwise we have caught up.
      if (!h.next_cursor || ours < h.events.length || out.length >= fillIds.size) break;
      cursor = h.next_cursor;
    }
    return out;
  }
}

interface PaperPos { fill: Fill; up: boolean; K: number; T: number; costMicro: number }
interface PaperLedger { startingMicro: number; availableMicro: number; dayStartEquityMicro: number; utcDay: string; positions: PaperPos[]; settled: Settlement[] }

/**
 * Paper trading against real prices. Assumes we fill at the levels the price check showed (optimistic: real fills
 * are priced ~1 s later and compete with other takers) and settles on the last Binance trade before T.
 */
export class PaperBroker implements Broker {
  readonly kind = 'paper';
  private readonly feed: SpotFeed;
  private readonly restBase: string;
  private readonly symbol: string;
  private readonly file: string;
  private l: PaperLedger;

  constructor(feed: SpotFeed, restBase: string, symbol: string, stateDir: string, startingUsd: number) {
    this.feed = feed;
    this.restBase = restBase;
    this.symbol = symbol;
    mkdirSync(stateDir, { recursive: true });
    this.file = join(stateDir, 'paper-ledger.json');
    const day = new Date().toISOString().slice(0, 10);
    this.l = existsSync(this.file)
      ? (JSON.parse(readFileSync(this.file, 'utf8')) as PaperLedger)
      : { startingMicro: startingUsd * 1e6, availableMicro: startingUsd * 1e6, dayStartEquityMicro: startingUsd * 1e6, utcDay: day, positions: [], settled: [] };
  }

  private save(): void {
    this.l.settled = this.l.settled.slice(-2000);
    writeFileSync(this.file + '.tmp', JSON.stringify(this.l));
    renameSync(this.file + '.tmp', this.file);
  }

  private equity(): number { return this.l.availableMicro + this.l.positions.reduce((s, p) => s + p.costMicro, 0); }

  async account(): Promise<AccountSnapshot> {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.l.utcDay) { this.l.utcDay = day; this.l.dayStartEquityMicro = this.equity(); this.save(); }
    const eq = this.equity();
    return {
      account_id: 'paper', as_of: Date.now(), utc_day: this.l.utcDay, available: this.l.availableMicro,
      locked: eq - this.l.availableMicro, profit_today: eq - this.l.dayStartEquityMicro, profit_all_time: eq - this.l.startingMicro,
      total_grants: this.l.startingMicro,
    };
  }

  async buy(req: RfqRequest, opp: Opportunity): Promise<RfqResponse> {
    await sleep(1200); // the exchange prices a batch about one second later
    const rfqId = 'paper-' + randomUUID();
    const filledAt = Date.now();
    const leg = req.contract.legs[0];
    const T = filledAt + (leg.length_s ?? 0) * 1000;
    const contract: Contract = { payoff: 'binary', combine: 'all', legs: [{ ...leg, T, length_s: leg.length_s, settlement_rule: 'last_trade_before_t' }] };
    let left = req.size;
    const fills: Fill[] = [];
    for (const lv of opp.levels) {
      if (left <= 0 || lv.price > req.limit_price) break;
      const afford = Math.floor(this.l.availableMicro / (lv.price * 1000));
      const n = Math.min(left, lv.size, afford);
      if (n <= 0) break;
      const cost = lv.price * n * 1000;
      this.l.availableMicro -= cost;
      left -= n;
      const fill: Fill = {
        fill_id: 'paper-' + randomUUID(), rfq_id: rfqId, client_rfq_id: req.client_rfq_id, contract_id: 'paper-' + randomUUID(),
        contract, role: 'requester', size: n, price: lv.price, fee: 0, filled_at: filledAt, agent_id: null,
      };
      fills.push(fill);
      this.l.positions.push({ fill, up: leg.op === '>=', K: Number(leg.strike), T, costMicro: cost });
    }
    this.save();
    const status = fills.length === 0 ? 'rejected' : left > 0 ? 'partially_filled' : 'filled';
    return {
      rfq_id: rfqId, client_rfq_id: req.client_rfq_id, requested_size: req.size, fills, rejected_size: left, status,
      reason: status === 'filled' ? null : { code: 'conflict', rule: 'no_liquidity_within_limit', detail: 'paper fill limited by scanned size or cash', cause: 'maker_size_used_up' },
    };
  }

  async openPositions(): Promise<OpenRow[]> {
    return this.l.positions.map((p) => ({
      fillId: p.fill.fill_id, clientRfqId: p.fill.client_rfq_id, contractId: p.fill.contract_id, up: p.up, T: p.T, costMicro: p.costMicro, fill: p.fill,
    }));
  }

  async settlements(fillIds: Set<string>): Promise<Settlement[]> {
    const now = Date.now();
    const keep: PaperPos[] = [];
    for (const p of this.l.positions) {
      if (now < p.T + 1500) { keep.push(p); continue; }
      let px = this.feed.lastBefore(p.T);
      if (!px) px = await binanceLastTradeBefore(this.restBase, this.symbol, p.T).catch(() => null);
      if (!px) {
        if (now > p.T + 15 * 60_000) this.l.settled.push(this.settle(p, null)); // exchange would refund
        else keep.push(p);
        continue;
      }
      this.l.settled.push(this.settle(p, px.p));
    }
    this.l.positions = keep;
    this.save();
    return this.l.settled.filter((s) => fillIds.has(s.fill_id));
  }

  private settle(p: PaperPos, price: number | null): Settlement {
    const win = price !== null && (p.up ? price >= p.K : price <= p.K);
    const payout = price === null ? p.costMicro : win ? p.fill.size * 1_000_000 : 0;
    this.l.availableMicro += payout;
    return {
      fill_id: p.fill.fill_id, rfq_id: p.fill.rfq_id, contract_id: p.fill.contract_id, contract: p.fill.contract, role: 'requester',
      size: p.fill.size, settled_at: Date.now(), payout, fee_refund: 0, outcome: price === null ? 'no_result' : win ? 'win' : 'loss',
      settlement_candle: null, settlement_price: null,
    };
  }
}
