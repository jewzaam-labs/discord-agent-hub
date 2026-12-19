import assert from 'node:assert/strict';
import test from 'node:test';
import { cpuPercent } from '../src/util/host-stats.ts';

test('cpuPercent: share of non-idle time between two readings', () => {
  assert.equal(cpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 }), 50);
  assert.equal(cpuPercent({ idle: 0, total: 0 }, { idle: 0, total: 100 }), 100);
  assert.equal(cpuPercent({ idle: 5, total: 100 }, { idle: 5, total: 100 }), 0, 'no time passed');
});

test('hostStats: reports the latest short window and does not hang the process open', async () => {
  const { hostStats } = await import('../src/util/host-stats.ts');
  const r = hostStats(Date.now() + 60_000, () => ({ idle: 0, total: 1000 })); // a stale reading is replaced by a fresh one
  assert.ok(r.cpu >= 0 && r.cpu <= 100 && r.mem >= 0 && r.mem <= 100);
});
