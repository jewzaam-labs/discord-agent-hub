import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quotaFileOf } from '../scripts/quota-shape.mjs';

const usage = {
  seven_day: { utilization: 19, resets_at: '2026-12-15T00:00:00Z' },
  five_hour: { utilization: 62, resets_at: '2026-12-12T14:10:00Z' },
};

test('quotaFileOf: 7-day with the 5-hour window added only when the plan reports one', () => {
  assert.deepEqual(quotaFileOf(usage), {
    percentLeft: 81,
    resetsAt: '2026-12-15T00:00:00Z',
    label: '7-day',
    windowHours: 168,
    fiveHour: { percentLeft: 38, resetsAt: '2026-12-12T14:10:00Z', label: '5-hour', windowHours: 5 },
  });
  const none = [{ seven_day: usage.seven_day }, { ...usage, five_hour: null }, { ...usage, five_hour: {} }];
  for (const u of none)
    assert.deepEqual(quotaFileOf(u), {
      percentLeft: 81,
      resetsAt: '2026-12-15T00:00:00Z',
      label: '7-day',
      windowHours: 168,
    });
});
test('quotaFileOf: no numeric main bucket is null; five_hour as main bucket gets no nested window', () => {
  assert.equal(quotaFileOf({}), null);
  assert.equal(quotaFileOf(null), null);
  assert.equal(quotaFileOf({ seven_day: { utilization: '1' }, five_hour: usage.five_hour }), null);
  const q = quotaFileOf(usage, 'five_hour');
  assert.equal(q?.label, '5-hour');
  assert.equal('fiveHour' in q!, false);
});
