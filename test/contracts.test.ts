import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contractKey, lengthContract, strikeFor, strikeGrid } from '../src/exchange/contracts.ts';
import { fromUnits, toUnits } from '../src/util/num.ts';

const g = strikeGrid('0.10');

test('decimal units round-trip exactly', () => {
  assert.equal(toUnits('59510.10', 2), 5951010);
  assert.equal(toUnits('59510.1', 2), 5951010);
  assert.equal(toUnits('59510', 2), 5951000);
  assert.equal(fromUnits(5951010, 2), '59510.10');
  assert.equal(fromUnits(5, 2), '0.05');
  assert.throws(() => toUnits('1.001', 2));
  assert.throws(() => toUnits('-1', 2));
});

test('m = 0 gives the web UI "price now" strikes: Up one tick above spot, Down one tick below', () => {
  assert.equal(strikeFor(59510.0, 0.5, 300, 0, true, g), '59510.10');
  assert.equal(strikeFor(59510.0, 0.5, 300, 0, false, g), '59509.90');
  // matches the live best_quote sample: spot 59510.00 -> up 59510.10, down 59509.90
});

test('moneyness direction and tick grid', () => {
  const S = 59510.0;
  for (const m of [0.3, 0.9, 1.5]) {
    const ku = Number(strikeFor(S, 0.6, 120, m, true, g));
    const kd = Number(strikeFor(S, 0.6, 120, m, false, g));
    assert.ok(ku < S, `Up ITM strike below spot (m=${m})`);
    assert.ok(kd > S, `Down ITM strike above spot (m=${m})`);
    for (const k of [ku, kd]) assert.equal(Math.round(k * 100) % 10, 0, `on 0.10 grid: ${k}`);
  }
  const otmUp = Number(strikeFor(S, 0.6, 120, -0.5, true, g));
  assert.ok(otmUp > S, 'negative moneyness is out of the money');
});

test('length contract shape matches the request schema', () => {
  const c = lengthContract({ asset: 'BTCUSDT', source: 'binance-usdm-perp', tickSize: '0.10' }, false, '59500.00', 300);
  assert.deepEqual(c, { payoff: 'binary', combine: 'all', legs: [{ source: 'binance-usdm-perp', asset: 'BTCUSDT', op: '<=', strike: '59500.00', length_s: 300 }] });
  assert.equal(contractKey(c), 'BTCUSDT|<=|59500.00|L300');
});
