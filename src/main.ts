// Entry point. Modes: mock (local simulated exchange, no key), paper (real prices, simulated fills), live.
//   node src/main.ts --mode=mock [--duration=600] [--sim-spot]
//   node src/main.ts --check            readiness report (connectivity, catalog, account, a few price checks)
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, type Config } from './config.ts';
import { Bot } from './bot.ts';
import { ExchangeBroker, PaperBroker } from './broker/broker.ts';
import { lengthContract, strikeFor, strikeGrid, type Instrument, type StrikeGrid } from './exchange/contracts.ts';
import { ApiError, OmnibookHttp } from './exchange/http.ts';
import type { Catalog } from './exchange/types.ts';
import { BinanceTradeFeed, SimFeed, binanceCloses, omnibookRecentTicks, type SpotFeed } from './market/feeds.ts';
import { VolModel } from './market/vol.ts';
import { fairValue } from './model/pricing.ts';
import { MockExchange } from './sim/mock.ts';
import { StateStore } from './state.ts';
import { sleep } from './util/async.ts';
import { Logger } from './util/log.ts';
import { usd } from './util/num.ts';

function checkCatalog(cat: Catalog, cfg: Config): { instrument: Instrument; problems: string[] } {
  const problems: string[] = [];
  const src = cat.sources.find((s) => s.id === cfg.market.source);
  const asset = src?.assets.find((a) => a.asset === cfg.market.asset);
  if (!src || !asset) problems.push(`${cfg.market.asset} on ${cfg.market.source} is not listed in the catalog`);
  if (!cat.capabilities.exact_expiry?.available) problems.push('exact expiry (length_s legs) is not available');
  if (!(cat.capabilities.sides ?? ['buy_yes']).includes('buy_yes')) problems.push('side buy_yes is not offered');
  if (!(cat.capabilities.rfq_modes ?? ['instant']).includes('instant')) problems.push('instant RFQs are not offered');
  const lim = cat.limits.price;
  if (lim && cfg.scan.pricePerSec > lim.per_second) problems.push(`scan.pricePerSec ${cfg.scan.pricePerSec} exceeds the exchange limit ${lim.per_second}/s`);
  const ee = cat.capabilities.exact_expiry;
  if (ee) for (const L of cfg.scan.lengthsS) if (L < ee.length_min_s || L > ee.length_max_s || L % ee.length_step_s) problems.push(`length ${L}s outside exact-expiry rules`);
  return { instrument: { asset: asset?.asset ?? cfg.market.asset, source: src?.id ?? cfg.market.source, tickSize: asset?.tick_size ?? '0.10' }, problems };
}

/** Synthetic 1-minute history for the simulated feed, so the vol model starts seeded. */
function simCloses(end: number, vol: number, n: number): { t: number; p: number }[] {
  const out: { t: number; p: number }[] = [];
  const sd = vol * Math.sqrt(60 / 31_536_000);
  let p = end;
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  for (let i = 0; i < n; i++) {
    out.unshift({ t: now - i * 60_000, p });
    const z = Math.sqrt(-2 * Math.log(Math.random() || 1e-12)) * Math.cos(2 * Math.PI * Math.random());
    p = p / Math.exp(sd * z);
  }
  return out;
}

/**
 * Seed the vol model: 1 m Binance closes for the slow estimate, then Omnibook's public per-second history (last 15 min,
 * same Binance perp source) so the fast estimates and the 2-minute readiness gate are satisfied without waiting.
 */
async function seedVol(cfg: Config, feed: SpotFeed, vol: VolModel, log: Logger): Promise<void> {
  if (feed instanceof SimFeed) { vol.seed(simCloses(60_000, 0.5, 240)); return; }
  let ticks: { t: number; p: number }[] = [];
  try { ticks = await omnibookRecentTicks(cfg.api.base, cfg.market.asset, 900); } catch (e) { log.warn('warm_start_ticks_failed', { err: String(e) }); }
  try {
    const cut = ticks.length ? ticks[0].t : Infinity;
    vol.seed((await binanceCloses(cfg.market.binanceRest, cfg.market.asset, 240)).filter((c) => c.t <= cut));
  } catch (e) {
    log.warn('vol_seed_failed', { err: String(e), note: 'the slow estimate will build from live data' });
  }
  for (const x of ticks) vol.onTrade(x.t, x.p);
  const s = vol.snapshot();
  log.info('vol_seeded', { warm_seconds: ticks.length, ready: vol.ready(), vfast: +s.vfast.toFixed(3), fast: +s.fast.toFixed(3), slow: +s.slow.toFixed(3) });
}

