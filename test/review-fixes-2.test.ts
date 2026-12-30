// Regression tests for the second review round (I1, I2).
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeHub } from '../testkit/fake-runner.ts';

const started = async (t: { after(f: () => unknown): void }, o?: Parameters<typeof makeHub>[0]) => {
  const h = makeHub(o);
  t.after(h.cleanup);
  await h.hub.start();
  return h;
};

test('I2: an absurd duration is refused by !in and schedules nothing', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const r = await h.hub.incoming({ threadId: id, text: '!in 99999999h x', origin: 'web' });
  assert.match((r as { text: string }).text, /at most 366 days/);
  assert.equal(h.hub.snapshot().schedules.length, 0);
});
