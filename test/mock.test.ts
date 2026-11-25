// Integration: the HTTP client against the local mock exchange (auth, validation, price checks, RFQs, idempotency).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockExchange } from '../src/sim/mock.ts';
import { SimFeed } from '../src/market/feeds.ts';
import { ApiError, OmnibookHttp } from '../src/exchange/http.ts';
import { lengthContract, strikeFor, strikeGrid } from '../src/exchange/contracts.ts';
import { sleep } from '../src/util/async.ts';

const ins = { asset: 'BTCUSDT', source: 'binance-usdm-perp', tickSize: '0.10' };
const opts = (base: string, key: string | null) => ({ base, key, timeoutMs: 5000, rfqTimeoutMs: 8000, priceRate: 20, priceBurst: 40, rfqRate: 20, readRate: 20 });

test('mock exchange end to end through the HTTP client', async () => {
  const feed = new SimFeed(60000, 0.5, 0.1);
  feed.start();
  const mock = new MockExchange({ feed, startingUsd: 100 });
  const base = await mock.start();
  try {
    await sleep(300);
    const anon = new OmnibookHttp(opts(base, null));
    const cat = await anon.catalog();
    assert.equal(cat.sources[0].assets[0].tick_size, '0.10');
    assert.equal((await anon.marketStatus())[0].status, 'live');
    // private endpoints: the client refuses locally without a key, and the server answers 401 without auth
    await assert.rejects(anon.account(), /API key is required/);
    const raw = await fetch(`${base}/account`);
    assert.equal(raw.status, 401);
    assert.equal(((await raw.json()) as { code: string }).code, 'unauthorized');

    const http = new OmnibookHttp(opts(base, 'aex_demo_test_key'));
    const a0 = await http.account();
    assert.equal(a0.available, 100e6);

    // validation: strike off the 0.10 grid
    const badC = lengthContract(ins, true, '60000.05', 120);
    await assert.rejects(http.price(badC, 1), (e: unknown) => e instanceof ApiError && e.code === 'validation');

    // a deep ITM Up should be offered cheaply by the hi-vol maker
    const S = feed.last()!.p;
    const strike = strikeFor(S, 0.5, 120, 1.2, true, strikeGrid('0.10'));
    const c = lengthContract(ins, true, strike, 120);
    const pr = await http.price(c, 10);
    assert.ok(pr.best, 'quoted');
    assert.ok(pr.sweep && pr.sweep.levels.length >= 1);

    // RFQ fills within the limit, after the ~1 s batch delay
    const t0 = Date.now();
    const req = { client_rfq_id: 'test-1', mode: 'instant' as const, side: 'buy_yes' as const, contract: c, size: 2, limit_price: 999 };
    const r1 = await http.rfq(req);
    assert.ok(Date.now() - t0 >= 1000, 'priced a second later');
    assert.ok(r1.fills.length >= 1);
    assert.equal(r1.fills[0].role, 'requester');
    assert.equal(r1.fills[0].contract.legs[0].T, r1.fills[0].filled_at + 120_000, 'exact expiry T = filled_at + length');

    // idempotent repeat returns the same result; a changed payload conflicts
    const r2 = await http.rfq(req);
    assert.equal(r2.rfq_id, r1.rfq_id);
    await assert.rejects(http.rfq({ ...req, size: 3 }), (e: unknown) => e instanceof ApiError && e.code === 'conflict');

    // money moved and the position is listed
    const a1 = await http.account();
    const cost = r1.fills.reduce((s, f) => s + f.price * f.size * 1000, 0);
    assert.equal(a1.available, 100e6 - cost);
    assert.equal(a1.locked, cost);
    const pos = await http.allPositions();
    assert.equal(pos.length, r1.fills.length);
    assert.equal(pos[0].fill.client_rfq_id, 'test-1');

    // a limit below every quote is rejected with nothing filled
    const r3 = await http.rfq({ ...req, client_rfq_id: 'test-2', limit_price: 1 });
    assert.equal(r3.status, 'rejected');
    assert.equal(r3.reason?.cause, 'price_above_limit');
  } finally {
    mock.stop();
    feed.stop();
  }
});
