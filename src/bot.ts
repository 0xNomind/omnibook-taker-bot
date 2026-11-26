// The taker bot: scan maker prices, buy contracts priced below our conservative fair value, manage the bankroll.
import { randomUUID } from 'node:crypto';
import type { Config } from './config.ts';
import { contractKey, lengthContract, strikeFor, type Instrument, type StrikeGrid } from './exchange/contracts.ts';
import { ApiError, isTransport, type OmnibookHttp } from './exchange/http.ts';
import type { Fill, RfqRequest, RfqResponse, Settlement } from './exchange/types.ts';
import type { SpotFeed } from './market/feeds.ts';
import type { VolModel } from './market/vol.ts';
import type { Broker } from './broker/broker.ts';
import { Bankroll } from './risk/bankroll.ts';
import { evaluate, recheck, type EntryParams, type Opportunity } from './strategy/decide.ts';
import { Scanner, type Cell } from './strategy/scanner.ts';
import type { OurFill, Pending, PersistedState, StateStore } from './state.ts';
import { sleep } from './util/async.ts';
import type { Logger } from './util/log.ts';
import { usd } from './util/num.ts';

export interface BotDeps {
  cfg: Config;
  http: OmnibookHttp;
  broker: Broker;
  feed: SpotFeed;
  vol: VolModel;
  log: Logger;
  store: StateStore;
  instrument: Instrument;
  grid: StrikeGrid;
}

export class Bot {
  private readonly d: BotDeps;
  private readonly scanner: Scanner;
  private readonly bank: Bankroll;
  private readonly st: PersistedState;
  private readonly entry: EntryParams;
  private running = false;
  private fatal: string | null = null;
  private marketLive = false;
  private pauseUntil = 0;
  private movePauseUntil = 0;
  private lastStatusAt = Date.now();
  private readonly serverErrs: number[] = [];
  private readonly breakerTrips: number[] = [];
  private readonly busy = new Set<string>();
  private tradeLock: Promise<void> = Promise.resolve();
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private lastBlock = '';
  private readonly n = { probes: 0, quotes: 0, noQuote: 0, errors: 0, opps: 0, skipped: 0, sinceStatus: 0 };
  private readonly reasons: Record<string, number> = {};

  constructor(d: BotDeps) {
    this.d = d;
    const c = d.cfg;
    this.st = d.store.load();
    this.bank = new Bankroll(c.risk, this.st.bankroll);
    this.scanner = new Scanner(c.scan.lengthsS, c.scan.moneyness, c.scan.sides, c.entry.minEdge);
    this.entry = { ...c.entry, volBand: c.model.volBand, tailFloor: c.model.tailFloor };
  }

  /** Runs until stop() or a fatal error; resolves with the fatal reason (null on a normal stop). */
  async run(): Promise<string | null> {
    const { cfg, log } = this.d;
    this.running = true;
    if (this.bank.halted && cfg.risk.neverHalt) {
      log.warn('HALT_CLEARED', { ...this.bank.halted, why: 'risk.neverHalt is on' });
      this.bank.halted = null;
      this.persist(true);
    } else if (this.bank.halted) log.error('HALTED_FROM_PREVIOUS_RUN', { ...this.bank.halted, fix: `delete "halted" in ${cfg.ops.stateDir}/${cfg.mode}-state.json after reviewing` });
    await this.guard('account', () => this.syncAccount());
    await this.guard('positions', () => this.syncPositions());
    await this.guard('market', () => this.checkMarket());
    this.every(cfg.ops.accountPollS, 'account', () => this.syncAccount());
    this.every(cfg.ops.positionsPollS, 'positions', () => this.syncPositions());
    this.every(cfg.ops.settlementPollS, 'settlements', () => this.pollSettlements());
    this.every(cfg.market.statusPollS, 'market', () => this.checkMarket());
    this.every(cfg.ops.statusEveryS, 'status', async () => this.status());
    log.info('bot_started', { mode: cfg.mode, cells: this.scanner.cells.length, open_fills: Object.keys(this.st.open).length });
    await Promise.all(Array.from({ length: cfg.scan.concurrency }, () => this.worker()));
    return this.fatal;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    await this.tradeLock.catch(() => {});
    await this.guard('settlements', () => this.pollSettlements());
    this.status();
    this.persist(true);
    this.d.log.info('bot_stopped', { open_fills: Object.keys(this.st.open).length, note: 'open positions run to expiry on the exchange' });
  }

