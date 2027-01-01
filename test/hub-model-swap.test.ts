// !model local: swap a live thread to the local model; any Claude model swaps it back.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parse } from '../src/service/commands.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const say = async (h: Harness, threadId: string, text: string) => h.hub.incoming({ threadId, text, origin: 'web' });
const txt = (r: { kind: string; text?: string }): string => (r.kind === 'text' ? r.text! : `<${r.kind}>`);
const started = async (t: { after(f: () => unknown): void }) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  h.runner.autoReply = true;
  const id = await h.thread('x');
  await say(h, id, 'hello');
  await h.settle();
  return { h, id };
};
const model = (h: Harness, id: string) => h.hub.snapshot().sessions.find((x) => x.id === id)!.model;

test('!model accepts local; a new thread is sent as Claude', async (t) => {
  assert.deepEqual(parse('!model LOCAL'), { name: 'model', model: 'local' });
  const { h } = await started(t);
  assert.deepEqual([h.runner.puts[0]!.body.backend, h.runner.puts[0]!.body.model], ['claude', 'sonnet']);
});

test('!model local swaps to the local model; a Claude model swaps back', async (t) => {
  const { h, id } = await started(t);
  const a = await say(h, id, '!model local');
  assert.equal(txt(a), 'Switched to the local model; it applies from the next message.');
  assert.equal(h.runner.puts.at(-1)!.body.backend, 'local');
  assert.equal(model(h, id), 'local');
  const b = await say(h, id, '!model opus');
  assert.equal(txt(b), 'Switched to Claude (opus); it applies from the next message.');
  assert.deepEqual([h.runner.puts.at(-1)!.body.backend, h.runner.puts.at(-1)!.body.model], ['claude', 'opus']);
  await say(h, id, '!model local');
  assert.equal(txt(await say(h, id, '!model haiku')).startsWith('Switched to Claude (haiku)'), true);
  // Claude to Claude is the existing plain change
  assert.match(txt(await say(h, id, '!model sonnet')), /^Model set to sonnet/);
  assert.match(txt(await say(h, id, '!model opus')), /^Model set to opus/);
});

test('a refused swap changes nothing and says why: runner refusal, running turn', async (t) => {
  const { h, id } = await started(t);
  h.runner.failNext(
    'putSession',
    409,
    "the conversation is 120000 tokens, over the local model's limit of 98304: compact first",
  );
  assert.equal(
    txt(await say(h, id, '!model local')),
    "Not switched: the conversation is 120000 tokens, over the local model's limit of 98304: compact first",
  );
  assert.equal(model(h, id), 'sonnet');
  (h.runner as unknown as { update(k: string, p: object): void }).update(id, { state: 'running' });
  const n = h.runner.puts.length;
  assert.equal(txt(await say(h, id, '!model local')), 'A turn is running: try again when it finishes.');
  assert.equal(h.runner.puts.length, n, 'nothing is sent while a turn runs');
});

test('a session error in a local thread says to check the model server; a Claude thread is unchanged', async (t) => {
  const { h, id } = await started(t);
  const other = await h.thread('y');
  await say(h, other, 'hello');
  await h.settle();
  await say(h, id, '!model local');
  h.runner.emit({ type: 'session.error', key: id, code: 'exited', logRef: '1' });
  h.runner.emit({ type: 'session.error', key: other, code: 'exited', logRef: '2' });
  await h.settle();
  const said = h.chat.said.map((s) => s.text);
  assert.ok(
    said.includes(
      '⚠ session error: exited (log 1). This thread runs on the local model: check that the model server is on and reachable.',
    ),
  );
  assert.ok(said.includes('⚠ session error: exited (log 2)'));
});
