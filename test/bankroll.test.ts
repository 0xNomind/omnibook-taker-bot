import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bankroll, type RiskParams } from '../src/risk/bankroll.ts';
import type { Opportunity } from '../src/strategy/decide.ts';
import type { AccountSnapshot } from '../src/exchange/types.ts';

const P: RiskParams = {
  kellyFraction: 0.25, maxStakeFracPerTrade: 0.03, maxContractsPerTrade: 50, maxOpenRiskFrac: 0.3, maxSideRiskFrac: 0.2,
  maxExpiryBucketRiskFrac: 0.1, expiryBucketS: 120, maxTradesPerMin: 6, maxOrdersPerMin: 20, sameContractCooldownS: 20, cashReserveFrac: 0.05,
  dailyLossFrac: 0.2, maxDrawdownFrac: 0.4, minEquityUsd: 1, calibrationWindow: 80, calibrationMinTrades: 25, calibrationHaltZ: 3,
};

const acct = (availUsd: number, lockedUsd = 0, todayUsd = 0, day = '2026-11-25'): AccountSnapshot => ({
  account_id: 'a', as_of: 0, utc_day: day, available: availUsd * 1e6, locked: lockedUsd * 1e6, profit_today: todayUsd * 1e6, profit_all_time: 0,
});

const opp = (o: Partial<Opportunity> = {}): Opportunity => ({
  cellKey: 'k', contract: { payoff: 'binary', combine: 'all', legs: [{ source: 's', asset: 'BTCUSDT', op: '>=', strike: '1', length_s: 120 }] },
  up: true, K: 1, lengthS: 120, S: 1, sigma: 0.5, q: 0.85, qCons: 0.8, best: 700, limit: 770, edge: 0.1, evPerDollar: 0.14,
  availAtLimit: 100, levels: [{ price: 700, size: 100 }], at: Date.now(), ...o,
});

const fresh = () => new Bankroll(P, { peakEquityMicro: 0, halted: null, calib: [] });

test('quarter-Kelly capped by the per-trade stake limit', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  // Kelly = (0.8 - 0.7) / 0.3 = 0.333; quarter = 8.3% > 3% cap -> $3 stake at the 0.77 limit -> 3 contracts
  const s = b.size(opp(), 'c1');
  assert.equal(s.n, 3);
  assert.equal(s.binding, 'stake');
});

test('small Kelly fraction binds before the cap', () => {
  const b = fresh();
  b.updateAccount(acct(1000));
  // Kelly = (0.74 - 0.7)/0.3 = 0.1333; quarter = 3.33% > 3% -> still capped; use a thinner edge
  const s = b.size(opp({ qCons: 0.71, best: 700, limit: 705 }), 'c1');
  // Kelly = 0.01/0.3 = 0.0333; quarter = 0.833% of $1000 = $8.33 -> floor(8.33/0.705) = 11
  assert.equal(s.n, 11);
  assert.equal(s.binding, 'stake');
});

test('one contract allowed for small bankrolls when within 2x of the stake', () => {
  const b = fresh();
  b.updateAccount(acct(25));
  // stake = 3% of $25 = $0.75; one contract at 0.77 costs $0.77 <= 2 * 0.75
  assert.equal(b.size(opp(), 'c1').n, 1);
});

test('caps: offered size binds when the book is thin', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  assert.equal(b.size(opp({ availAtLimit: 2 }), 'c1').binding, 'offered');
});

test('caps: per-direction risk (Up bets are correlated); the other side is unaffected', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  b.onFill('f1', true, Date.now() + 600_000, 19.5e6, 'other'); // side cap 20% = $20
  const s = b.size(opp(), 'c2');
  assert.equal(s.n, 0);
  assert.equal(s.binding, 'side_risk');
  assert.ok(b.size(opp({ up: false }), 'c3').n > 0);
});

test('caps: same-direction expiry clustering, counting in-flight reservations', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  b.reserve('r1', false, Date.now() + 121_500, 9.8e6); // bucket cap 10% = $10
  const d = b.size(opp({ up: false }), 'c4');
  assert.equal(d.n, 0);
  assert.equal(d.binding, 'expiry_bucket');
  assert.ok(b.size(opp({ up: false, lengthS: 3600 }), 'c5').n > 0, 'a far expiry is a different bucket');
  b.release('r1');
  assert.ok(b.size(opp({ up: false }), 'c4').n > 0);
});

test('caps: total open risk across both sides', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  b.onFill('u', true, Date.now() + 3_000_000, 15e6, 'x');
  b.onFill('d', false, Date.now() + 3_000_000, 14.8e6, 'y'); // open cap 30% = $30
  assert.equal(b.size(opp({ up: false }), 'c6').binding, 'open_risk');
});

test('cash cap keeps the reserve', () => {
  const b = fresh();
  // equity 100 but only $5.5 available; reserve 5% of equity = $5 -> $0.5 usable -> 0 contracts at 0.77
  b.updateAccount(acct(5.5, 94.5));
  assert.equal(b.size(opp(), 'c1').binding, 'cash');
});

