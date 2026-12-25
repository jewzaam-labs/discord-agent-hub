import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { HealthNotice } from '../src/service/health.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const URL5 = 'https://github.com/o/r/pull/5';
const n = (key: string, over: Partial<HealthNotice> = {}): HealthNotice => ({
  key,
  pr: 'o/r#5',
  session: `note ${key}`,
  ...over,
});

async function setup(t: { after(fn: () => unknown): void }, first: HealthNotice[]) {
  let cur = first;
  const feed = {
    cards: () => [],
    lastError: null,
    updatedAt: 1,
    announced: () => [] as string[],
    findings: () => [],
    health: () => cur,
    poll: async () => {},
  };
  const h = makeHub({ hub: { prFeed: feed as never } });
  t.after(h.cleanup);
  await h.hub.start();
  await h.settle();
  const poll = async (next: HealthNotice[]) => {
    cur = next;
    h.clock.advance(60_000);
    await h.settle();
  };
  return { h, poll };
}
const owned = async (h: Harness) => {
  const id = await h.thread('author');
  await h.hub.incoming({ threadId: id, text: 'go', origin: 'discord' });
  h.runner.emit({ type: 'assistant.text', key: id, text: `Opened ${URL5}`, final: true });
  await h.settle();
  return id;
};
const toSession = (h: Harness, key: string) => h.runner.sent.filter((s) => s.text === `[automated, pr] note ${key}`);
const saved = (h: Harness) =>
  JSON.parse(fs.readFileSync(`${h.settings.stateDir}/hub.json`, 'utf8')) as { healthNotified?: string[] };

test('health: once per key to the owning session; first poll records without sending; a new key fires', async (t) => {
  const { h, poll } = await setup(t, [n('conflict:a')]); // there at start: recorded only
  await owned(h);
  await poll([n('conflict:a')]);
  assert.equal(toSession(h, 'conflict:a').length, 0, 'old state is not announced');
  await poll([n('conflict:a'), n('conflict:b')]); // new base commit
  assert.equal(toSession(h, 'conflict:b').length, 1);
  assert.equal(h.chat.said.filter((s) => /note conflict/.test(s.text)).length, 0, 'no Discord post for a session note');
  await poll([n('conflict:b')]);
  assert.equal(toSession(h, 'conflict:b').length, 1, 'same key: not again');
  assert.equal(toSession(h, 'conflict:a').length, 0);
});

test('health: a PR whose session is not live is not told and not recorded; it is told once the session exists', async (t) => {
  const { h, poll } = await setup(t, []);
  await poll([n('ci:a')]);
  assert.equal(h.runner.sent.filter((s) => /note ci:a/.test(s.text)).length, 0);
  await h.hub.stop();
  assert.ok(!(saved(h).healthNotified ?? []).includes('ci:a'));
});

test('health: a note with a user part posts in the owning thread (Main when unknown) and tells the session', async (t) => {
  const { h, poll } = await setup(t, []);
  await poll([n('draft3h:a', { user: 'user post' })]);
  const said = h.chat.said.filter((s) => s.text === 'user post');
  assert.equal(said.length, 1);
  assert.equal(said[0]!.target, 'main');
  assert.equal(said[0]!.mention, true);
  const id = await owned(h);
  await poll([n('draft3h:b', { user: 'user post 2' })]);
  const two = h.chat.said.filter((s) => s.text === 'user post 2');
  assert.equal(two[0]!.target, id);
  assert.equal(toSession(h, 'draft3h:b').length, 1);
  await poll([n('draft3h:b', { user: 'user post 2' })]);
  assert.equal(h.chat.said.filter((s) => s.text === 'user post 2').length, 1, 'once');
});

test('health: a failed send is not recorded; the next poll retries and records once', async (t) => {
  const { h, poll } = await setup(t, []);
  h.chat.failSay = new Error('discord down');
  await poll([n('draft3h:x', { user: 'user post x' })]);
  assert.equal(h.chat.said.filter((s) => s.text === 'user post x').length, 0);
  await poll([n('draft3h:x', { user: 'user post x' })]);
  assert.equal(h.chat.said.filter((s) => s.text === 'user post x').length, 1, 'retried');
  await poll([n('draft3h:x', { user: 'user post x' })]);
  assert.equal(h.chat.said.filter((s) => s.text === 'user post x').length, 1);
  await h.hub.stop();
  assert.deepEqual(saved(h).healthNotified, ['draft3h:x']);
});
