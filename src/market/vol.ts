// Live realized-volatility model.
//  - very fast EWMA on 1 s returns (≈30 s half-life): sees a burst within seconds
//  - fast EWMA on 1 s returns (≈5 min): the current regime
//  - slow EWMA on 1 m returns (≈1 h, seeded from klines): the anchor
// sigmaFor(tau) is the larger of (a) the fast/slow blend weighted by contract length and (b) a burst-aware forecast in
// which the very fast vol decays toward the slow level over `burstReversionS`. In calm markets (b) is below (a); in a
// burst it dominates for short contracts, which is exactly when lognormal ITM probabilities get overconfident.
// rangeZ() measures how unusual the recent price range is, for the bot's pause-after-fast-move rule.
import { YEAR_S } from '../model/pricing.ts';
import { clamp } from '../util/num.ts';

/** Time-weighted EWMA of the variance rate (per second), bias-corrected so early estimates aren't pulled to zero. */
export class EwmaVariance {
  private rate = 0;
  private mass = 0;
  private readonly halfLifeS: number;

  constructor(halfLifeS: number) {
    this.halfLifeS = halfLifeS;
  }

  update(logRet: number, dtS: number): void {
    if (!(dtS > 0) || !Number.isFinite(logRet)) return;
    const lam = Math.pow(0.5, dtS / this.halfLifeS);
    this.rate = lam * this.rate + (1 - lam) * ((logRet * logRet) / dtS);
    this.mass = lam * this.mass + (1 - lam);
  }

  /** annualized vol, NaN before any data */
  annualVol(): number {
    return this.mass > 0 ? Math.sqrt((this.rate / this.mass) * YEAR_S) : NaN;
  }

  /** 0..1, how much of the exponential window is filled with data */
  get coverage(): number { return this.mass; }
}

export interface VolConfig {
  vfastHalfLifeS: number;
  fastHalfLifeS: number;
  slowHalfLifeS: number;
  /** weight on the fast estimate for a 60 s contract, and for a 3600 s one (log-interpolated between) */
  fastWeightShort: number;
  fastWeightLong: number;
  /** mean-reversion time (s) of a short-term vol burst toward the slow level, used for horizon forecasts */
  burstReversionS: number;
  floor: number;
  cap: number;
  /** clamp on any single 1 s log return (bad prints) */
  maxAbsRet1s: number;
}

class Bars {
  private cur = -1;
  private curLast = NaN;
  private prevClose = NaN;
  private prevIdx = -1;
  private readonly sizeS: number;
  private readonly onBar: (logRet: number, dtS: number, close: number, endMs: number) => void;

  constructor(sizeS: number, onBar: (logRet: number, dtS: number, close: number, endMs: number) => void) {
    this.sizeS = sizeS;
    this.onBar = onBar;
  }

  push(tMs: number, p: number): void {
    const idx = Math.floor(tMs / (this.sizeS * 1000));
    if (this.cur < 0) { this.cur = idx; this.curLast = p; return; }
    if (idx > this.cur) {
      if (this.prevIdx >= 0) {
        this.onBar(Math.log(this.curLast / this.prevClose), (this.cur - this.prevIdx) * this.sizeS, this.curLast, (this.cur + 1) * this.sizeS * 1000);
      }
      this.prevClose = this.curLast;
      this.prevIdx = this.cur;
      this.cur = idx;
    } else if (idx < this.cur) {
      return; // out-of-order trade from an older bar; ignore
    }
    this.curLast = p;
  }
}

export class VolModel {
  readonly vfast: EwmaVariance;
  readonly fast: EwmaVariance;
  readonly slow: EwmaVariance;
  private readonly cfg: VolConfig;
  private readonly sec: Bars;
  private readonly min: Bars;
  private seededSlow = false;
  private secBars = 0;
  /** recent 1 s closes (time = bar end), last ~5 minutes */
  private readonly recent: { t: number; p: number }[] = [];

