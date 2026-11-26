// Configuration: defaults below, optionally overridden by config.json (deep-merged), then env vars and CLI flags.
import { existsSync, readFileSync } from 'node:fs';
import type { VolConfig } from './market/vol.ts';

export type Mode = 'mock' | 'paper' | 'live';

export interface Config {
  mode: Mode;
  apiKey: string | null;
  api: { base: string; timeoutMs: number; rfqTimeoutMs: number; readPerSec: number };
  market: { asset: string; source: string; binanceWs: string; binanceRest: string; maxSpotAgeMs: number; statusPollS: number };
  scan: {
    pricePerSec: number; priceBurst: number; concurrency: number; probeSize: number;
    lengthsS: number[]; moneyness: number[]; sides: ('up' | 'down')[];
  };
  vol: VolConfig;
  model: { volBand: number; tailFloor: number };
  entry: {
    minEdge: number; minEvPerDollar: number; minPrice: number; maxPrice: number;
    /** drop a quote older than this when it is about to be traded (ms) */
    maxQuoteAgeMs: number;
    /** the latest spot trade used for the pre-order re-check must be at most this old, by exchange trade time (ms) */
    maxRecheckSpotAgeMs: number;
  };
  risk: {
    kellyFraction: number; maxStakeFracPerTrade: number; maxContractsPerTrade: number;
    maxOpenRiskFrac: number; maxSideRiskFrac: number; maxExpiryBucketRiskFrac: number; expiryBucketS: number;
    maxTradesPerMin: number; maxOrdersPerMin: number; sameContractCooldownS: number; cashReserveFrac: number;
    dailyLossFrac: number; maxDrawdownFrac: number; minEquityUsd: number;
    calibrationWindow: number; calibrationMinTrades: number; calibrationHaltZ: number; neverHalt: boolean;
    movePauseWindowS: number; movePauseZ: number; movePauseS: number;
  };
  ops: { stateDir: string; logDir: string; statusEveryS: number; accountPollS: number; positionsPollS: number; settlementPollS: number; consoleLevel: 'debug' | 'info' | 'warn' };
  paper: { startingUsd: number };
  mock: { startingUsd: number; simSpot: boolean };
  /** run for this many seconds then exit (0 = forever) */
  durationS: number;
  checkOnly: boolean;
}

export const DEFAULTS: Omit<Config, 'mode' | 'apiKey' | 'durationS' | 'checkOnly'> = {
  api: { base: 'https://agentic-api.omnibook.xyz/v1', timeoutMs: 8000, rfqTimeoutMs: 15000, readPerSec: 2 },
  market: {
    asset: 'BTCUSDT', source: 'binance-usdm-perp',
    binanceWs: 'wss://fstream.binance.com/market/ws', binanceRest: 'https://fapi.binance.com',
    maxSpotAgeMs: 3000, statusPollS: 10,
  },
  scan: {
    pricePerSec: 8, priceBurst: 16, concurrency: 4, probeSize: 20,
    lengthsS: [60, 120, 180, 300, 600, 900, 1800, 3600],
    moneyness: [-0.8, -0.4, 0.3, 0.6, 0.9, 1.2, 1.5],
    sides: ['up', 'down'],
  },
  vol: {
    vfastHalfLifeS: 30, fastHalfLifeS: 300, slowHalfLifeS: 3600, fastWeightShort: 0.7, fastWeightLong: 0.35,
    burstReversionS: 120, floor: 0.15, cap: 3.0, maxAbsRet1s: 0.005,
  },
  model: { volBand: 0.15, tailFloor: 0.05 },
  entry: { minEdge: 0.03, minEvPerDollar: 0.05, minPrice: 0.15, maxPrice: 0.9, maxQuoteAgeMs: 1000, maxRecheckSpotAgeMs: 1000 },
  risk: {
    kellyFraction: 0.25,          // quarter Kelly on the conservative win probability
    maxStakeFracPerTrade: 0.03,   // premium per trade <= 3% of equity
    maxContractsPerTrade: 50,
    maxOpenRiskFrac: 0.30,        // premium in open positions <= 30% of equity
    maxSideRiskFrac: 0.20,        // ... per direction (Up bets are correlated with each other)
    maxExpiryBucketRiskFrac: 0.06, // ... same direction, expiring within the same window (correlated: they win or lose together)
    expiryBucketS: 120,
    maxTradesPerMin: 6,           // orders that filled (risk)
    maxOrdersPerMin: 20,          // attempts incl. rejected ones (they carry no risk; spam guard)
    sameContractCooldownS: 20,
    cashReserveFrac: 0.05,        // always keep 5% of equity in cash
    dailyLossFrac: 0.20,          // stop for the UTC day after losing 20% of the day's starting equity
    maxDrawdownFrac: 0.40,        // halt (manual reset) after a 40% drawdown from peak equity
    minEquityUsd: 1,
    calibrationWindow: 80, calibrationMinTrades: 25, calibrationHaltZ: 3.0,
    neverHalt: false,             // true: drawdown/calibration halts and the daily loss stop only log a warning, trading goes on
    // pause new orders for movePauseS after the price range over movePauseWindowS exceeds movePauseZ slow-vol sd
    movePauseWindowS: 30, movePauseZ: 3.0, movePauseS: 60,
  },
  ops: { stateDir: 'state', logDir: 'logs', statusEveryS: 30, accountPollS: 5, positionsPollS: 30, settlementPollS: 6, consoleLevel: 'info' },
  paper: { startingUsd: 100 },
  mock: { startingUsd: 100, simSpot: false },
};

