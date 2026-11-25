import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, type EntryParams, type Observation } from '../src/strategy/decide.ts';
import { fairValue } from '../src/model/pricing.ts';

const E: EntryParams = { minEdge: 0.03, minEvPerDollar: 0.05, minPrice: 0.15, maxPrice: 0.9, volBand: 0.15, tailFloor: 0.05 };
const S = 60000, K = 59950, L = 120, sigma = 0.5; // ITM Up, fair ~0.78
const obs = (best: { price: number; available_size: number } | null, levels?: { price: number; size: number }[]): Observation => ({
  cellKey: 'k', up: true, K, lengthS: L, S, sigma, at: Date.now(),
  contract: { payoff: 'binary', combine: 'all', legs: [{ source: 'binance-usdm-perp', asset: 'BTCUSDT', op: '>=', strike: String(K), length_s: L }] },
  resp: { evaluated_at: 0, best: best && { ...best, premium: 0, fee: 0, net_premium: 0 }, sweep: levels ? { size: 0, premium: 0, average_micro: 0, worst_price: 0, levels } : null },
});
const fv = fairValue(S, K, sigma, L, true, E.volBand, E.tailFloor);

test('no quote', () => {
  assert.equal(evaluate(obs(null), E).reason, 'no_quote');
});

test('rejects thin edge, out-of-range prices', () => {
  const thin = Math.round(1000 * (fv.qCons - 0.01));
  assert.equal(evaluate(obs({ price: thin, available_size: 5 }), E).reason, 'edge_below_min');
  assert.equal(evaluate(obs({ price: 100, available_size: 5 }), { ...E, minEdge: 0.001 }).reason, 'price_below_min');
  assert.equal(evaluate(obs({ price: 950, available_size: 5 }), { ...E, minEdge: -1 }).reason, 'price_above_max');
});

test('accepts a mispriced ask; limit keeps minEdge for every level we can hit', () => {
  const cheap = Math.floor(1000 * (fv.qCons - 0.08));
  const v = evaluate(obs({ price: cheap, available_size: 3 }, [{ price: cheap, size: 3 }, { price: cheap + 30, size: 10 }, { price: 999, size: 50 }]), E);
  assert.equal(v.reason, 'ok');
  assert.ok(v.opp);
  const lim = Math.floor(1000 * (fv.qCons - E.minEdge) + 1e-9);
  assert.equal(v.opp.limit, lim);
  assert.ok(v.opp.levels.every((l) => l.price <= lim));
  assert.equal(v.opp.availAtLimit, 13);
  assert.ok(Math.abs(v.opp.edge - (fv.qCons - cheap / 1000)) < 1e-12);
});
