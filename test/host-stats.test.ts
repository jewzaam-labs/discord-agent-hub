import assert from 'node:assert/strict';
import test from 'node:test';
import { cpuPercent } from '../src/util/host-stats.ts';

test('cpuPercent: share of non-idle time between two readings', () => {
  assert.equal(cpuPercent({ idle: 100, total: 200 }, { idle: 150, total: 300 }), 50);
  assert.equal(cpuPercent({ idle: 0, total: 0 }, { idle: 0, total: 100 }), 100);
  assert.equal(cpuPercent({ idle: 5, total: 100 }, { idle: 5, total: 100 }), 0, 'no time passed');
});
