// Money management. Every order is sized here and every trade must pass `blockers()` first.
//
//  Sizing:   stake = min(kellyFraction * Kelly(qCons, price), maxStakeFracPerTrade) * equity, then hard caps on
//            cash (keeping a reserve), total open premium, per-direction premium, same-direction expiry clustering,
//            contracts per order and what the book offers at our limit. Costs use our limit price (worst case).
//  Breakers: daily loss stop (exchange profit_today vs the day's starting equity, resets 00:00 UTC),
//            max drawdown from peak equity (persisted; needs a manual reset), model calibration (outcomes
//            significantly worse than the probabilities we traded on; persisted), minimum equity, trade rate.
//            With `neverHalt` the drawdown, calibration and daily-loss breakers only report (takeBreaches()).
import type { AccountSnapshot } from '../exchange/types.ts';
import type { Opportunity } from '../strategy/decide.ts';

export interface RiskParams {
  kellyFraction: number;
  maxStakeFracPerTrade: number;
  maxContractsPerTrade: number;
  maxOpenRiskFrac: number;
  maxSideRiskFrac: number;
  maxExpiryBucketRiskFrac: number;
  expiryBucketS: number;
  /** orders that got at least one fill, per rolling minute (risk) */
  maxTradesPerMin: number;
  /** order attempts per rolling minute, filled or not (courtesy / spam guard; rejections carry no risk) */
  maxOrdersPerMin: number;
  sameContractCooldownS: number;
  cashReserveFrac: number;
  dailyLossFrac: number;
  maxDrawdownFrac: number;
  minEquityUsd: number;
  calibrationWindow: number;
  calibrationMinTrades: number;
  calibrationHaltZ: number;
  /** Never stop trading: the drawdown and calibration breakers never set `halted` and the daily loss stop never
   *  blocks. Each one is reported once per crossing through takeBreaches() instead. Sizing caps and rates still apply. */
  neverHalt?: boolean;
}

export interface Exposure {
  up: boolean;
  /** expiry (ms) */
  T: number;
  /** premium at risk, micro-USD */
  costMicro: number;
  /** when we learned of it (local ms) */
  at: number;
}

export interface Halt { reason: string; at: string; detail?: string }

export interface BankrollState {
  peakEquityMicro: number;
  halted: Halt | null;
  calib: { q: number; win: 0 | 1; at: number }[];
}

export interface Sizing {
  n: number;
  binding: string;
  caps: Record<string, number>;
}

export class Bankroll {
  private readonly p: RiskParams;
  equityMicro = 0;
  availableMicro = 0;
  lockedMicro = 0;
  profitTodayMicro = 0;
  utcDay = '';
  known = false;
  peakEquityMicro: number;
  halted: Halt | null;
  calib: { q: number; win: 0 | 1; at: number }[];
  private readonly open = new Map<string, Exposure>();
  private readonly reserved = new Map<string, Exposure>();
  private readonly tradeTimes: number[] = [];
  private readonly orderTimes: number[] = [];
  private readonly lastByContract = new Map<string, number>();
  /** breakers currently past their limit but ignored (neverHalt), and the crossings not yet reported */
  private readonly breached = new Set<string>();
  private readonly newBreaches: Halt[] = [];

  constructor(p: RiskParams, s: BankrollState) {
    this.p = p;
    this.peakEquityMicro = s.peakEquityMicro;
    this.halted = s.halted;
    this.calib = s.calib;
  }

  state(): BankrollState {
    return { peakEquityMicro: this.peakEquityMicro, halted: this.halted, calib: this.calib.slice(-this.p.calibrationWindow * 2) };
  }

