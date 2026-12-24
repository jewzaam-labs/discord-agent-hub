import assert from 'node:assert/strict';
import test from 'node:test';
import { deadline } from '../src/web/public/qtimer.js';

const MIN = 60_000;

test('question card deadline: countdown in minutes, amber from five minutes, expired text', () => {
  const t0 = 1_000_000;
  const end = t0 + 30 * MIN;
  assert.deepEqual(deadline(end, t0 + 6 * MIN, false, t0), { text: 'Answer within 24 min', amber: false });
  assert.deepEqual(deadline(end, t0 + 25 * MIN, false, t0), { text: 'Answer within 5 min', amber: true });
  assert.deepEqual(deadline(end, t0 + 25 * MIN - 1, false, t0), { text: 'Answer within 6 min', amber: false });
  assert.deepEqual(deadline(end, end - 20_000, false, t0), { text: 'Answer within 20 s', amber: true });
  assert.deepEqual(deadline(end, end, false, t0), { text: 'Expiring now', amber: true });
  assert.deepEqual(deadline(end, end + MIN, true, t0), { text: 'Expired: no answer in 30 min', amber: false });
  assert.equal(deadline(t0 + 7000, t0 + 9000, true, t0).text, 'Expired: no answer in 7 s');
});