async function readiness(cfg: Config, http: OmnibookHttp, feed: SpotFeed, vol: VolModel, instrument: Instrument, grid: StrikeGrid, log: Logger): Promise<void> {
  const ok = (m: string) => console.log(`  ok    ${m}`);
  const bad = (m: string) => console.log(`  FAIL  ${m}`);
  console.log(`\nReadiness check (mode ${cfg.mode})`);
  const last = feed.last();
  if (last) ok(`spot feed ${feed.name}: ${last.p} (${Date.now() - last.rx} ms old)`); else bad('no spot price received');
  const s = vol.snapshot();
  ok(`vol fast ${s.fast.toFixed(3)} slow ${s.slow.toFixed(3)} → 1m ${vol.sigmaFor(60).toFixed(3)}, 1h ${vol.sigmaFor(3600).toFixed(3)}`);
  const ms = await http.marketStatus().catch((e) => { bad(`market status: ${e}`); return []; });
  const mine = ms.find((m) => m.asset === instrument.asset);
  if (mine) (mine.status === 'live' ? ok : bad)(`market ${instrument.asset}: ${mine.status}`);
  if (!http.hasKey) { console.log('  --    no API key: skipping account and price checks (set AGENTIC_EXCHANGE_API_KEY)\n'); return; }
  try {
    const a = await http.account();
    ok(`account: available $${usd(a.available)}, locked $${usd(a.locked)}, today $${usd(a.profit_today)}, all-time $${usd(a.profit_all_time)}`);
    const pos = await http.allPositions();
    ok(`open positions: ${pos.length}`);
  } catch (e) { bad(`account: ${e instanceof ApiError ? e.message : e}`); return; }
  if (!last) return;
  for (const [L, m, up] of [[300, 0, true], [120, 0.9, true], [120, 0.9, false], [600, 0.6, true]] as const) {
    const sigma = vol.sigmaFor(L);
    const strike = strikeFor(last.p, sigma, L, m, up, grid);
    const c = lengthContract(instrument, up, strike, L);
    try {
      const r = await http.price(c, cfg.scan.probeSize);
      const f = fairValue(last.p, Number(strike), sigma, L, up, cfg.model.volBand, cfg.model.tailFloor);
      const b = r.best ? `best ${r.best.price} x${r.best.available_size}, levels ${r.sweep?.levels.length ?? 0}, edge vs qCons ${(f.qCons - r.best.price / 1000).toFixed(3)}` : 'no quote';
      ok(`price ${up ? 'Up' : 'Down'} ${strike} ${L}s: fair ${f.q.toFixed(3)} (cons ${f.qCons.toFixed(3)}) → ${b}`);
    } catch (e) { bad(`price check: ${e instanceof ApiError ? e.message : e}`); }
  }
  log.info('readiness_done');
  console.log('');
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = new Logger(cfg.ops.logDir, cfg.ops.consoleLevel, cfg.checkOnly ? `check-${cfg.mode}` : cfg.mode);
  log.info('starting', { mode: cfg.mode, key: cfg.apiKey ? 'set' : 'none', api: cfg.mode === 'mock' ? 'local mock exchange' : cfg.api.base });

  const feed: SpotFeed = cfg.mode === 'mock' && cfg.mock.simSpot ? new SimFeed(60_000, 0.5, 0.1) : new BinanceTradeFeed(cfg.market.binanceWs, cfg.market.asset, log);
  const vol = new VolModel(cfg.vol);
  await seedVol(cfg, feed, vol, log); // history first, so live trades arrive after it in time order
  feed.onTrade((t, p) => vol.onTrade(t, p));
  feed.start();

  let base = cfg.api.base;
  let key = cfg.apiKey;
  let mock: MockExchange | null = null;
  if (cfg.mode === 'mock') {
    mock = new MockExchange({ feed, startingUsd: cfg.mock.startingUsd, log });
    base = await mock.start();
    key = 'aex_demo_mock_key_for_local_testing_only';
    log.info('mock_exchange_started', { base, starting_usd: cfg.mock.startingUsd, makers: ['house', 'hi-vol (misprices ITM)', 'bear (-3 bps)'] });
  }
  const http = new OmnibookHttp({
    base, key, timeoutMs: cfg.api.timeoutMs, rfqTimeoutMs: cfg.api.rfqTimeoutMs,
    priceRate: cfg.scan.pricePerSec, priceBurst: cfg.scan.priceBurst, rfqRate: 2, readRate: cfg.api.readPerSec,
  });

  const cat = await http.catalog();
  const { instrument, problems } = checkCatalog(cat, cfg);
  if (problems.length) {
    log.error('catalog_check_failed', { problems });
    feed.stop(); mock?.stop();
    process.exit(2);
  }
  const grid = strikeGrid(instrument.tickSize);

  const t0 = Date.now();
  while (!feed.last() && Date.now() - t0 < 20_000) await sleep(200);
  if (!feed.last()) log.warn('no_spot_yet', { feed: feed.name, note: 'scanning stays paused until prices arrive' });

  if (cfg.checkOnly) {
    await sleep(3000);
    await readiness(cfg, http, feed, vol, instrument, grid, log);
    feed.stop(); mock?.stop();
    process.exit(0);
  }

  // The mock exchange is in-memory and starts fresh each run, so mock bot state must too.
  if (cfg.mode === 'mock') rmSync(join(cfg.ops.stateDir, 'mock-state.json'), { force: true });
  const store = new StateStore(cfg.ops.stateDir, cfg.mode);
  const broker = cfg.mode === 'paper'
    ? new PaperBroker(feed, cfg.market.binanceRest, cfg.market.asset, cfg.ops.stateDir, cfg.paper.startingUsd)
    : new ExchangeBroker(http);
  const bot = new Bot({ cfg, http, broker, feed, vol, log, store, instrument, grid });
  const r = cfg.risk;
  log.info('risk_limits', {
    kelly: r.kellyFraction, stake_per_trade: `${100 * r.maxStakeFracPerTrade}%`, open_risk: `${100 * r.maxOpenRiskFrac}%`,
    per_side: `${100 * r.maxSideRiskFrac}%`, expiry_cluster: `${100 * r.maxExpiryBucketRiskFrac}%`, daily_stop: `-${100 * r.dailyLossFrac}%`,
    drawdown_halt: `-${100 * r.maxDrawdownFrac}%`, trades_per_min: r.maxTradesPerMin,
    halts: r.neverHalt ? 'OFF (neverHalt): breakers only log BREAKER_IGNORED' : 'on',
    entry: `edge >= ${cfg.entry.minEdge} vs conservative fair, price ${cfg.entry.minPrice}-${cfg.entry.maxPrice}`,
  });

  let stopping = false;
  const shutdown = async (why: string, code = 0): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info('shutdown', { why });
    await bot.stop();
    feed.stop();
    if (mock) {
      log.info('mock_summary', {
        price_checks: mock.stats.prices, rfqs: mock.stats.rfqs, fills: mock.stats.fills, settlements: mock.stats.settlements,
        maker_pnl_usd: Object.fromEntries(['house', 'hi-vol', 'bear'].map((n, i) => [n, usd(mock!.stats.makerPnlMicro[i] ?? 0)])),
      });
      mock.stop();
    }
    process.exit(code);
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  if (cfg.durationS > 0) setTimeout(() => { void shutdown('duration elapsed'); }, cfg.durationS * 1000);

  const fatal = await bot.run();
  await shutdown(fatal ? `fatal: ${fatal}` : 'stopped', fatal ? 1 : 0);
}

main().catch((e) => {
  console.error('fatal:', e instanceof Error ? e.message : e);
  process.exit(1);
});
