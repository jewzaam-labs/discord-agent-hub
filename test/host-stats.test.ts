import assert from 'node:assert/strict';
import test from 'node:test';
import { cpuPercent } from '../src/util/host-stats.ts';

test('cpuPercent: share of non-idle time between two readings', () => {
  assert.equal(cpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 }), 50);
  assert.equal(cpuPercent({ idle: 0, total: 0 }, { idle: 0, total: 100 }), 100);
  assert.equal(cpuPercent({ idle: 5, total: 100 }, { idle: 5, total: 100 }), 0, 'no time passed');
});

test('hostStats: no CPU reading before the first window (null, not a fake 0); then a percentage', async () => {
  const { hostStats } = await import('../src/util/host-stats.ts');
  assert.equal(hostStats().cpu, null, 'the timer has not ticked yet');
  await new Promise((r) => setTimeout(r, 5200));
  const r = hostStats();
  assert.ok(typeof r.cpu === 'number' && r.cpu >= 0 && r.cpu <= 100 && r.mem >= 0 && r.mem <= 100);
});
