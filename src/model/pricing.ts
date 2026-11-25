// Replica of Omnibook's maker pricing formula (docs/market-making "How the price is set") plus the taker's
// conservative fair value. Prices are integer thousandths ("ticks"); probabilities are plain numbers.
import { normCdf } from '../util/num.ts';

export const YEAR_S = 31_536_000; // 365-day year, as the exchange uses

export type GridKey = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';
export type VolGrid = Record<GridKey, number>;
export const GRID: ReadonlyArray<readonly [GridKey, number]> = [
  ['1m', 60], ['5m', 300], ['15m', 900], ['1h', 3600], ['4h', 14400], ['1d', 86400],
];

/** Total variance at tauS: vol^2 * t at grid points, linear in time between them; 1m vol below 1m, 1d vol above 1d. */
export function totalVariance(vols: VolGrid, tauS: number): number {
  if (!(tauS > 0)) return 0;
  const pts = GRID.map(([k, t]) => [t, (vols[k] * vols[k] * t) / YEAR_S] as const);
  if (tauS <= pts[0][0]) return (vols['1m'] * vols['1m'] * tauS) / YEAR_S;
  for (let i = 1; i < pts.length; i++) {
    const [ta, wa] = pts[i - 1];
    const [tb, wb] = pts[i];
    if (tauS <= tb) return wa + ((wb - wa) * (tauS - ta)) / (tb - ta);
  }
  return (vols['1d'] * vols['1d'] * tauS) / YEAR_S;
}

/** Time frame whose edge/size/limits price a request (a step, not a blend). Boundaries are inclusive, in ms. */
export function frameFor(tauMs: number): GridKey {
  if (tauMs <= 120_000) return '1m';
  if (tauMs <= 360_000) return '5m';
  if (tauMs <= 960_000) return '15m';
  if (tauMs <= 3_660_000) return '1h';
  if (tauMs <= 14_460_000) return '4h';
  return '1d';
}

/** Fair probability of Up (S_T >= K) or Down (S_T <= K) under the exchange's lognormal with total variance w. */
export function prob(S: number, K: number, w: number, up: boolean): number {
  if (!(S > 0) || !(K > 0)) return NaN;
  if (!(w > 0)) return up ? (S >= K ? 1 : 0) : S <= K ? 1 : 0;
  const z = (Math.log(K / S) + 0.5 * w) / Math.sqrt(w);
  return up ? normCdf(-z) : normCdf(z);
}

/** Exchange price in ticks for fair P plus edge: max(ceil(1000(P+edge) - 1e-9), 1); null (declined) above 999. */
export function priceTicks(P: number, edge: number): number | null {
  if (!Number.isFinite(P)) return null;
  const t = Math.max(Math.ceil(1000 * (P + edge) - 1e-9), 1);
  return t > 999 ? null : t;
}

/** Flat-vol fair probability for a contract with tauS seconds left. */
export function flatProb(S: number, K: number, sigma: number, tauS: number, up: boolean): number {
  return prob(S, K, (sigma * sigma * tauS) / YEAR_S, up);
}

export interface FairValue {
  /** point estimate at our vol */
  q: number;
  /** conservative estimate: the lowest probability across the vol band, capped by the tail floor */
  qCons: number;
}

/**
 * Taker fair value. Binary prices are not monotonic in vol (ITM falls, OTM rises with vol), so the conservative value
 * is the minimum over a vol band [sigma(1-band), sigma(1+band)]. `tailFloor` caps confidence: we never assume a win
 * probability above 1 - tailFloor (fat tails make deep-ITM lognormal probabilities overconfident).
 */
export function fairValue(S: number, K: number, sigma: number, tauS: number, up: boolean, band: number, tailFloor: number): FairValue {
  const q = flatProb(S, K, sigma, tauS, up);
  let lo = q;
  const steps = 6;
  for (let i = 0; i <= steps; i++) {
    const s = sigma * (1 - band + (2 * band * i) / steps);
    if (s > 0) lo = Math.min(lo, flatProb(S, K, s, tauS, up));
  }
  return { q, qCons: Math.min(lo, 1 - tailFloor) };
}
