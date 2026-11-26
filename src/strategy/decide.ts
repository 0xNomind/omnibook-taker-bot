// Entry decision for one price check. We buy only when the best ask is below our *conservative* fair value by at least
// minEdge, and we cap the order's limit price so every contract we can fill (at any level) keeps that margin.
import { fairValue } from '../model/pricing.ts';
import type { PriceResponse, RequestContract } from '../exchange/types.ts';

export interface EntryParams {
  minEdge: number;
  minEvPerDollar: number;
  minPrice: number;
  maxPrice: number;
  volBand: number;
  tailFloor: number;
}

export interface Observation {
  cellKey: string;
  contract: RequestContract;
  up: boolean;
  K: number;
  lengthS: number;
  S: number;
  sigma: number;
  at: number;
  resp: PriceResponse;
}

export interface Opportunity {
  cellKey: string;
  contract: RequestContract;
  up: boolean;
  K: number;
  lengthS: number;
  S: number;
  sigma: number;
  q: number;
  qCons: number;
  /** best ask, ticks */
  best: number;
  /** our limit, ticks: never pay more than this for any contract */
  limit: number;
  /** qCons - best/1000 */
  edge: number;
  evPerDollar: number;
  /** contracts offered at or under our limit (from the sweep for the probe size) */
  availAtLimit: number;
  levels: { price: number; size: number }[];
  at: number;
}

export interface Verdict {
  opp: Opportunity | null;
  reason: string;
  /** qCons - best price, when there was a quote */
  edge: number | null;
}

export function evaluate(o: Observation, p: EntryParams): Verdict {
  const best = o.resp.best;
  if (!best) return { opp: null, reason: 'no_quote', edge: null };
  const { q, qCons } = fairValue(o.S, o.K, o.sigma, o.lengthS, o.up, p.volBand, p.tailFloor);
  if (!Number.isFinite(qCons)) return { opp: null, reason: 'bad_fair', edge: null };
  const price = best.price / 1000;
  const edge = qCons - price;
  if (price < p.minPrice) return { opp: null, reason: 'price_below_min', edge };
  if (price > p.maxPrice) return { opp: null, reason: 'price_above_max', edge };
  if (edge < p.minEdge) return { opp: null, reason: 'edge_below_min', edge };
  const ev = edge / price;
  if (ev < p.minEvPerDollar) return { opp: null, reason: 'ev_below_min', edge };

  const limit = Math.min(Math.floor(1000 * (qCons - p.minEdge) + 1e-9), Math.floor(1000 * p.maxPrice + 1e-9));
  if (limit < best.price) return { opp: null, reason: 'limit_below_best', edge };
  const levels = o.resp.sweep?.levels?.length ? o.resp.sweep.levels : [{ price: best.price, size: best.available_size }];
  const usable = levels.filter((l) => l.price <= limit);
  const availAtLimit = usable.reduce((s, l) => s + l.size, 0);
  if (availAtLimit < 1) return { opp: null, reason: 'no_size_at_limit', edge };

  return {
    reason: 'ok',
    edge,
    opp: {
      cellKey: o.cellKey, contract: o.contract, up: o.up, K: o.K, lengthS: o.lengthS, S: o.S, sigma: o.sigma,
      q, qCons, best: best.price, limit, edge, evPerDollar: ev, availAtLimit, levels: usable, at: o.at,
    },
  };
}

/**
 * Re-check an opportunity against the latest spot, just before the order goes out. The observation's spot was read
 * before the price request, so by now it can be seconds old; makers price off the live spot, so a quote that looks
 * cheap against a stale spot is usually one the market has already moved through. We recompute the fair value at
 * spot `S`, require the same entry margins against the quoted best ask, and only ever lower the limit (the quote's
 * levels were only checked up to the old limit).
 */
export function recheck(opp: Opportunity, S: number, p: EntryParams): Verdict {
  const { q, qCons } = fairValue(S, opp.K, opp.sigma, opp.lengthS, opp.up, p.volBand, p.tailFloor);
  if (!Number.isFinite(qCons)) return { opp: null, reason: 'bad_fair', edge: null };
  const price = opp.best / 1000;
  const edge = qCons - price;
  if (edge < p.minEdge) return { opp: null, reason: 'edge_below_min', edge };
  const ev = edge / price;
  if (ev < p.minEvPerDollar) return { opp: null, reason: 'ev_below_min', edge };
  const limit = Math.min(opp.limit, Math.floor(1000 * (qCons - p.minEdge) + 1e-9));
  if (limit < opp.best) return { opp: null, reason: 'limit_below_best', edge };
  const levels = opp.levels.filter((l) => l.price <= limit);
  const availAtLimit = levels.reduce((s, l) => s + l.size, 0);
  if (availAtLimit < 1) return { opp: null, reason: 'no_size_at_limit', edge };
  return { reason: 'ok', edge, opp: { ...opp, S, q, qCons, edge, evPerDollar: ev, limit, levels, availAtLimit } };
}