  constructor(cfg: VolConfig) {
    this.cfg = cfg;
    this.vfast = new EwmaVariance(cfg.vfastHalfLifeS);
    this.fast = new EwmaVariance(cfg.fastHalfLifeS);
    this.slow = new EwmaVariance(cfg.slowHalfLifeS);
    this.sec = new Bars(1, (r, dt, close, endMs) => {
      this.secBars++;
      const rr = clamp(r, -cfg.maxAbsRet1s, cfg.maxAbsRet1s);
      this.fast.update(rr, dt);
      this.vfast.update(rr, dt);
      this.recent.push({ t: endMs, p: close });
      while (this.recent.length && this.recent[0].t < endMs - 300_000) this.recent.shift();
    });
    this.min = new Bars(60, (r, dt) => this.slow.update(r, dt));
  }

  onTrade(tMs: number, p: number): void {
    if (!(p > 0)) return;
    this.sec.push(tMs, p);
    this.min.push(tMs, p);
  }

  /** Seed from 1 m closes (oldest first). The fast estimates get the last 15 minutes as a prior. */
  seed(closes: { t: number; p: number }[]): void {
    for (let i = 1; i < closes.length; i++) {
      const r = Math.log(closes[i].p / closes[i - 1].p);
      const dt = (closes[i].t - closes[i - 1].t) / 1000;
      this.slow.update(r, dt);
      if (i >= closes.length - 15) { this.fast.update(r, dt); this.vfast.update(r, dt); }
    }
    this.seededSlow = closes.length > 30;
  }

  /** Annualized vol for a contract with tauS seconds left: max(length-weighted blend, burst-aware forecast). */
  sigmaFor(tauS: number): number {
    const v = this.vfast.annualVol();
    const f = this.fast.annualVol();
    const s = this.slow.annualVol();
    if (!Number.isFinite(f) && !Number.isFinite(s)) return NaN;
    let blend: number;
    if (!Number.isFinite(s)) blend = f;
    else if (!Number.isFinite(f)) blend = s;
    else {
      const x = clamp(Math.log(tauS / 60) / Math.log(60), 0, 1); // 0 at 1 min, 1 at 1 h
      const wf = this.cfg.fastWeightShort + (this.cfg.fastWeightLong - this.cfg.fastWeightShort) * x;
      blend = Math.sqrt(wf * f * f + (1 - wf) * s * s);
    }
    let out = blend;
    if (Number.isFinite(v) && Number.isFinite(s)) {
      const x = tauS / this.cfg.burstReversionS;
      const g = x > 1e-9 ? (1 - Math.exp(-x)) / x : 1; // average weight of the burst over the contract's life
      const varMr = s * s + (v * v - s * s) * g;
      if (varMr > 0) out = Math.max(blend, Math.sqrt(varMr));
    }
    return clamp(out, this.cfg.floor, this.cfg.cap);
  }

  /**
   * Price range over the last windowS seconds, in standard deviations of a windowS move at the *current regime* vol,
   * max(fast, slow). A Brownian range above ~3 is rare (≈0.5% of seconds); bigger means a burst or a run relative to
   * the last few minutes. Using the slow vol alone would flag a merely elevated-vol regime most of the time
   * (≈7% of seconds at 1.4× the slow vol). Null until there's enough data.
   */
  rangeZ(windowS: number, nowMs: number): number | null {
    const sv = this.slow.annualVol();
    const fv = this.fast.annualVol();
    const s = Math.max(Number.isFinite(sv) ? sv : 0, Number.isFinite(fv) ? fv : 0);
    if (!(s > 0)) return null;
    let hi = -Infinity, lo = Infinity, n = 0;
    for (let i = this.recent.length - 1; i >= 0 && this.recent[i].t >= nowMs - windowS * 1000; i--) {
      const p = this.recent[i].p;
      if (p > hi) hi = p;
      if (p < lo) lo = p;
      n++;
    }
    if (n < Math.max(5, windowS / 3)) return null;
    return Math.log(hi / lo) / (s * Math.sqrt(windowS / YEAR_S));
  }

  /** Ready once the slow estimate is seeded and at least two minutes of live 1 s bars have arrived. */
  ready(): boolean {
    return this.seededSlow && this.secBars >= 120;
  }

  snapshot(): { vfast: number; fast: number; slow: number; secBars: number } {
    return { vfast: this.vfast.annualVol(), fast: this.fast.annualVol(), slow: this.slow.annualVol(), secBars: this.secBars };
  }
}