type Json = Record<string, unknown>;
function merge(base: Json, over: Json): Json {
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = base[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && b && typeof b === 'object' && !Array.isArray(b) ? merge(b as Json, v as Json) : v;
  }
  return out;
}

function flag(argv: string[], name: string): string | undefined {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (hit === undefined) return undefined;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : 'true';
}

export function loadConfig(argv = process.argv.slice(2), env = process.env): Config {
  if (existsSync('.env')) {
    try { process.loadEnvFile('.env'); } catch { /* malformed .env: ignore, env vars still apply */ }
  }
  const path = flag(argv, 'config') ?? env.OMNIBOOK_CONFIG ?? 'config.json';
  let file: Json = {};
  if (existsSync(path)) file = JSON.parse(readFileSync(path, 'utf8')) as Json;
  const merged = merge(DEFAULTS as unknown as Json, file) as unknown as Config;

  const mode = (flag(argv, 'mode') ?? env.OMNIBOOK_MODE ?? (file.mode as string | undefined) ?? 'mock') as Mode;
  const cfg: Config = {
    ...merged,
    mode,
    apiKey: env.AGENTIC_EXCHANGE_API_KEY?.trim() || null,
    durationS: Number(flag(argv, 'duration') ?? 0),
    checkOnly: flag(argv, 'check') === 'true',
  };
  if (env.OMNIBOOK_API_BASE) cfg.api.base = env.OMNIBOOK_API_BASE;
  if (flag(argv, 'sim-spot') === 'true') cfg.mock.simSpot = true;
  const neverHalt = flag(argv, 'never-halt');
  if (neverHalt !== undefined) cfg.risk.neverHalt = neverHalt === 'true';
  validate(cfg);
  return cfg;
}

