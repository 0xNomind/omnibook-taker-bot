// Backtest the taker's decision + money management on recorded public prints (data not included in the repo).
// Each print shows a price some maker really sold a contract at, at a known time, so it is a lower bound on what the
// scanner would have seen. We replay them in time order through the bot's own evaluate() and Bankroll, take at most
// the print's size, and settle with the exchange's rules (exact: last Binance trade before T; legacy: 1m close).
//   node src/backtest/prints.ts [--data=DIR] [--start=100] [--sweep]
//   DIR holds trades.jsonl, fillpx.json, settle_exact.json and bn_klines.json (default research/data).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULTS } from '../config.ts';
import { Bankroll } from '../risk/bankroll.ts';
import { evaluate, type EntryParams } from '../strategy/decide.ts';
import { VolModel } from '../market/vol.ts';
import type { AccountSnapshot, RequestContract } from '../exchange/types.ts';

interface Print { contract: { legs: { T: number; op: '>=' | '<='; strike: string }[] }; filled_at: number; price: number; size: number }

const arg = (n: string, d: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1] ?? d;
const DATA = arg('data', 'research/data');
const START_USD = Number(arg('start', '100'));

const prints = readFileSync(join(DATA, 'trades.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Print);
const paths = JSON.parse(readFileSync(join(DATA, 'fillpx.json'), 'utf8')) as Record<string, { path: [number, string][] }>;
const exact = JSON.parse(readFileSync(join(DATA, 'settle_exact.json'), 'utf8')) as Record<string, { price: string }>;
const klines = JSON.parse(readFileSync(join(DATA, 'bn_klines.json'), 'utf8')) as [number, string, string, string, string][];
const closeAt = new Map(klines.map((k) => [k[0] + 60_000, Number(k[4])]));

interface Ev { at: number; S: number; K: number; up: boolean; T: number; lengthS: number; price: number; size: number; settle: number }
const events: Ev[] = [];
for (const p of prints) {
  const leg = p.contract.legs[0];
  const path = paths[String(p.filled_at)]?.path;
  if (!path) continue;
  const before = path.filter(([d]) => d < 0);
  if (!before.length) continue;
  const settle = leg.T % 60_000 === 0 ? closeAt.get(leg.T) : exact[String(leg.T)] ? Number(exact[String(leg.T)].price) : undefined;
  if (settle === undefined) continue;
  events.push({
    at: p.filled_at, S: Number(before[before.length - 1][1]), K: Number(leg.strike), up: leg.op === '>=', T: leg.T,
    lengthS: Math.round((leg.T - p.filled_at) / 1000), price: p.price, size: p.size, settle,
  });
}
events.sort((a, b) => a.at - b.at);

interface Result { taken: number; contracts: number; costMicro: number; pnlMicro: number; wins: number; expWins: number; maxDdFrac: number; finalMicro: number; halted: string | null; byBucket: Record<string, { n: number; pnl: number }> }

function run(entry: EntryParams, risk = DEFAULTS.risk): Result {
  const vol = new VolModel(DEFAULTS.vol);
  const bank = new Bankroll(risk, { peakEquityMicro: 0, halted: null, calib: [] });
  let avail = START_USD * 1e6;
  let dayStart = avail;
  let day = '';
  const open: { id: string; T: number; up: boolean; K: number; size: number; cost: number; settle: number; q: number }[] = [];
  const r: Result = { taken: 0, contracts: 0, costMicro: 0, pnlMicro: 0, wins: 0, expWins: 0, maxDdFrac: 0, finalMicro: 0, halted: null, byBucket: {} };
  let peak = avail;
  let ki = 0;
  const snap = (now: number): AccountSnapshot => {
    const d = new Date(now).toISOString().slice(0, 10);
    const locked = open.reduce((s, o) => s + o.cost, 0);
    if (d !== day) { day = d; dayStart = avail + locked; }
    return { account_id: 'bt', as_of: now, utc_day: day, available: avail, locked, profit_today: avail + locked - dayStart, profit_all_time: 0 };
  };
  const settleUntil = (t: number) => {
    open.sort((a, b) => a.T - b.T);
    while (open.length && open[0].T + 1000 <= t) {
      const o = open.shift()!;
      const win = o.up ? o.settle >= o.K : o.settle <= o.K;
      const pay = win ? o.size * 1e6 : 0;
      avail += pay;
      r.pnlMicro += pay - o.cost;
      if (win) r.wins++;
      r.expWins += o.q;
      const ts = o.T + 1000; // book the settlement at its own time
      bank.onSettled(o.id);
      bank.recordOutcome(o.q, win, ts);
      bank.updateAccount(snap(ts));
    }
  };
  let id = 0;
  for (const e of events) {
    while (ki < klines.length && klines[ki][0] + 60_000 <= e.at) { vol.onTrade(klines[ki][0] + 59_999, Number(klines[ki][4])); ki++; }
    settleUntil(e.at);
    if (ki < 30) continue; // need some history for vol
    bank.updateAccount(snap(e.at));
    const eq = bank.equityMicro;
    peak = Math.max(peak, eq);
    r.maxDdFrac = Math.max(r.maxDdFrac, 1 - eq / peak);
    const sigma = vol.sigmaFor(e.lengthS);
    const contract: RequestContract = { payoff: 'binary', combine: 'all', legs: [{ source: 'binance-usdm-perp', asset: 'BTCUSDT', op: e.up ? '>=' : '<=', strike: String(e.K), length_s: e.lengthS }] };
    const v = evaluate({ cellKey: '', contract, up: e.up, K: e.K, lengthS: e.lengthS, S: e.S, sigma, at: e.at, resp: { evaluated_at: e.at, best: { price: e.price, available_size: e.size, premium: 0, fee: 0, net_premium: 0 }, sweep: null } }, entry);
    if (!v.opp || bank.blockers(e.at).length) continue;
    const key = `${e.up}|${e.K}|${e.lengthS}`;
    const n = Math.min(bank.size(v.opp, key, e.at).n, e.size);
    if (n < 1) continue;
    const cost = e.price * n * 1000;
    avail -= cost;
    const fid = `f${id++}`;
    bank.onFill(fid, e.up, e.T, cost, key, e.at);
    open.push({ id: fid, T: e.T, up: e.up, K: e.K, size: n, cost, settle: e.settle, q: v.opp.qCons });
    r.taken++; r.contracts += n; r.costMicro += cost;
    const b = `${Math.floor(e.price / 100) / 10}`;
    const win = e.up ? e.settle >= e.K : e.settle <= e.K;
    r.byBucket[b] ??= { n: 0, pnl: 0 };
    r.byBucket[b].n += n;
    r.byBucket[b].pnl += (win ? n * 1e6 : 0) - cost;
  }
  settleUntil(Number.MAX_SAFE_INTEGER);
  r.finalMicro = avail;
  r.halted = bank.halted?.reason ?? null;
  return r;
}

const base: EntryParams = { ...DEFAULTS.entry, volBand: DEFAULTS.model.volBand, tailFloor: DEFAULTS.model.tailFloor };
const fmt = (x: Result) => `${String(x.taken).padStart(4)} trades ${String(x.contracts).padStart(5)} contracts | pnl $${(x.pnlMicro / 1e6).toFixed(2).padStart(7)} ` +
  `(${x.costMicro ? ((100 * x.pnlMicro) / x.costMicro).toFixed(1) : '0.0'}% of $${(x.costMicro / 1e6).toFixed(0)} staked) | wins ${x.wins} vs ${x.expWins.toFixed(1)} expected | maxDD ${(100 * x.maxDdFrac).toFixed(1)}%` +
  (x.halted ? ` | HALTED ${x.halted}` : '');

const span = events.length ? (events[events.length - 1].at - events[0].at) / 3.6e6 : 0;
console.log(`Backtest on ${events.length} recorded prints with exact fill-time spot (${span.toFixed(1)} h), start $${START_USD}, default config:`);
const d = run(base);
console.log('  ' + fmt(d));
console.log('  by price bucket:', Object.entries(d.byBucket).sort().map(([k, v]) => `${k}: ${v.n}c ${(v.pnl / 1e6).toFixed(2)}`).join(' | '));
if (process.argv.includes('--sweep')) {
  console.log('\nSensitivity (minEdge x volBand):');
  for (const minEdge of [0.02, 0.03, 0.04, 0.06]) {
    for (const volBand of [0, 0.15, 0.3]) {
      console.log(`  minEdge ${minEdge.toFixed(2)} volBand ${volBand.toFixed(2)}: ` + fmt(run({ ...base, minEdge, volBand })));
    }
  }
  console.log('\nPrice range:');
  for (const [minPrice, maxPrice] of [[0.15, 0.9], [0.05, 0.95], [0.3, 0.85], [0.5, 0.9]]) {
    console.log(`  price [${minPrice}, ${maxPrice}]: ` + fmt(run({ ...base, minPrice, maxPrice })));
  }
}
console.log('\nCaveats: small sample (one day), prints only show contracts somebody traded, and real fills are priced ~1 s after the scan.');