  private every(s: number, name: string, fn: () => Promise<void>): void {
    let inFlight = false;
    this.timers.push(setInterval(() => {
      if (inFlight || !this.running) return;
      inFlight = true;
      this.guard(name, fn).finally(() => { inFlight = false; });
    }, s * 1000));
  }

  private async guard(name: string, fn: () => Promise<void>): Promise<void> {
    try { await fn(); } catch (e) { this.onError(name, e); }
  }

  /**
   * Circuit breaker: 5 server-side failures (5xx or transport) within 10 s pause scanning for 15 s, doubling with each
   * trip in the last 5 minutes up to 120 s, so a restarting exchange isn't hammered with retries.
   */
  private noteServerError(now = Date.now()): void {
    this.serverErrs.push(now);
    while (this.serverErrs.length && now - this.serverErrs[0] > 10_000) this.serverErrs.shift();
    if (this.serverErrs.length < 5 || now < this.pauseUntil) return;
    while (this.breakerTrips.length && now - this.breakerTrips[0] > 300_000) this.breakerTrips.shift();
    const pauseS = Math.min(120, 15 * 2 ** this.breakerTrips.length);
    this.breakerTrips.push(now);
    this.pauseUntil = now + pauseS * 1000;
    this.serverErrs.length = 0;
    this.d.log.warn('exchange_unavailable_pause', { pause_s: pauseS, trips_last_5m: this.breakerTrips.length });
  }

  private onError(where: string, e: unknown): void {
    this.n.errors++;
    if ((e instanceof ApiError && e.status >= 500) || isTransport(e)) this.noteServerError();
    if (e instanceof ApiError) {
      if (e.code === 'unauthorized' || e.code === 'key_revoked') {
        this.fatal = `${e.code}: check AGENTIC_EXCHANGE_API_KEY`;
        this.d.log.error('FATAL_AUTH', { where, code: e.code, detail: e.body?.detail });
        this.running = false;
        return;
      }
      if (e.code === 'forbidden') this.pauseUntil = Date.now() + 60_000; // e.g. account_held / account_link_pending
      this.d.log.warn('api_error', { where, status: e.status, code: e.code, rule: e.body?.rule, cause: e.body?.cause, detail: e.body?.detail });
      return;
    }
    this.d.log.warn('error', { where, err: String((e as Error)?.message ?? e) });
  }

  private persist(now = false): void {
    this.st.bankroll = this.bank.state();
    this.d.store.save(this.st, now);
  }

  // ---------------------------------------------------------------- scanning

  /** Why we should not scan right now (null = scan). */
  private scanBlock(): string | null {
    const { cfg, feed, vol } = this.d;
    if (Date.now() < this.pauseUntil) return 'paused_after_error';
    const last = feed.last();
    if (!last || Date.now() - last.rx > cfg.market.maxSpotAgeMs) return 'spot_stale';
    if (!vol.ready()) return 'vol_warming_up';
    if (!this.marketLive) return 'market_not_live';
    if (this.inMovePause()) return 'move_pause';
    const hard = this.bank.blockers().filter((b) => b !== 'trade_rate' && b !== 'order_rate');
    if (hard.length) return hard.join(',');
    return null;
  }

  /**
   * Pause after a fast move: when the recent price range is unusually wide for the slow vol, short-dated lognormal
   * probabilities are overconfident (bursts and runs), so stop opening positions until it has calmed for movePauseS.
   */
  private inMovePause(now = Date.now()): boolean {
    const { cfg, vol, log } = this.d;
    const rz = vol.rangeZ(cfg.risk.movePauseWindowS, now);
    if (rz !== null && rz >= cfg.risk.movePauseZ) {
      if (now >= this.movePauseUntil) log.info('move_pause', { range_z: +rz.toFixed(2), window_s: cfg.risk.movePauseWindowS, pause_s: cfg.risk.movePauseS, spot: this.d.feed.last()?.p });
      this.movePauseUntil = now + cfg.risk.movePauseS * 1000;
    }
    return now < this.movePauseUntil;
  }

  private async worker(): Promise<void> {
    while (this.running) {
      const block = this.scanBlock();
      if (block) {
        if (block !== this.lastBlock) this.d.log.info('scan_paused', { reason: block });
        this.lastBlock = block;
        await sleep(1000);
        continue;
      }
      if (this.lastBlock) { this.d.log.info('scan_resumed', { after: this.lastBlock }); this.lastBlock = ''; }
      const [cell] = this.scanner.pick(1, Date.now(), this.busy);
      if (!cell) { await sleep(50); continue; }
      this.busy.add(cell.key);
      try { await this.probe(cell); } catch (e) { this.onError('probe', e); } finally { this.busy.delete(cell.key); }
    }
  }