  /** Returns 'day_rolled' when a new UTC day began, 'halted' when this update tripped the drawdown breaker. */
  updateAccount(a: AccountSnapshot): 'ok' | 'day_rolled' | 'halted' {
    const rolled = this.known && a.utc_day !== this.utcDay;
    this.availableMicro = a.available;
    this.lockedMicro = a.locked;
    this.equityMicro = a.available + a.locked;
    this.profitTodayMicro = a.profit_today;
    this.utcDay = a.utc_day;
    this.known = true;
    if (this.equityMicro > this.peakEquityMicro) this.peakEquityMicro = this.equityMicro;
    const at = new Date().toISOString();
    const dd = this.peakEquityMicro > 0 && this.equityMicro <= (1 - this.p.maxDrawdownFrac) * this.peakEquityMicro;
    if (this.trip(dd, 'max_drawdown', at,
      `equity ${(this.equityMicro / 1e6).toFixed(2)} <= ${(100 * (1 - this.p.maxDrawdownFrac)).toFixed(0)}% of peak ${(this.peakEquityMicro / 1e6).toFixed(2)}`)) return 'halted';
    if (this.p.neverHalt) this.note(this.dailyLossHit(), 'daily_loss_stop', at,
      `profit today ${(this.profitTodayMicro / 1e6).toFixed(2)} <= -${(100 * this.p.dailyLossFrac).toFixed(0)}% of day start ${(this.dayStartEquityMicro() / 1e6).toFixed(2)}`);
    return rolled ? 'day_rolled' : 'ok';
  }

  /** A breaker fired (`on`): halt trading, or with neverHalt only report it. Returns true when this call halted. */
  private trip(on: boolean, reason: string, at: string, detail: string): boolean {
    if (this.p.neverHalt) { this.note(on, reason, at, detail); return false; }
    if (!on || this.halted) return false;
    this.halted = { reason, at, detail };
    return true;
  }

  /** Remember a breaker past its limit; it is reported once until it comes back under the limit. */
  private note(on: boolean, reason: string, at: string, detail: string): void {
    if (!on) { this.breached.delete(reason); return; }
    if (this.breached.has(reason)) return;
    this.breached.add(reason);
    this.newBreaches.push({ reason, at, detail });
  }

  /** Breakers that crossed their limit but were ignored because of neverHalt, since the last call. */
  takeBreaches(): Halt[] { return this.newBreaches.splice(0); }

  private dailyLossHit(): boolean {
    const start = this.dayStartEquityMicro();
    return start > 0 && this.profitTodayMicro <= -this.p.dailyLossFrac * start;
  }

  dayStartEquityMicro(): number { return this.equityMicro - this.profitTodayMicro; }

  /** Why trading is blocked right now; an empty list means it may trade. */
  blockers(now = Date.now()): string[] {
    const out: string[] = [];
    if (!this.known) out.push('account_unknown');
    if (this.halted) out.push(`halted:${this.halted.reason}`);
    if (this.equityMicro < this.p.minEquityUsd * 1e6) out.push('equity_below_min');
    if (!this.p.neverHalt && this.dailyLossHit()) out.push('daily_loss_stop');
    while (this.tradeTimes.length && now - this.tradeTimes[0] > 60_000) this.tradeTimes.shift();
    while (this.orderTimes.length && now - this.orderTimes[0] > 60_000) this.orderTimes.shift();
    if (this.tradeTimes.length >= this.p.maxTradesPerMin) out.push('trade_rate');
    if (this.orderTimes.length >= this.p.maxOrdersPerMin) out.push('order_rate');
    return out;
  }

  private sums(up: boolean, T: number): { all: number; side: number; bucket: number; reserved: number } {
    let all = 0, side = 0, bucket = 0, reserved = 0;
    const win = this.p.expiryBucketS * 1000;
    const add = (e: Exposure, isRes: boolean) => {
      all += e.costMicro;
      if (isRes) reserved += e.costMicro;
      if (e.up === up) {
        side += e.costMicro;
        if (Math.abs(e.T - T) <= win) bucket += e.costMicro;
      }
    };
    for (const e of this.open.values()) add(e, false);
    for (const e of this.reserved.values()) add(e, true);
    return { all, side, bucket, reserved };
  }

