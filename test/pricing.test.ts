import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fairValue, flatProb, frameFor, prob, priceTicks, totalVariance, YEAR_S, type VolGrid } from '../src/model/pricing.ts';
import { normCdf } from '../src/util/num.ts';

const close = (a: number, b: number, tol: number, msg?: string) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} ${a} vs ${b} (tol ${tol})`);

test('normCdf matches reference values', () => {
  close(normCdf(0), 0.5, 1e-15);
  close(normCdf(1), 0.8413447460685429, 1e-13);
  close(normCdf(-1), 0.15865525393145707, 1e-13);
  close(normCdf(0.5), 0.6914624612740131, 1e-13);
  close(normCdf(-2), 0.022750131948179195, 1e-14);
  close(normCdf(3), 0.9986501019683699, 1e-13);
  close(normCdf(-4), 3.167124183311992e-5, 1e-16);
  close(normCdf(-6), 9.865876450376946e-10, 1e-19);
  close(normCdf(5.5) + normCdf(-5.5), 1, 1e-15);
});

// docs/market-making: "Bitcoin at $60,000, 5 minutes left, vol.5m 0.50" (std-v2 sheet below)
const V2: VolGrid = { '1m': 0.45, '5m': 0.5, '15m': 0.52, '1h': 0.55, '4h': 0.58, '1d': 0.62 };

test('docs example: std-v2 prices at $60,000, 5 minutes, edge 0.02', () => {
  const w = totalVariance(V2, 300);
  close(w, (0.25 * 300) / YEAR_S, 1e-18);
  const cases: [number, boolean, number, number][] = [
    [60000, true, 0.4997, 520], [60000, false, 0.5003, 521], [60100, true, 0.1399, 160], [60100, false, 0.8601, 881],
  ];
  for (const [K, up, fair, ticks] of cases) {
    const P = prob(60000, K, w, up);
    close(P, fair, 5e-5, `fair ${K} ${up ? 'up' : 'down'}`);
    assert.equal(priceTicks(P, 0.02), ticks, `price ${K} ${up ? 'up' : 'down'}`);
  }
});

test('docs example: std-v3 table (interpolated variance, time-frame edges)', () => {
  // 90 s left: 1m cell (edge 0.030), vol interpolated between 1m 0.45 and 5m 0.50
  const w90 = totalVariance(V2, 90);
  close(prob(60000, 60000, w90, true), 0.4998, 5e-5, '90s fair');
  assert.equal(priceTicks(prob(60000, 60000, w90, true), 0.03), 530);
  // "Without the band, 60,100 would sell at $0.049"
  close(prob(60000, 60100, w90, true), 0.0183, 5e-5, '90s 60100 fair');
  assert.equal(priceTicks(prob(60000, 60100, w90, true), 0.03), 49);
  // 10 min left: 15m cell (edge 0.015)
  const w600 = totalVariance({ ...V2, '15m': 0.52 }, 600);
  close(prob(60000, 60000, w600, true), 0.4996, 5e-5, '10m fair');
  assert.equal(priceTicks(prob(60000, 60000, w600, true), 0.015), 515);
});

test('docs example: auto-skew prices (5m cell, net +300)', () => {
  const w = totalVariance(V2, 300);
  assert.equal(priceTicks(prob(60000, 60000, w, true), 0.05), 550);
  assert.equal(priceTicks(prob(60000, 60000, w, false), 0.005), 506);
});

test('time frame selection is a step with inclusive boundaries', () => {
  assert.equal(frameFor(119_000), '1m');
  assert.equal(frameFor(120_000), '1m');
  assert.equal(frameFor(120_001), '5m');
  assert.equal(frameFor(360_000), '5m');
  assert.equal(frameFor(360_001), '15m');
  assert.equal(frameFor(960_001), '1h');
  assert.equal(frameFor(3_660_001), '4h');
  assert.equal(frameFor(14_460_001), '1d');
});

test('total variance: 1m vol below 1m, 1d vol above 1d, linear between grid points', () => {
  close(totalVariance(V2, 30), (0.45 ** 2 * 30) / YEAR_S, 1e-20);
  close(totalVariance(V2, 172800), (0.62 ** 2 * 172800) / YEAR_S, 1e-18);
  const a = totalVariance(V2, 300), b = totalVariance(V2, 900);
  close(totalVariance(V2, 600), (a + b) / 2, 1e-18);
});

test('price ticks: floor of 1, decline above 999', () => {
  assert.equal(priceTicks(0, 0), 1);
  assert.equal(priceTicks(0.9995, 0), null); // rounds to 1000 > 999: the sheet declines
  assert.equal(priceTicks(0.998, 0.0005), 999);
  assert.equal(priceTicks(0.5, 0.0204), 521);
});

test('conservative fair value: never above the point estimate, picks the worst vol in the band, honours the tail floor', () => {
  const S = 60000, tau = 120;
  // ITM Up: higher vol lowers the probability, so qCons is the high-vol value
  const itm = fairValue(S, 59950, 0.5, tau, true, 0.2, 0);
  assert.ok(itm.qCons <= itm.q);
  close(itm.qCons, flatProb(S, 59950, 0.6, tau, true), 1e-12, 'itm worst at high vol');
  // OTM Up: lower vol lowers the probability
  const otm = fairValue(S, 60050, 0.5, tau, true, 0.2, 0);
  close(otm.qCons, flatProb(S, 60050, 0.4, tau, true), 1e-12, 'otm worst at low vol');
  // tail floor caps deep ITM confidence
  const deep = fairValue(S, 59000, 0.5, tau, true, 0.2, 0.05);
  assert.equal(deep.qCons, 0.95);
});