  private async probe(cell: Cell): Promise<void> {
    const { cfg, feed, vol, http, instrument, grid } = this.d;
    const spot = feed.last();
    if (!spot) return;
    const S = spot.p;
    const sigma = vol.sigmaFor(cell.lengthS);
    if (!Number.isFinite(sigma)) return;
    const strike = strikeFor(S, sigma, cell.lengthS, cell.m, cell.up, grid);
    const contract = lengthContract(instrument, cell.up, strike, cell.lengthS);
    let resp;
    try {
      resp = await http.price(contract, cfg.scan.probeSize);
    } catch (e) {
      this.scanner.record(cell, null, Date.now());
      if (e instanceof ApiError && e.code === 'price_unavailable') { this.marketLive = false; return; }
      throw e;
    }
    this.n.probes++;
    this.n.sinceStatus++;
    if (resp.best) this.n.quotes++; else this.n.noQuote++;
    const now = Date.now();
    const v = evaluate({ cellKey: cell.key, contract, up: cell.up, K: Number(strike), lengthS: cell.lengthS, S, sigma, at: now, resp }, this.entry);
    this.scanner.record(cell, v.edge, now);
    this.reasons[v.reason] = (this.reasons[v.reason] ?? 0) + 1;
    if (v.opp) {
      this.n.opps++;
      await this.trade(v.opp);
    }
  }

  // ---------------------------------------------------------------- trading

  /** Trades are serialized so sizing always sees every earlier reservation. */
  private trade(opp: Opportunity): Promise<void> {
    const run = this.tradeLock.then(() => this.doTrade(opp));
    this.tradeLock = run.catch(() => {});
    return run;
  }

  private async doTrade(seen: Opportunity): Promise<void> {
    const { log, broker, cfg, feed } = this.d;
    if (!this.running) return;
    const now = Date.now();
    const key = contractKey(seen.contract);
    const skip = (why: string, extra: Record<string, unknown> = {}) => {
      this.n.skipped++;
      this.reasons[`skip:${why}`] = (this.reasons[`skip:${why}`] ?? 0) + 1;
      log.debug('trade_skipped', { why, contract: key, edge: +seen.edge.toFixed(4), ...extra });
    };
    if (now - seen.at > cfg.entry.maxQuoteAgeMs) return skip('stale_observation', { age_ms: now - seen.at });
    if (this.inMovePause(now)) return skip('move_pause');
    const blockers = this.bank.blockers(now);
    if (blockers.length) return skip(blockers.join(','));

    // Re-price at the latest spot: the scan's spot predates the price request, and makers quote off the live one.
    const spot = feed.last();
    if (!spot || now - spot.t > cfg.entry.maxRecheckSpotAgeMs) return skip('spot_not_fresh', { spot_age_ms: spot ? now - spot.t : null });
    const re = recheck(seen, spot.p, this.entry);
    if (!re.opp) {
      return skip(`recheck_${re.reason}`, { S_scan: seen.S, S_now: spot.p, edge_now: re.edge === null ? null : +re.edge.toFixed(4) });
    }
    const opp = re.opp;
    const sz = this.bank.size(opp, key, now);
    if (sz.n < 1) return skip(`size:${sz.binding}`, { caps: sz.caps });

    const req: RfqRequest = {
      client_rfq_id: randomUUID(), mode: 'instant', side: 'buy_yes', contract: opp.contract, size: sz.n, limit_price: opp.limit,
    };
    const costMax = sz.n * opp.limit * 1000;
    const T = now + opp.lengthS * 1000 + 1500;
    const pend: Pending = { req, at: now, up: opp.up, T, costMicro: costMax, q: opp.q, qCons: opp.qCons, edge: opp.edge, sigma: opp.sigma, S: opp.S, lengthS: opp.lengthS };
    this.bank.reserve(req.client_rfq_id, opp.up, T, costMax);
    this.bank.onAttempt(key, now);
    this.st.pending[req.client_rfq_id] = pend;
    this.st.stats.orders++;
    this.persist(true);
    log.info('order', {
      contract: key, size: sz.n, limit: opp.limit, best: opp.best, qCons: +opp.qCons.toFixed(4), q: +opp.q.toFixed(4),
      edge: +opp.edge.toFixed(4), sigma: +opp.sigma.toFixed(3), S: opp.S, binding: sz.binding, mode: cfg.mode,
      S_scan: seen.S, edge_scan: +seen.edge.toFixed(4), quote_age_ms: now - seen.at,
    });

    let resolved = true;
    try {
      const res = await broker.buy(req, opp);
      this.applyRfqResult(res, pend);
    } catch (e) {
      if (isTransport(e)) {
        resolved = false; // outcome unknown: keep the reservation until positions reconciliation finds it
        log.warn('order_outcome_unknown', { client_rfq_id: req.client_rfq_id, err: String((e as Error).message) });
      } else {
        this.onError('rfq', e);
        if (e instanceof ApiError && e.code === 'insufficient_funds') await this.guard('account', () => this.syncAccount());
      }
    } finally {
      if (resolved) {
        delete this.st.pending[req.client_rfq_id];
        this.bank.release(req.client_rfq_id);
      }
      this.persist(true);
    }
  }

