import assert from 'node:assert/strict';
import test from 'node:test';
import { QUESTION_MAX_MS } from '../src/service/types.ts';
import type { Question } from '../src/service/types.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const MIN = 60_000;
const Q: Question = {
  requestId: 'r1',
  questions: [{ question: 'Which?', header: 'h', multiSelect: false, options: [{ label: 'a', description: '' }] }],
};
const started = async (t: { after(f: () => unknown): void }, o?: Parameters<typeof makeHub>[0]) => {
  const h = makeHub(o);
  t.after(h.cleanup);
  await h.hub.start();
  return h;
};
/** A thread whose session asks Q; the fake runner holds the question like the real one. */
const asked = async (h: Harness, q: Question = Q) => {
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: 'go', origin: 'discord' });
  h.runner.sessions.get(id)!.question = q;
  h.runner.emit({ type: 'question.asked', key: id, question: q });
  await h.settle();
  return id;
};
const card = (h: Harness, id: string) => h.hub.history(id).find((m) => m.role === 'question')!;

test('the question gets a 30 minute deadline; at the deadline the card expires and the session is told', async (t) => {
  const h = await started(t);
  const id = await asked(h);
  const t0 = h.clock.now();
  assert.equal(card(h, id).question!.expiresAt, t0 + QUESTION_MAX_MS);
  assert.equal(h.hub.snapshot().sessions[0]!.asking, true);
  h.clock.advance(30 * MIN - 1);
  await h.settle();
  assert.equal(h.runner.expired.length, 0, 'not before the deadline');
  h.clock.advance(1);
  await h.settle();
  const c = card(h, id);
  assert.deepEqual([c.closed, c.expired], [true, true]);
  assert.equal(h.hub.snapshot().sessions[0]!.asking, false, 'the thread is no longer waiting for the owner');
  assert.equal(h.chat.cancelled.length >= 1, true, 'the Discord poll is closed');
  assert.ok(h.chat.texts(id).some((x) => /question expired: no answer in 30 min/.test(x)));
  assert.equal(h.runner.expired.length, 1);
  const e = h.runner.expired[0]!;
  assert.deepEqual([e.key, e.requestId], [id, 'r1']);
  assert.match(e.message, /did not answer within 30 min, so the question expired/);
  assert.match(e.message, /do not ask the same question again/);
  assert.equal(h.runner.answers.length, 0);
});

test('an answer before the deadline wins: no expiry later', async (t) => {
  const h = await started(t);
  const id = await asked(h);
  h.clock.advance(10 * MIN);
  assert.equal(await h.hub.answer(id, 'r1', { 'Which?': 'a' }), true);
  h.clock.advance(60 * MIN);
  await h.settle();
  assert.equal(h.runner.expired.length, 0);
  assert.equal(card(h, id).expired, undefined);
});

test('an answer after the deadline is refused and never reaches the session', async (t) => {
  const h = await started(t);
  const id = await asked(h);
  h.clock.advance(30 * MIN);
  await h.settle();
  assert.equal(h.hub.questionExpired(id, 'r1'), true);
  assert.equal(await h.hub.answer(id, 'r1', { 'Which?': 'a' }), false);
  assert.equal(h.runner.answers.length, 0);
});

test('the setting lowers the deadline; anything above 30 minutes is clamped with a log line', async (t) => {
  const h = await started(t, { settings: { questionTimeoutMin: 5 } });
  const id = await asked(h);
  assert.equal(card(h, id).question!.expiresAt, h.clock.now() + 5 * MIN);
  const prompt = h.runner.puts[0]!.body.appendSystemPrompt!;
  assert.match(
    prompt,
    /Questions you ask the owner expire after 5 min \(max 30 minutes\); ask only when truly blocked/,
  );
  assert.match(prompt, /never ask the same question twice/);
  const big = await started(t, { settings: { questionTimeoutMin: 99 } });
  const id2 = await asked(big);
  assert.equal(card(big, id2).question!.expiresAt, big.clock.now() + QUESTION_MAX_MS);
  assert.ok(big.logs.some((l) => /above the 30 minute cap/.test(String(l[0]))));
  assert.match(big.runner.puts[0]!.body.appendSystemPrompt!, /expire after 30 min/);
});

test('the test override is in seconds and still capped', async (t) => {
  const h = await started(t, { settings: { questionTimeoutSec: 7 } });
  const id = await asked(h);
  assert.equal(card(h, id).question!.expiresAt, h.clock.now() + 7000);
  const big = await started(t, { settings: { questionTimeoutSec: 99_999 } });
  const id2 = await asked(big);
  assert.equal(card(big, id2).question!.expiresAt, big.clock.now() + QUESTION_MAX_MS);
});

test('an old runner (no expire route) gets an answer carrying the expiry text', async (t) => {
  const h = await started(t);
  h.runner.oldRunner = true;
  await asked(h);
  h.clock.advance(30 * MIN);
  await h.settle();
  assert.equal(h.runner.answers.length, 1);
  assert.match(h.runner.answers[0]!.answers['Which?']!, /the question expired. Do not wait for an answer/);
});

test('a runner that was down at the deadline is told again when the session is next updated', async (t) => {
  const h = await started(t);
  const id = await asked(h);
  h.runner.failNext('expire', 503);
  h.clock.advance(30 * MIN);
  await h.settle();
  assert.equal(h.runner.expired.length, 0);
  assert.equal(h.hub.snapshot().sessions[0]!.asking, false, 'the board already shows it expired');
  h.runner.emit({ type: 'session.updated', key: id, session: { ...h.runner.sessions.get(id)! } });
  await h.settle();
  assert.equal(h.runner.expired.length, 1);
});

test('hub restart: an open question keeps its deadline; one past the cap expires at start', async (t) => {
  const h1 = makeHub();
  await h1.hub.start();
  const id = await asked(h1);
  const sess = { ...h1.runner.sessions.get(id)! };
  const t0 = h1.clock.now();
  await h1.hub.stop();
  for (const [later, expires] of [
    [20 * MIN, false],
    [45 * MIN, true],
  ] as const) {
    const h2 = makeHub({ dir: h1.dir });
    t.after(h2.cleanup);
    h2.clock.t = t0 + later;
    h2.runner.sessions.set(id, { ...sess });
    await h2.hub.start();
    await h2.settle();
    assert.equal(h2.runner.expired.length, expires ? 1 : 0, `after ${later / MIN} min`);
    if (!expires) {
      h2.clock.advance(10 * MIN);
      await h2.settle();
      assert.equal(h2.runner.expired.length, 1, 're-armed for the original deadline');
    }
    await h2.hub.stop();
  }
});