test('per-contract cooldown and trade-rate limit', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  const now = Date.now();
  b.onAttempt('same', now);
  assert.equal(b.size(opp(), 'same', now + 1000).binding, 'cooldown');
  assert.ok(b.size(opp(), 'same', now + 21_000).n > 0);
  // fills don't count toward the risk rate (one order can sweep several levels), nor do rejected attempts
  for (let i = 0; i < 6; i++) b.onFill(`f${i}`, i % 2 === 0, now + 3_600_000 * (i + 1), 1e5, `k${i}`, now);
  for (let i = 0; i < 5; i++) b.onAttempt(`o${i}`, now); // 6 attempts in total
  assert.deepEqual(b.blockers(now + 1000).filter((x) => x.endsWith('_rate')), []);
  // orders that filled count once each toward the risk limit
  for (let i = 0; i < 6; i++) b.onOrderFilled(now);
  assert.ok(b.blockers(now + 1000).includes('trade_rate'));
  // attempts have their own, higher cap
  for (let i = 0; i < 14; i++) b.onAttempt(`p${i}`, now); // 20 attempts
  assert.ok(b.blockers(now + 1000).includes('order_rate'));
  assert.deepEqual(b.blockers(now + 61_000).filter((x) => x.endsWith('_rate')), []);
});

test('daily loss stop uses the exchange profit_today against the day start equity', () => {
  const b = fresh();
  b.updateAccount(acct(79, 0, -21)); // day start = 100, lost 21% >= 20%
  assert.ok(b.blockers().includes('daily_loss_stop'));
  const c = fresh();
  c.updateAccount(acct(81, 0, -19));
  assert.ok(!c.blockers().includes('daily_loss_stop'));
});

test('max drawdown halts and the halt persists in state', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  assert.equal(b.updateAccount(acct(70)), 'ok');
  assert.equal(b.updateAccount(acct(59.9)), 'halted');
  assert.equal(b.halted?.reason, 'max_drawdown');
  const reloaded = new Bankroll(P, b.state());
  reloaded.updateAccount(acct(80));
  assert.ok(reloaded.blockers().some((x) => x.startsWith('halted:max_drawdown')), 'halt survives restart and recovery');
});

test('calibration breaker trips when outcomes are far below the probabilities traded on', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  let tripped = false;
  for (let i = 0; i < 30 && !tripped; i++) tripped = b.recordOutcome(0.8, i % 3 === 0); // ~33% wins vs 80% expected
  assert.ok(tripped);
  assert.equal(b.halted?.reason, 'calibration');
  const ok = fresh();
  ok.updateAccount(acct(100));
  for (let i = 0; i < 40; i++) assert.equal(ok.recordOutcome(0.8, i % 5 !== 0), false); // 80% wins: fine
  assert.ok((ok.calibrationZ() ?? -9) > -1);
});

test('neverHalt: calibration and drawdown breakers report once per crossing but never halt', () => {
  const b = new Bankroll({ ...P, neverHalt: true }, { peakEquityMicro: 0, halted: null, calib: [] });
  b.updateAccount(acct(100));
  for (let i = 0; i < 40; i++) assert.equal(b.recordOutcome(0.8, i % 3 === 0), false); // would have tripped
  assert.equal(b.halted, null);
  assert.ok((b.calibrationZ() ?? 0) < -3);
  assert.deepEqual(b.takeBreaches().map((x) => x.reason), ['calibration'], 'reported once while it stays past the limit');
  for (let i = 0; i < 80; i++) b.recordOutcome(0.8, i % 5 !== 0); // back to calibrated
  assert.deepEqual(b.takeBreaches(), []);
  for (let i = 0; i < 40; i++) b.recordOutcome(0.8, i % 3 === 0); // crosses again
  assert.deepEqual(b.takeBreaches().map((x) => x.reason), ['calibration'], 'reported again on a new crossing');

  assert.equal(b.updateAccount(acct(59.9)), 'ok'); // 40% drawdown from the 100 peak
  assert.equal(b.halted, null);
  assert.deepEqual(b.takeBreaches().map((x) => x.reason), ['max_drawdown']);
  assert.deepEqual(b.blockers(), []);
});

test('neverHalt: the daily loss stop only reports, it does not block', () => {
  const b = new Bankroll({ ...P, neverHalt: true }, { peakEquityMicro: 0, halted: null, calib: [] });
  b.updateAccount(acct(79, 0, -21));
  assert.ok(!b.blockers().includes('daily_loss_stop'));
  assert.deepEqual(b.takeBreaches().map((x) => x.reason), ['daily_loss_stop']);
  b.updateAccount(acct(78, 0, -22));
  assert.deepEqual(b.takeBreaches(), [], 'not repeated while still past the limit');
});

test('sync keeps very recent local fills the exchange has not listed yet', () => {
  const b = fresh();
  b.updateAccount(acct(100));
  b.onFill('new', true, Date.now() + 60_000, 2e6, 'k');
  b.syncOpen([{ fillId: 'old', up: false, T: Date.now() + 60_000, costMicro: 1e6 }]);
  const s = b.openSummary();
  assert.equal(s.count, 2);
  assert.equal(s.costMicro, 3e6);
});