  private applyRfqResult(res: RfqResponse, p: Pending): void {
    const { log } = this.d;
    for (const f of res.fills) this.registerFill(f, p);
    const filled = res.fills.reduce((s, f) => s + f.size, 0);
    if (filled > 0) this.bank.onOrderFilled();
    if (filled === 0) {
      log.info('order_unfilled', { status: res.status, code: res.reason?.code, rule: res.reason?.rule, cause: res.reason?.cause });
    } else {
      const cost = res.fills.reduce((s, f) => s + f.price * f.size * 1000, 0);
      log.info('FILLED', {
        status: res.status, contracts: filled, of: res.requested_size, cost_usd: usd(cost),
        avg_price: +(cost / filled / 1e6).toFixed(4), expected_pnl_usd: usd(res.fills.reduce((s, f) => s + (p.qCons - f.price / 1000) * f.size * 1e6, 0)),
        expiry: new Date(res.fills[0].contract.legs[0].T).toISOString().slice(11, 23),
      });
    }
  }

  private registerFill(f: Fill, p: Pending): void {
    if (this.st.open[f.fill_id] || this.st.settled.includes(f.fill_id)) return;
    const leg = f.contract.legs[0];
    const cost = f.price * f.size * 1000;
    const rec: OurFill = {
      fillId: f.fill_id, rfqId: f.rfq_id, clientRfqId: f.client_rfq_id, contractId: f.contract_id, up: leg.op === '>=',
      strike: leg.strike, T: leg.T, lengthS: p.lengthS, price: f.price, size: f.size, costMicro: cost,
      q: p.q, qCons: p.qCons, edge: p.qCons - f.price / 1000, sigma: p.sigma, S: p.S, filledAt: f.filled_at,
    };
    this.st.open[f.fill_id] = rec;
    this.st.stats.fills++;
    this.st.stats.contracts += f.size;
    this.st.stats.costMicro += cost;
    this.st.stats.expectedPnlMicro += Math.round(rec.edge * f.size * 1e6);
    this.bank.onFill(f.fill_id, rec.up, leg.T, cost, contractKey(p.req.contract));
    this.d.store.record('fill', { ...rec });
  }

  // ---------------------------------------------------------------- sync

  private async syncAccount(): Promise<void> {
    const a = await this.d.broker.account();
    const r = this.bank.updateAccount(a);
    if (r === 'halted') this.d.log.error('HALT', { ...this.bank.halted });
    this.logBreaches();
    if (r === 'day_rolled') this.d.log.info('utc_day_rolled', { utc_day: a.utc_day, equity_usd: usd(this.bank.equityMicro) });
    this.persist();
  }

  private async syncPositions(): Promise<void> {
    const rows = await this.d.broker.openPositions();
    this.bank.syncOpen(rows.map((r) => ({ fillId: r.fillId, up: r.up, T: r.T, costMicro: r.costMicro })));
    // Reconcile orders whose response we never got: their fills carry our client_rfq_id.
    const now = Date.now();
    for (const [id, p] of Object.entries(this.st.pending)) {
      const found = rows.filter((r) => r.clientRfqId === id);
      if (found.length) {
        for (const r of found) this.registerFill(r.fill, p);
        this.d.log.info('order_reconciled', { client_rfq_id: id, fills: found.length });
      } else if (now - p.at < 60_000) {
        continue; // may still be in flight
      } else {
        this.d.log.info('order_dropped_unfilled', { client_rfq_id: id });
      }
      delete this.st.pending[id];
      this.bank.release(id);
    }
    // A fill long past expiry that is no longer open on the exchange, whose settlement we never saw (e.g. it
    // scrolled out of the history window while the bot was down): stop tracking it. Equity is still exact.
    const listed = new Set(rows.map((r) => r.fillId));
    for (const [fid, f] of Object.entries(this.st.open)) {
      if (!listed.has(fid) && now > f.T + 6 * 3_600_000) {
        delete this.st.open[fid];
        this.d.log.warn('stale_open_fill_dropped', { fillId: fid, expired: new Date(f.T).toISOString() });
      }
    }
    this.persist();
  }

