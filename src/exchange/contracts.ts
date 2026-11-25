// Building request contracts: strikes on the catalog tick grid (exact integer math) and exact-expiry legs.
import { YEAR_S } from '../model/pricing.ts';
import { decimalsOf, fromUnits, toUnits } from '../util/num.ts';
import type { Op, RequestContract } from './types.ts';

export interface Instrument {
  asset: string;
  source: string;
  tickSize: string; // e.g. "0.10"
}

export interface StrikeGrid {
  places: number;
  tickUnits: number;
}

export function strikeGrid(tickSize: string): StrikeGrid {
  const places = decimalsOf(tickSize);
  const tickUnits = toUnits(tickSize, places);
  if (!(tickUnits > 0)) throw new Error(`bad tick size ${tickSize}`);
  return { places, tickUnits };
}

/**
 * Strike at moneyness m (in standard deviations of the move over tauS; m > 0 means in the money).
 * Up is ITM below spot, Down is ITM above it. m = 0 gives the web UI's "price now" strikes: Up one tick above spot,
 * Down one tick below (strict direction). Returns the strike as an exact decimal string on the tick grid.
 */
export function strikeFor(S: number, sigma: number, tauS: number, m: number, up: boolean, g: StrikeGrid): string {
  const scale = 10 ** g.places;
  const sUnits = S * scale;
  let kTicks: number;
  if (m === 0) {
    kTicks = up ? Math.floor(sUnits / g.tickUnits + 1e-9) + 1 : Math.ceil(sUnits / g.tickUnits - 1e-9) - 1;
  } else {
    const sd = S * sigma * Math.sqrt(tauS / YEAR_S);
    const k = up ? S - m * sd : S + m * sd;
    kTicks = Math.round((k * scale) / g.tickUnits);
  }
  if (kTicks < 1) kTicks = 1;
  return fromUnits(kTicks * g.tickUnits, g.places);
}

export function lengthContract(ins: Instrument, up: boolean, strike: string, lengthS: number): RequestContract {
  const op: Op = up ? '>=' : '<=';
  return { payoff: 'binary', combine: 'all', legs: [{ source: ins.source, asset: ins.asset, op, strike, length_s: lengthS }] };
}

export function contractKey(c: RequestContract): string {
  const l = c.legs[0];
  return `${l.asset}|${l.op}|${l.strike}|${l.length_s !== undefined ? `L${l.length_s}` : `T${l.T}`}`;
}
