import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeHub } from '../testkit/fake-runner.ts';

const setup = async (t: { after(f: () => unknown): void }) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const dir = path.join(h.settings.stateDir, 'inject');
  const put = (name: string, v: unknown) =>
    fs.writeFileSync(path.join(dir, name), typeof v === 'string' ? v : JSON.stringify(v));
  const poll = async () => {
    h.clock.advance(31_000);
    await h.settle();
  };
  return { h, dir, put, poll };
};

test('inject-ready marker exists while the hub runs and is removed at stop', async (t) => {
  const { h } = await setup(t);
  const marker = path.join(h.settings.stateDir, 'inject-ready');
  assert.ok(fs.existsSync(marker));
  assert.ok(fs.statSync(path.join(h.settings.stateDir, 'inject')).isDirectory());
  await h.hub.stop();
  assert.ok(!fs.existsSync(marker));
});

test('agent notice: raw, prefixed, chat entry inject; file deleted', async (t) => {
  const { h, dir, put, poll } = await setup(t);
  const id = await h.thread();
  put('a.json', { threadId: id, text: 'PR is approved', from: 'pr-notify' });
  put('b.json.tmp', { threadId: id, text: 'half', from: 'x' });
  await poll();
  assert.deepEqual(
    h.runner.sent.map((s) => s.text),
    ['[automated, pr-notify] PR is approved'],
  );
  assert.ok(h.hub.history(id).some((m) => m.role === 'inject' && m.text === 'PR is approved'));
  assert.deepEqual(fs.readdirSync(dir), ['b.json.tmp']);
});

test('forUser notice is posted with a mention, not sent to the session', async (t) => {
  const { h, put, poll } = await setup(t);
  const id = await h.thread();
  put('a.json', { threadId: id, text: 'needs you', from: 'pr-notify', forUser: true });
  await poll();
  assert.equal(h.runner.sent.length, 0);
  assert.ok(h.chat.said.some((m) => m.target === id && m.text === 'needs you' && m.mention === true));
  assert.ok(h.hub.history(id).some((m) => m.role === 'system' && m.text === 'needs you'));
});

test('invalid, unknown-thread and closed-thread files are deleted without delivery', async (t) => {
  const { h, dir, put, poll } = await setup(t);
  const id = await h.thread();
  const closed = await h.thread('gone');
  await h.hub.incoming({ threadId: closed, text: '!close', origin: 'discord' });
  put('1.json', 'not json');
  put('2.json', { threadId: id, text: '', from: 'x' });
  put('3.json', { threadId: '../x', text: 't', from: 'x' });
  put('4.json', { threadId: id, text: 't' });
  put('5.json', { threadId: '999999', text: 't', from: 'x' });
  put('6.json', { threadId: closed, text: 't', from: 'x' });
  const before = h.chat.said.length;
  await poll();
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(h.runner.sent.length, 0);
  assert.equal(h.chat.said.length, before);
});

test('a failed delivery keeps the file for the next poll; a later success delivers it once', async (t) => {
  const { h, dir, put, poll } = await setup(t);
  const id = await h.thread();
  put('a.json', { threadId: id, text: 'CI failing', from: 'pr-review' });
  h.runner.failNext('send', 503);
  await poll();
  assert.equal(h.runner.sent.length, 0);
  assert.deepEqual(fs.readdirSync(dir), ['a.json'], 'kept for a retry');
  assert.ok(!h.hub.history(id).some((m) => m.text === 'CI failing'), 'no chat entry before delivery');
  await poll();
  assert.deepEqual(
    h.runner.sent.map((s) => s.text),
    ['[automated, pr-review] CI failing'],
  );
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(h.hub.history(id).filter((m) => m.text === 'CI failing').length, 1);
});

test('a forUser notice Discord refuses is retried, not lost', async (t) => {
  const { h, dir, put, poll } = await setup(t);
  const id = await h.thread();
  put('a.json', { threadId: id, text: 'needs you', from: 'pr-review', forUser: true });
  h.chat.failSayAll = new Error('discord down');
  await poll();
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
  h.chat.failSayAll = null;
  await poll();
  assert.ok(h.chat.said.some((m) => m.target === id && m.text === 'needs you'));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('unread notice is posted silently without a mention and counts as unread', async (t) => {
  const { h, put, poll } = await setup(t);
  const id = await h.thread();
  put('a.json', { threadId: id, text: 'Hub deployed', from: 'auto-deploy', unread: true });
  put('b.json', { threadId: id, text: 'bad', from: 'auto-deploy', unread: 'yes' });
  await poll();
  assert.equal(h.runner.sent.length, 0);
  assert.ok(h.chat.said.some((m) => m.target === id && m.text === 'Hub deployed' && !m.mention));
  assert.ok(!h.chat.said.some((m) => m.text === 'bad'));
  const e = h.hub.history(id).find((m) => m.text === 'Hub deployed');
  assert.equal(e?.role, 'system');
  assert.ok(!e?.quiet);
});

test('main accepts forUser and unread notices only; unread counts on the Main row', async (t) => {
  const { h, dir, put, poll } = await setup(t);
  put('a.json', { threadId: 'main', text: 'Hub deployed', from: 'auto-deploy', unread: true });
  put('b.json', { threadId: 'main', text: 'plain', from: 'x' });
  await poll();
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.ok(h.chat.said.some((m) => m.target === 'main' && m.text === 'Hub deployed' && !m.mention));
  assert.ok(!h.chat.said.some((m) => m.text === 'plain'));
  assert.equal(h.runner.sent.length, 0);
  assert.equal(h.hub.snapshot().unread['main'], 1);
});
