import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EwmaVariance, VolModel } from '../src/market/vol.ts';

/** Deterministic PRNG (mulberry32) so statistical tests can never be flaky. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gaussFrom(r: () => number): () => number {
  return () => Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());
}

const VCFG = { vfastHalfLifeS: 30, fastHalfLifeS: 300, slowHalfLifeS: 3600, fastWeightShort: 0.7, fastWeightLong: 0.35, burstReversionS: 120, floor: 0.15, cap: 3, maxAbsRet1s: 0.005 };

/** Feed a 1 s GBM path at `sigma` for `secs` seconds starting at t; returns the end time and price. */
function drive(v: VolModel, g: () => number, t: number, p: number, secs: number, sigma: number, drift = 0): { t: number; p: number } {
  const sd = sigma * Math.sqrt(1 / 31_536_000);
  for (let i = 0; i < secs; i++) { v.onTrade(t, p); p *= Math.exp(sd * g() + drift); t += 1000; }
  return { t, p };
}
function seeded(seed: number, sigma = 0.5): { v: VolModel; g: () => number; t: number; p: number } {
  const g = gaussFrom(rng(seed));
  const v = new VolModel(VCFG);
  const t0 = 1_800_000_000_000;
  const closes: { t: number; p: number }[] = [];
  let p = 60000;
  const sd1m = sigma * Math.sqrt(60 / 31_536_000);
  for (let i = 0; i < 240; i++) { closes.push({ t: t0 - (240 - i) * 60_000, p }); p *= Math.exp(sd1m * g()); }
  v.seed(closes);
  const end = drive(v, g, t0, p, 600, sigma); // 10 calm minutes
  return { v, g, ...end };
}

test('calm market: the burst forecast does not inflate vol', () => {
  const { v } = seeded(11, 0.5);
  const s = v.snapshot();
  assert.ok(Math.abs(s.vfast - 0.5) < 0.2 && Math.abs(s.fast - 0.5) < 0.1, `calm estimates ${JSON.stringify(s)}`);
  assert.ok(v.sigmaFor(60) < 0.65 && v.sigmaFor(3600) < 0.6, `calm sigmas ${v.sigmaFor(60)} ${v.sigmaFor(3600)}`);
});

test('burst: very fast vol reacts within a minute and lifts short-contract sigma much more than long', () => {
  const { v, g, t, p } = seeded(12, 0.5);
  const before60 = v.sigmaFor(60), before3600 = v.sigmaFor(3600);
  drive(v, g, t, p, 60, 2.0); // one minute at 4x vol
  const s = v.snapshot();
  assert.ok(s.vfast > 1.4, `vfast ${s.vfast}`);
  assert.ok(v.sigmaFor(60) > 1.2, `short sigma in burst ${v.sigmaFor(60)} (was ${before60})`);
  assert.ok(v.sigmaFor(60) - before60 > 2 * (v.sigmaFor(3600) - before3600), 'long contracts move less');
});

test('rangeZ: a sustained higher-vol regime (1.4x slow) rarely trips the pause; it measures against current vol', () => {
  const { v, g, t, p } = seeded(14, 0.5);
  let end = drive(v, g, t, p, 600, 0.7); // 10 min at 1.4x: the fast estimate catches up
  let hits = 0, n = 0;
  for (let i = 0; i < 600; i++) {
    end = drive(v, g, end.t, end.p, 1, 0.7);
    const z = v.rangeZ(30, end.t - 1000);
    if (z !== null) { n++; if (z >= 3) hits++; }
  }
  assert.ok(n > 500 && hits / n < 0.03, `tripped in ${hits}/${n} seconds`);
});

test('rangeZ: calm ranges stay below 3, a fast run trips it', () => {
  const { v, g, t, p } = seeded(13, 0.5);
  const calm = v.rangeZ(30, t - 1000);
  assert.ok(calm !== null && calm < 3, `calm range z ${calm}`);
  // a $120 run in 30 s at slow vol ~0.5 (30 s sd ~ $29): z ~ 4
  const end = drive(v, g, t, p, 30, 0.5, Math.log(1 + 120 / 60000) / 30);
  const z = v.rangeZ(30, end.t);
  assert.ok(z !== null && z > 3, `run range z ${z}`);
});

test('EWMA variance recovers the vol of a GBM path (1 s steps)', () => {
  const g = gaussFrom(rng(1));
  const sigma = 0.6;
  const e = new EwmaVariance(1800);
  const sd = sigma * Math.sqrt(1 / 31_536_000);
  for (let i = 0; i < 20_000; i++) e.update(sd * g(), 1);
  const est = e.annualVol();
  assert.ok(Math.abs(est - sigma) / sigma < 0.1, `estimate ${est}`);
});

test('bias correction: an early estimate is not pulled toward zero', () => {
  const g = gaussFrom(rng(2));
  const e = new EwmaVariance(3600);
  const sd = 0.5 * Math.sqrt(1 / 31_536_000);
  for (let i = 0; i < 300; i++) e.update(sd * g(), 1);
  assert.ok(e.annualVol() > 0.35, `early estimate ${e.annualVol()}`);
  assert.ok(e.coverage < 0.1);
});

test('VolModel: seeds from 1 m closes, aggregates trades into 1 s bars with gaps, live data moves both estimates, blends by length', () => {
  const g = gaussFrom(rng(3));
  const v = new VolModel(VCFG);
  const t0 = 1_800_000_000_000;
  const seed: { t: number; p: number }[] = [];
  let p = 60000;
  const sd1m = 0.4 * Math.sqrt(60 / 31_536_000);
  for (let i = 0; i < 240; i++) { seed.push({ t: t0 - (240 - i) * 60_000, p }); p *= Math.exp(sd1m * g()); }
  v.seed(seed);
  assert.ok(!v.ready(), 'needs live bars');
  const s0 = v.snapshot().slow;
  assert.ok(Math.abs(s0 - 0.4) < 0.12, `seeded slow ${s0}`);

  const sd1s = 0.8 * Math.sqrt(1 / 31_536_000);
  let t = t0;
  for (let i = 0; i < 900; i++) {
    for (let k = 0; k < 3; k++) v.onTrade(t + k * 200, p); // several trades within one second
    p *= Math.exp(sd1s * g());
    t += i % 50 === 0 ? 3000 : 1000; // occasional 3 s gaps
  }
  assert.ok(v.ready());
  const s = v.snapshot();
  assert.ok(Math.abs(s.fast - 0.8) < 0.12, `fast tracks the live regime: ${s.fast}`);
  // 15 live minutes at vol 0.8 pull the 60-min-half-life slow estimate up from ~0.4 (expected ~0.48), not to 0.8
  assert.ok(s.slow > s0 && s.slow < s.fast, `slow moved toward the live regime: ${s0} -> ${s.slow}`);
  assert.ok(v.sigmaFor(60) > v.sigmaFor(3600), 'short contracts lean on the (higher) fast estimate');
});

test('a single bad print is clamped', () => {
  const v = new VolModel({ ...VCFG, fastWeightShort: 1, fastWeightLong: 1, floor: 0.01, cap: 100 });
  let t = 1_800_000_000_000;
  for (let i = 0; i < 200; i++) { v.onTrade(t, 60000); t += 1000; }
  v.onTrade(t, 90000); t += 1000; // +50% spike
  v.onTrade(t, 60000); t += 1000;
  v.onTrade(t, 60000);
  const f = v.snapshot().fast;
  assert.ok(Number.isFinite(f) && f < 100, `clamped, finite: ${f}`);
});
