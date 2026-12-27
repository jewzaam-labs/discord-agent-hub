import assert from 'node:assert/strict';
import test from 'node:test';
import { quotaGateHeld } from '../src/web/public/format.js';
import { normalizeState } from '../src/service/state.ts';
import type { Quota } from '../src/service/types.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const H = 3_600_000;
const NOW = 1_800_000_000_000;
// 80% used after 30% of the time = over; 30% used after 50% = green
const OVER = { percentLeft: 20, resetsAt: NOW + 3.5 * H, windowMs: 5 * H };
const GREEN = { percentLeft: 70, resetsAt: NOW + 84 * H, windowMs: 168 * H };
const q = (five: typeof OVER | null, seven: typeof OVER): Quota =>
  ({ ...seven, label: '7-day', ...(five ? { fiveHour: { ...five, label: '5-hour' } } : {}) }) as Quota;

test('quotaGateHeld: each condition against which windows are over', () => {
  const cases: [string | undefined, Quota, boolean][] = [
    [undefined, q(OVER, OVER), false],
    ['always', q(OVER, OVER), false],
    ['5h', q(OVER, GREEN), true],
    ['5h', q(GREEN, OVER), false],
    ['7d', q(GREEN, OVER), true],
    ['7d', q(OVER, GREEN), false],
    ['both', q(OVER, GREEN), true],
    ['both', q(GREEN, OVER), true],
    ['both', q(GREEN, GREEN), false],
  ];
  for (const [gate, quota, held] of cases) assert.equal(quotaGateHeld(gate, quota, NOW), held, `${gate}`);
});

test('quotaGateHeld: a missing window or unknown reset counts as green', () => {
  assert.equal(quotaGateHeld('5h', null, NOW), false);
  assert.equal(quotaGateHeld('5h', q(null, OVER), NOW), false); // plan without a 5-hour window
  assert.equal(quotaGateHeld('7d', q(null, { percentLeft: 1, resetsAt: null as never, windowMs: H }), NOW), false);
  assert.equal(
    quotaGateHeld('7d', q(null, { percentLeft: 1, resetsAt: NOW + H, windowMs: undefined as never }), NOW),
    false,
  );
});

// the hub under test reads this quota; the tests flip it
function hubWith(initial: Quota | null): { h: Harness; set: (x: Quota | null) => void } {
  let cur = initial;
  const h = makeHub({ hub: { quota: () => cur } });
  h.clock.advance(Math.max(0, NOW - h.clock.now()));
  return { h, set: (x) => void (cur = x) };
}
const say = (h: Harness, id: string, text: string) => h.hub.incoming({ threadId: id, text, origin: 'web' });
const txt = (r: { kind: string; text?: string }): string => (r.kind === 'text' ? r.text! : `<${r.kind}>`);
const row = (h: Harness, id: string) => h.hub.snapshot().sessions.find((x) => x.id === id)!;

test('quota hold: messages are held, then sent by themselves when the quota is green', async (t) => {
  const { h, set } = hubWith(q(OVER, GREEN));
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread();
  assert.match(txt(await say(h, id, '!quota 5h')), /Held now/);
  assert.deepEqual([row(h, id).quotaGate, row(h, id).quotaHeld, row(h, id).paused], ['5h', true, false]);
  await say(h, id, 'one');
  await say(h, id, 'two');
  assert.equal(h.runner.sent.length, 0);
  assert.equal(row(h, id).held, 2);
  h.clock.advance(60_000);
  await h.settle();
  assert.equal(h.runner.sent.length, 0, 'still over: nothing sent');
  set(q(GREEN, GREEN));
  h.clock.advance(60_000);
  await h.settle();
  assert.equal(h.runner.sent.length, 1);
  assert.match(h.runner.sent[0]!.text, /one\n\n---\n\n\[.*\] two$/);
  assert.deepEqual([row(h, id).held, row(h, id).quotaHeld], [0, false]);
});

test('quota hold: resume is refused while held; a manual pause stays after the quota clears', async (t) => {
  const { h, set } = hubWith(q(OVER, GREEN));
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread();
  await say(h, id, '!quota 5h');
  await say(h, id, '!pause');
  await say(h, id, 'queued');
  assert.match(txt(await say(h, id, '!resume')), /Held for quota \(1 message queued\)/);
  assert.equal(row(h, id).paused, true);
  set(q(GREEN, GREEN));
  h.clock.advance(60_000);
  await h.settle();
  assert.equal(h.runner.sent.length, 0, 'manually paused: not flushed');
  assert.deepEqual([row(h, id).paused, row(h, id).held, row(h, id).quotaHeld], [true, 1, false]);
  assert.match(txt(await say(h, id, '!resume')), /sent 1 message/);
  assert.equal(h.runner.sent.length, 1);
});

test('quota hold: changing the condition to one that is met releases it at once', async (t) => {
  const { h } = hubWith(q(OVER, GREEN));
  t.after(h.cleanup);
  const id = await h.thread();
  await say(h, id, '!quota both');
  await say(h, id, 'wait');
  assert.equal(h.runner.sent.length, 0);
  await say(h, id, '!quota 7d'); // 7-day is green
  assert.equal(h.runner.sent.length, 1);
  await say(h, id, '!quota 5h');
  await say(h, id, 'again');
  assert.equal(row(h, id).held, 1);
  await say(h, id, '!quota always');
  assert.equal(h.runner.sent.length, 2);
  assert.equal(row(h, id).quotaGate, 'always');
  assert.match(txt(await say(h, id, '!quota nope')), /!quota takes one of/);
});

test('quota hold: the condition and the held messages survive a state reload', async (t) => {
  const { h } = hubWith(q(OVER, GREEN));
  t.after(h.cleanup);
  const id = await h.thread();
  await say(h, id, '!quota 5h');
  await say(h, id, 'kept');
  const raw = JSON.parse(JSON.stringify(h.hub['store'].state)) as unknown;
  const back = normalizeState(raw, () => {});
  assert.equal(back.threads[id]!.quotaGate, '5h');
  assert.equal(back.threads[id]!.held!.length, 1);
  (raw as { threads: Record<string, { quotaGate: string }> }).threads[id]!.quotaGate = 'weekly'; // junk is dropped
  assert.equal(normalizeState(raw, () => {}).threads[id]!.quotaGate, undefined);
});
