import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scanner } from '../src/strategy/scanner.ts';

test('every cell is scanned once before any repeats', () => {
  const s = new Scanner([60, 120], [0.3, 0.9], ['up', 'down'], 0.03);
  const seen = new Set<string>();
  let t = 1_000_000;
  for (let i = 0; i < s.cells.length; i++) {
    const [c] = s.pick(1, t, new Set());
    assert.ok(!seen.has(c.key), `repeat before full pass: ${c.key}`);
    seen.add(c.key);
    s.record(c, -0.1, t);
    t += 100;
  }
  assert.equal(seen.size, s.cells.length);
});

test('a hot cell is rechecked far more often than cold ones, but cold ones are not starved', () => {
  const s = new Scanner([60, 120, 300], [0.3, 0.6, 0.9], ['up', 'down'], 0.03);
  let t = 1_000_000;
  for (const c of s.cells) { s.record(c, -0.2, t); t += 10; }
  const hot = s.cells[4];
  const counts = new Map<string, number>();
  for (let i = 0; i < 2000; i++) {
    t += 100;
    const [c] = s.pick(1, t, new Set());
    counts.set(c.key, (counts.get(c.key) ?? 0) + 1);
    s.record(c, c === hot ? 0.05 : -0.2, t);
  }
  const hotN = counts.get(hot.key) ?? 0;
  const coldMin = Math.min(...s.cells.filter((c) => c !== hot).map((c) => counts.get(c.key) ?? 0));
  assert.ok(hotN > 4 * coldMin, `hot ${hotN} vs coldest ${coldMin}`);
  assert.ok(coldMin >= 20, `cold cells still scanned: ${coldMin}`);
});

test('busy cells are skipped', () => {
  const s = new Scanner([60], [0.3], ['up', 'down'], 0.03);
  const [a] = s.pick(1, 1, new Set());
  const [b] = s.pick(1, 1, new Set([a.key]));
  assert.notEqual(a.key, b.key);
});