export function validate(c: Config): void {
  const bad: string[] = [];
  const frac = (v: number, name: string) => { if (!(v > 0 && v <= 1)) bad.push(`${name} must be in (0, 1]`); };
  if (!['mock', 'paper', 'live'].includes(c.mode)) bad.push(`mode must be mock, paper or live`);
  if ((c.mode === 'paper' || c.mode === 'live') && !c.apiKey) bad.push(`mode ${c.mode} needs AGENTIC_EXCHANGE_API_KEY`);
  if (c.apiKey && !/^aex_[A-Za-z0-9_-]+$/.test(c.apiKey)) bad.push('AGENTIC_EXCHANGE_API_KEY does not look like an Omnibook key (aex_...)');
  if (!(c.scan.pricePerSec > 0 && c.scan.pricePerSec <= 20)) bad.push('scan.pricePerSec must be in (0, 20] (exchange limit)');
  if (!(c.scan.priceBurst >= 1 && c.scan.priceBurst <= 40)) bad.push('scan.priceBurst must be in [1, 40]');
  if (!(c.scan.probeSize >= 1)) bad.push('scan.probeSize must be >= 1');
  for (const L of c.scan.lengthsS) if (!(Number.isInteger(L) && L % 60 === 0 && L >= 60 && L <= 86400)) bad.push(`scan.lengthsS: ${L} is not a whole minute in [60, 86400] s`);
  if (!c.scan.sides.length || c.scan.sides.some((s) => s !== 'up' && s !== 'down')) bad.push('scan.sides must be a non-empty subset of [up, down]');
  if (!(c.model.volBand >= 0 && c.model.volBand < 0.9)) bad.push('model.volBand must be in [0, 0.9)');
  if (!(c.model.tailFloor >= 0 && c.model.tailFloor < 0.5)) bad.push('model.tailFloor must be in [0, 0.5)');
  if (!(c.entry.minEdge > 0)) bad.push('entry.minEdge must be > 0');
  if (!(c.entry.minPrice >= 0.001 && c.entry.maxPrice <= 0.999 && c.entry.minPrice < c.entry.maxPrice)) bad.push('entry.minPrice/maxPrice must satisfy 0.001 <= min < max <= 0.999');
  if (!(c.entry.maxQuoteAgeMs >= 100 && c.entry.maxQuoteAgeMs <= 10_000)) bad.push('entry.maxQuoteAgeMs must be in [100, 10000]');
  if (!(c.entry.maxRecheckSpotAgeMs >= 100 && c.entry.maxRecheckSpotAgeMs <= 10_000)) bad.push('entry.maxRecheckSpotAgeMs must be in [100, 10000]');
  const r = c.risk;
  frac(r.kellyFraction, 'risk.kellyFraction'); frac(r.maxStakeFracPerTrade, 'risk.maxStakeFracPerTrade');
  frac(r.maxOpenRiskFrac, 'risk.maxOpenRiskFrac'); frac(r.maxSideRiskFrac, 'risk.maxSideRiskFrac');
  frac(r.maxExpiryBucketRiskFrac, 'risk.maxExpiryBucketRiskFrac'); frac(r.dailyLossFrac, 'risk.dailyLossFrac');
  frac(r.maxDrawdownFrac, 'risk.maxDrawdownFrac');
  if (!(r.cashReserveFrac >= 0 && r.cashReserveFrac < 1)) bad.push('risk.cashReserveFrac must be in [0, 1)');
  if (!(r.maxContractsPerTrade >= 1)) bad.push('risk.maxContractsPerTrade must be >= 1');
  if (!(r.maxTradesPerMin >= 1)) bad.push('risk.maxTradesPerMin must be >= 1');
  if (!(r.maxOrdersPerMin >= r.maxTradesPerMin && r.maxOrdersPerMin <= 600)) bad.push('risk.maxOrdersPerMin must be in [maxTradesPerMin, 600]');
  if (!(r.movePauseWindowS >= 5 && r.movePauseWindowS <= 300)) bad.push('risk.movePauseWindowS must be in [5, 300]');
  if (!(r.movePauseZ > 0)) bad.push('risk.movePauseZ must be > 0');
  if (!(r.movePauseS >= 0)) bad.push('risk.movePauseS must be >= 0');
  if (typeof r.neverHalt !== 'boolean') bad.push('risk.neverHalt must be true or false');
  const v = c.vol;
  if (!(v.vfastHalfLifeS > 0 && v.vfastHalfLifeS < v.fastHalfLifeS && v.fastHalfLifeS < v.slowHalfLifeS)) bad.push('vol half-lives must satisfy 0 < vfast < fast < slow');
  if (!(v.burstReversionS > 0)) bad.push('vol.burstReversionS must be > 0');
  if (bad.length) throw new Error('invalid configuration:\n  - ' + bad.join('\n  - '));
}