  private async pollSettlements(): Promise<void> {
    const ids = new Set(Object.keys(this.st.open));
    if (!ids.size) return;
    const setts = await this.d.broker.settlements(ids);
    for (const s of setts) this.applySettlement(s);
    if (setts.length) this.persist();
  }

  private applySettlement(s: Settlement): void {
    const rec = this.st.open[s.fill_id];
    if (!rec) return;
    const { log } = this.d;
    const st = this.st.stats;
    const pnl = s.payout - rec.costMicro;
    st.settled++;
    st.payoutMicro += s.payout;
    st.settledCostMicro += rec.costMicro;
    if (s.outcome === 'win') st.wins++; else if (s.outcome === 'loss') st.losses++; else st.voids++;
    delete this.st.open[s.fill_id];
    this.st.settled.push(s.fill_id);
    this.bank.onSettled(s.fill_id);
    this.d.store.record('settlement', { fillId: s.fill_id, outcome: s.outcome, payout: s.payout, cost: rec.costMicro, pnl, qCons: rec.qCons, price: rec.price, settle: s.settlement_price?.price ?? null });
    log.info(s.outcome === 'win' ? 'SETTLED_WIN' : s.outcome === 'loss' ? 'SETTLED_LOSS' : 'SETTLED_VOID', {
      contract: `${rec.up ? 'Up' : 'Down'} ${rec.strike} x${rec.size}`, paid: rec.price, qCons: +rec.qCons.toFixed(3),
      pnl_usd: usd(pnl), settle_price: s.settlement_price?.price,
    });
    if (s.outcome !== 'no_result' && this.bank.recordOutcome(rec.qCons, s.outcome === 'win')) {
      log.error('HALT', { ...this.bank.halted });
    }
    this.logBreaches();
  }

  private logBreaches(): void {
    for (const b of this.bank.takeBreaches()) this.d.log.warn('BREAKER_IGNORED', { ...b, why: 'risk.neverHalt is on, still trading' });
  }

  private async checkMarket(): Promise<void> {
    const s = await this.d.http.marketStatus();
    const mine = s.find((x) => x.asset === this.d.instrument.asset);
    const live = mine?.status === 'live';
    if (live !== this.marketLive) this.d.log.info('market_status', { asset: this.d.instrument.asset, status: mine?.status ?? 'missing' });
    this.marketLive = live;
  }

  // ---------------------------------------------------------------- reporting

  status(): void {
    const { log, vol, feed, cfg } = this.d;
    const st = this.st.stats;
    const o = this.bank.openSummary();
    const now = Date.now();
    const rate = this.n.sinceStatus / Math.max(1, (now - this.lastStatusAt) / 1000);
    this.n.sinceStatus = 0;
    this.lastStatusAt = now;
    const rz = vol.rangeZ(cfg.risk.movePauseWindowS, now);
    const z = this.bank.calibrationZ();
    log.info('STATUS', {
      equity: usd(this.bank.equityMicro), avail: usd(this.bank.availableMicro), today: usd(this.bank.profitTodayMicro),
      peak: usd(this.bank.peakEquityMicro), open: `${o.count} fills $${usd(o.costMicro)} (up $${usd(o.upMicro)} / down $${usd(o.downMicro)})`,
      fills: st.fills, settled: `${st.wins}W/${st.losses}L/${st.voids}V`, realized: usd(st.payoutMicro - st.settledCostMicro),
      expected_all: usd(st.expectedPnlMicro), calib_z: z === null ? '-' : z.toFixed(2),
      scan_per_s: rate.toFixed(1), quoted: `${this.n.quotes}/${this.n.probes}`, opps: this.n.opps,
      spot: feed.last()?.p, vol: Object.fromEntries(Object.entries(vol.snapshot()).map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(3) : v])),
      sigma_1m: +vol.sigmaFor(60).toFixed(3), range_z: rz === null ? '-' : +rz.toFixed(2),
      blocked: this.scanBlock() ?? (this.bank.blockers().join(',') || 'no'),
      ...(cfg.risk.neverHalt ? { halts: 'off' } : {}),
    });
    log.debug('scan_detail', { reasons: this.reasons, top: this.scanner.top(6) });
  }
}
