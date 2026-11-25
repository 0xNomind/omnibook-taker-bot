// Numeric helpers: a high-precision normal CDF and exact decimal <-> integer-unit conversion for strikes.

const TWO_OVER_SQRT_PI = 2 / Math.sqrt(Math.PI);
const ONE_OVER_SQRT_PI = 1 / Math.sqrt(Math.PI);

/** erfc(y) for y >= 0. Positive-term series below 2.5 (no cancellation), Lentz continued fraction above. */
function erfcNonNeg(y: number): number {
  if (y < 2.5) {
    // erf(y) = 2/sqrt(pi) * exp(-y^2) * sum_{n>=0} (2y^2)^n * y / (1*3*5*...*(2n+1))
    const y2 = y * y;
    let term = y;
    let sum = y;
    for (let n = 1; n < 200; n++) {
      term *= (2 * y2) / (2 * n + 1);
      sum += term;
      if (term < sum * 1e-17) break;
    }
    return 1 - TWO_OVER_SQRT_PI * Math.exp(-y2) * sum;
  }
  // erfc(y) = exp(-y^2)/sqrt(pi) / (y + (1/2)/(y + 1/(y + (3/2)/(y + 2/(y + ...)))))
  const tiny = 1e-300;
  let f = y;
  let c = y;
  let d = 0;
  for (let n = 1; n < 500; n++) {
    const a = n / 2;
    d = y + a * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = y + a / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return (Math.exp(-y * y) * ONE_OVER_SQRT_PI) / f;
}

/** Standard normal CDF, absolute error well below 1e-12. */
export function normCdf(x: number): number {
  if (Number.isNaN(x)) return NaN;
  if (x === Infinity) return 1;
  if (x === -Infinity) return 0;
  const y = Math.abs(x) * Math.SQRT1_2;
  const half = 0.5 * erfcNonNeg(y);
  return x < 0 ? half : 1 - half;
}

/** Number of decimal places in a decimal string such as "0.10" (-> 2). */
export function decimalsOf(dec: string): number {
  const i = dec.indexOf('.');
  return i < 0 ? 0 : dec.length - i - 1;
}

/** Exact parse of a non-negative decimal string into integer units of 10^-places. Throws if it needs more places. */
export function toUnits(dec: string, places: number): number {
  if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(dec)) throw new Error(`bad decimal: ${dec}`);
  const [ip, fp = ''] = dec.split('.');
  const trimmed = fp.replace(/0+$/, '');
  if (trimmed.length > places) throw new Error(`${dec} has more than ${places} decimal places`);
  const units = Number(ip) * 10 ** places + Number((fp + '0'.repeat(places)).slice(0, places) || '0');
  if (!Number.isSafeInteger(units)) throw new Error(`decimal out of safe range: ${dec}`);
  return units;
}

/** Inverse of toUnits: integer units of 10^-places -> decimal string with exactly `places` decimals. */
export function fromUnits(units: number, places: number): string {
  if (!Number.isSafeInteger(units) || units < 0) throw new Error(`bad units: ${units}`);
  if (places === 0) return String(units);
  const s = String(units).padStart(places + 1, '0');
  return `${s.slice(0, -places)}.${s.slice(-places)}`;
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export const usd = (micro: number): string => (micro / 1e6).toFixed(2);