  size(opp: Opportunity, contractKey: string, now = Date.now()): Sizing {
    const E = this.equityMicro;
    const caps: Record<string, number> = {};
    const last = this.lastByContract.get(contractKey);
    if (last !== undefined && now - last < this.p.sameContractCooldownS * 1000) return { n: 0, binding: 'cooldown', caps };
    if (!(E > 0)) return { n: 0, binding: 'no_equity', caps };

    const pFill = opp.best / 1000;
    const kelly = (opp.qCons - pFill) / (1 - pFill); // Kelly fraction of bankroll to stake on a binary at price pFill
    if (!(kelly > 0)) return { n: 0, binding: 'kelly_nonpositive', caps };
    const unit = opp.limit * 1000; // micro-USD per contract at our limit price (worst case)
    const stakeMicro = Math.min(this.p.kellyFraction * kelly, this.p.maxStakeFracPerTrade) * E;
    let nStake = Math.floor(stakeMicro / unit);
    if (nStake < 1 && unit <= 2 * stakeMicro) nStake = 1; // small bankrolls: one contract if within 2x of the stake

    const T = now + opp.lengthS * 1000 + 1500;
    const s = this.sums(opp.up, T);
    caps.stake = nStake;
    caps.cash = Math.floor((this.availableMicro - s.reserved - this.p.cashReserveFrac * E) / unit);
    caps.open_risk = Math.floor((this.p.maxOpenRiskFrac * E - s.all) / unit);
    caps.side_risk = Math.floor((this.p.maxSideRiskFrac * E - s.side) / unit);
    caps.expiry_bucket = Math.floor((this.p.maxExpiryBucketRiskFrac * E - s.bucket) / unit);
    caps.max_contracts = this.p.maxContractsPerTrade;
    caps.offered = opp.availAtLimit;

    let n = Infinity;
    let binding = '';
    for (const [k, v] of Object.entries(caps)) if (v < n) { n = v; binding = k; }
    return { n: Math.max(0, Math.floor(n)), binding, caps };
  }

  reserve(id: string, up: boolean, T: number, costMicro: number): void {
    this.reserved.set(id, { up, T, costMicro, at: Date.now() });
  }

  release(id: string): void { this.reserved.delete(id); }

  /** A fill we just got (before the exchange's positions list reflects it). One order may produce several fills. */
  onFill(fillId: string, up: boolean, T: number, costMicro: number, contractKey: string, now = Date.now()): void {
    this.open.set(fillId, { up, T, costMicro, at: now });
    this.lastByContract.set(contractKey, now);
  }

  /** Every order sent (filled or not) counts toward the attempt limit and the per-contract cooldown. */
  onAttempt(contractKey: string, now = Date.now()): void {
    this.orderTimes.push(now);
    this.lastByContract.set(contractKey, now);
  }

  /** An order that got at least one fill counts once toward the trades-per-minute risk limit. */
  onOrderFilled(now = Date.now()): void {
    this.tradeTimes.push(now);
  }

  onSettled(fillId: string): void { this.open.delete(fillId); }

  /** Replace exposure with the exchange's open positions, keeping our own fills from the last 20 s (lag). */
  syncOpen(rows: { fillId: string; up: boolean; T: number; costMicro: number }[], now = Date.now()): void {
    const fresh = [...this.open.entries()].filter(([, e]) => now - e.at < 20_000);
    this.open.clear();
    for (const r of rows) this.open.set(r.fillId, { up: r.up, T: r.T, costMicro: r.costMicro, at: now });
    for (const [id, e] of fresh) if (!this.open.has(id)) this.open.set(id, e);
  }

  openSummary(): { count: number; costMicro: number; upMicro: number; downMicro: number; reservedMicro: number } {
    let costMicro = 0, upMicro = 0, downMicro = 0, reservedMicro = 0;
    for (const e of this.open.values()) { costMicro += e.costMicro; if (e.up) upMicro += e.costMicro; else downMicro += e.costMicro; }
    for (const e of this.reserved.values()) reservedMicro += e.costMicro;
    return { count: this.open.size, costMicro, upMicro, downMicro, reservedMicro };
  }

  /** Record a settled trade's outcome against the probability we traded on; may trip the calibration breaker. */
  recordOutcome(q: number, win: boolean, now = Date.now()): boolean {
    this.calib.push({ q, win: win ? 1 : 0, at: now });
    if (this.calib.length > this.p.calibrationWindow * 2) this.calib.splice(0, this.calib.length - this.p.calibrationWindow * 2);
    const z = this.calibrationZ();
    return this.trip(z !== null && z < -this.p.calibrationHaltZ, 'calibration', new Date(now).toISOString(),
      `outcomes ${z?.toFixed(2)} sd below the probabilities traded on`);
  }

  /** z-score of (wins - sum q) over the recent window; null until enough trades. Positive = beating our estimates. */
  calibrationZ(): number | null {
    const w = this.calib.slice(-this.p.calibrationWindow);
    if (w.length < this.p.calibrationMinTrades) return null;
    let s = 0, v = 0;
    for (const r of w) { s += r.win - r.q; v += r.q * (1 - r.q); }
    return v > 0 ? s / Math.sqrt(v) : null;
  }
}
