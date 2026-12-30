import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const setup = async (t: { after(f: () => unknown): void }) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread();
  const base = unread(h, id); // the "Thread created" line
  const put = (name: string, v: unknown) =>
    fs.writeFileSync(path.join(h.settings.stateDir, 'inject', name), JSON.stringify(v));
  const poll = async () => {
    h.clock.advance(31_000);
    await h.settle();
  };
  return { h, id, put, poll, base };
};
const owner = (h: Harness, id: string, text: string) =>
  h.hub.incoming({ threadId: id, text, origin: 'web' }).then(() => h.settle());
const final = async (h: Harness, key: string, text: string) => {
  h.runner.emit({ type: 'assistant.text', key, text, final: true });
  h.runner.emit({ type: 'turn.finished', key, result: 'success' });
  const session = h.runner.sessions.get(key)!;
  h.runner.emit({ type: 'session.updated', key, session: { ...session, state: 'stopped', live: true } });
  await h.settle();
};
const st = (h: Harness) =>
  (h.hub as unknown as { store: { state: { threads: Record<string, { origin?: string }> } } }).store.state;
const unread = (h: Harness, id: string) => h.hub.snapshot().unread[id] ?? 0;

test('owner input: reply is unread', async (t) => {
  const { h, id, base } = await setup(t);
  await owner(h, id, 'hello');
  await final(h, id, 'hi back');
  assert.equal(unread(h, id), base + 1);
  const say = h.chat.replies.find((m) => m.text === 'hi back')!;
  assert.ok(!say.silent);
  assert.ok(!h.hub.history(id).find((m) => m.text === 'hi back')!.quiet);
  assert.equal(st(h).threads[id]!.origin, 'owner');
});

test('automatic input: replies (also self-started ones) are quiet and silent until the owner writes again', async (t) => {
  const { h, id, put, poll, base } = await setup(t);
  await owner(h, id, 'hello');
  await final(h, id, 'hi back');
  put('a.json', { threadId: id, text: 'PR merged', from: 'pr-notify' });
  await poll();
  assert.equal(st(h).threads[id]!.origin, 'auto');
  await final(h, id, 'noted, cleaning up');
  await final(h, id, 'background task finished'); // a turn the session started itself
  const say = (x: string) => h.chat.replies.find((m) => m.text === x)!;
  for (const x of ['noted, cleaning up', 'background task finished']) {
    assert.equal(say(x).silent, true, x);
    assert.equal(h.hub.history(id).find((m) => m.text === x)!.quiet, true, x);
  }
  assert.equal(unread(h, id), base + 1, 'only the owner-origin reply counts');
  await owner(h, id, 'thanks');
  await final(h, id, 'welcome');
  assert.ok(!say('welcome').silent);
  assert.equal(unread(h, id), base + 2);
});

test('origin survives a restart (persisted in the thread record)', async (t) => {
  const { h, id, put, poll } = await setup(t);
  put('a.json', { threadId: id, text: 'x', from: 'ci' });
  await poll();
  await h.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8'));
  assert.equal(saved.threads[id].origin, 'auto');
});

test('an automatic input during an owner turn does not silence that reply', async (t) => {
  const { h, id, put, poll } = await setup(t);
  await owner(h, id, 'long job please');
  put('a.json', { threadId: id, text: 'CI failed', from: 'ci' });
  await poll();
  assert.equal(st(h).threads[id]!.origin, 'owner');
});

test('notice lines for a thread are quiet and silent; the todo and Main notices keep pinging', async (t) => {
  const { h, id, put, poll, base } = await setup(t);
  put('a.json', { threadId: id, text: 'needs you', from: 'ci', forUser: true });
  await poll();
  assert.equal(h.chat.said.find((m) => m.text === 'needs you')!.silent, true);
  assert.equal(h.hub.history(id).find((m) => m.text === 'needs you')!.quiet, true);
  assert.equal(unread(h, id), base);
});

test('agent todo: add records one prefixed message, listed on the board; done only its own', async (t) => {
  const { h, id, put, poll, base } = await setup(t);
  const other = await h.thread('other');
  put('a.json', { op: 'todo-add', threadId: id, text: '  make the ghcr\n package public ' });
  await poll();
  const posts = h.chat.said.filter((m) => /todo:/.test(m.text));
  assert.equal(posts.length, 1);
  assert.deepEqual(
    [posts[0]!.text, !!posts[0]!.silent],
    ['[agent] todo: make the ghcr package public', true], // the to-do list is the unread signal, not the chat line
  );
  assert.equal(unread(h, id), base); // the agent to-do is not unread
  const items = h.hub.snapshot().todos;
  assert.equal(items.length, 1);
  assert.equal(items[0]!.text, '[agent] make the ghcr package public');
  assert.equal(items[0]!.agent, true);
  // another thread cannot finish it; a missing id is told to the session
  put('b.json', { op: 'todo-done', threadId: other, id: items[0]!.id });
  await poll();
  assert.equal(h.hub.snapshot().todos.filter((x) => !x.done).length, 1);
  assert.ok(h.runner.sent.some((s) => /not done: no open agent to-do/.test(s.text)));
  put('c.json', { op: 'todo-done', threadId: id, id: items[0]!.id });
  await poll();
  assert.equal(h.hub.snapshot().todos.filter((x) => !x.done).length, 0);
});

test('agent todo: owner todos cannot be finished by an agent; length and count limits', async (t) => {
  const { h, id, put, poll } = await setup(t);
  await h.hub.incoming({ threadId: id, text: '!todo mine', origin: 'web' });
  const mine = h.hub.snapshot().todos[0]!;
  put('a.json', { op: 'todo-done', threadId: id, id: mine.id });
  await poll();
  assert.equal(h.hub.snapshot().todos[0]!.done, undefined);
  put('b.json', { op: 'todo-add', threadId: id, text: 'x'.repeat(141) });
  await poll();
  assert.equal(h.hub.snapshot().todos.length, 1);
  assert.ok(h.runner.sent.some((s) => /141 characters/.test(s.text)));
  for (let n = 0; n < 11; n++) {
    put(`c${n}.json`, { op: 'todo-add', threadId: id, text: `t${n}` });
    await poll();
  }
  assert.equal(h.hub.snapshot().todos.filter((x) => x.agent).length, 10);
  assert.equal(h.chat.said.filter((m) => /todo: t/.test(m.text)).length, 10);
  assert.ok(h.runner.sent.some((s) => /already has 10 open/.test(s.text)));
});
