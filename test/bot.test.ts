// The real Bot against stub dependencies: the circuit breaker pauses scanning when the exchange keeps failing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bot } from '../src/bot.ts';
import { DEFAULTS, type Config } from '../src/config.ts';
import { ApiError, type OmnibookHttp } from '../src/exchange/http.ts';
import { strikeGrid } from '../src/exchange/contracts.ts';
import type { Broker } from '../src/broker/broker.ts';
import type { SpotFeed } from '../src/market/feeds.ts';
import type { VolModel } from '../src/market/vol.ts';
import { StateStore } from '../src/state.ts';
import { Logger } from '../src/util/log.ts';
import { sleep } from '../src/util/async.ts';

test('circuit breaker: repeated 5xx from the exchange pauses scanning instead of hammering it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omnibook-bot-test-'));
  const cfg = structuredClone({ ...DEFAULTS, mode: 'mock', apiKey: null, durationS: 0, checkOnly: false }) as Config;
  cfg.ops = { ...cfg.ops, stateDir: join(dir, 'state'), logDir: join(dir, 'logs'), statusEveryS: 3600, consoleLevel: 'warn' };
  let priceCalls = 0;
  const http = {
    price: async () => { priceCalls++; throw new ApiError(521, null, 'origin down'); },
    marketStatus: async () => [{ asset: 'BTCUSDT', status: 'live', since: 0 }],
  } as unknown as OmnibookHttp;
  const broker: Broker = {
    kind: 'exchange',
    account: async () => ({ account_id: 'a', as_of: Date.now(), utc_day: '2026-11-25', available: 100e6, locked: 0, profit_today: 0, profit_all_time: 0 }),
    buy: async () => { throw new Error('no orders expected'); },
    openPositions: async () => [],
    settlements: async () => [],
  };
  const now = () => Date.now();
  const feed = { name: 'stub', start() {}, stop() {}, onTrade() {}, lastBefore: () => null, last: () => ({ p: 60000, t: now(), rx: now() }) } as SpotFeed;
  const vol = { ready: () => true, sigmaFor: () => 0.5, rangeZ: () => null, snapshot: () => ({ vfast: 0.5, fast: 0.5, slow: 0.5, secBars: 999 }) } as unknown as VolModel;
  const log = new Logger(cfg.ops.logDir, 'warn', 'test');
  const bot = new Bot({ cfg, http, broker, feed, vol, log, store: new StateStore(cfg.ops.stateDir, 'test'), instrument: { asset: 'BTCUSDT', source: 'binance-usdm-perp', tickSize: '0.10' }, grid: strikeGrid('0.10') });

  const run = bot.run();
  await sleep(1500);
  const callsAtTrip = priceCalls;
  await sleep(1500);
  const callsDuringPause = priceCalls - callsAtTrip;
  await bot.stop();
  await run;

  const lines = readdirSync(cfg.ops.logDir).flatMap((f) => readFileSync(join(cfg.ops.logDir, f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
  const trip = lines.find((l) => l.event === 'exchange_unavailable_pause');
  assert.ok(trip, 'breaker tripped');
  assert.equal(trip.pause_s, 15);
  assert.ok(callsAtTrip >= 5 && callsAtTrip <= 12, `calls before the trip settled: ${callsAtTrip}`);
  assert.ok(callsDuringPause <= cfg.scan.concurrency, `no new probes while paused (in-flight only): ${callsDuringPause}`);
});

test('neverHalt: a halt saved by an earlier run is cleared at startup and logged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omnibook-bot-test-'));
  const cfg = structuredClone({ ...DEFAULTS, mode: 'mock', apiKey: null, durationS: 0, checkOnly: false }) as Config;
  cfg.ops = { ...cfg.ops, stateDir: join(dir, 'state'), logDir: join(dir, 'logs'), statusEveryS: 3600, consoleLevel: 'warn' };
  cfg.risk.neverHalt = true;
  const store = new StateStore(cfg.ops.stateDir, 'test');
  const saved = store.load();
  saved.bankroll.halted = { reason: 'calibration', at: '2026-01-01T00:00:00.000Z', detail: 'outcomes -3.50 sd below' };
  store.save(saved, true);

  const http = {
    price: async () => { throw new ApiError(400, null, 'no quotes in this test'); },
    marketStatus: async () => [{ asset: 'BTCUSDT', status: 'live', since: 0 }],
  } as unknown as OmnibookHttp;
  const broker: Broker = {
    kind: 'exchange',
    account: async () => ({ account_id: 'a', as_of: Date.now(), utc_day: '2026-11-25', available: 100e6, locked: 0, profit_today: 0, profit_all_time: 0 }),
    buy: async () => { throw new Error('no orders expected'); },
    openPositions: async () => [],
    settlements: async () => [],
  };
  const now = () => Date.now();
  const feed = { name: 'stub', start() {}, stop() {}, onTrade() {}, lastBefore: () => null, last: () => ({ p: 60000, t: now(), rx: now() }) } as SpotFeed;
  const vol = { ready: () => false, sigmaFor: () => 0.5, rangeZ: () => null, snapshot: () => ({ vfast: 0.5, fast: 0.5, slow: 0.5, secBars: 0 }) } as unknown as VolModel;
  const log = new Logger(cfg.ops.logDir, 'warn', 'test');
  const bot = new Bot({ cfg, http, broker, feed, vol, log, store, instrument: { asset: 'BTCUSDT', source: 'binance-usdm-perp', tickSize: '0.10' }, grid: strikeGrid('0.10') });
  const run = bot.run();
  await sleep(300);
  await bot.stop();
  await run;

  const lines = readdirSync(cfg.ops.logDir).flatMap((f) => readFileSync(join(cfg.ops.logDir, f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.event === 'HALT_CLEARED' && l.reason === 'calibration'), 'clear is logged');
  assert.ok(!lines.some((l) => l.event === 'HALTED_FROM_PREVIOUS_RUN'));
  assert.equal(new StateStore(cfg.ops.stateDir, 'test').load().bankroll.halted, null, 'and persisted');
});
