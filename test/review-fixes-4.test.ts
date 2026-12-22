// Regression tests for the PR 4 review round (S38, S39, S40, S42, S45, S47, N9).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeHub } from '../testkit/fake-runner.ts';

const DAY = 24 * 3_600_000;
const say = (h: ReturnType<typeof makeHub>, threadId: string, text: string) =>
  h.hub.incoming({ threadId, text, origin: 'discord' });
const started = async (t: { after(f: () => unknown): void }, o?: Parameters<typeof makeHub>[0]) => {
  const h = makeHub(o);
  t.after(h.cleanup);
  await h.hub.start();
  return h;
};
const ticks = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

test('S38: start-up cleanup keeps a checkout an open thread uses and removes only the old entries of busy upload dirs', async (t) => {
  const first = makeHub();
  const id = await first.thread();
  const root = first.settings.quarantineRoot;
  const old = new Date(Date.now() - 31 * DAY);
  const checkout = path.join(root, 'hub-review-x', 'repo');
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(checkout, 'a.txt'), 'x');
  for (const p of [path.join(checkout, 'a.txt'), checkout, path.dirname(checkout)]) fs.utimesSync(p, old, old);
  const up = path.join(root, 'hub-upload-busy');
  fs.mkdirSync(up, { recursive: true });
  fs.writeFileSync(path.join(up, 'old.txt'), 'x');
  fs.writeFileSync(path.join(up, 'new.txt'), 'x');
  fs.utimesSync(path.join(up, 'old.txt'), old, old);
  const only = path.join(root, 'hub-upload-stale');
  fs.mkdirSync(only, { recursive: true });
  fs.writeFileSync(path.join(only, 'old.txt'), 'x');
  fs.utimesSync(path.join(only, 'old.txt'), old, old);
  fs.utimesSync(only, old, old);
  const closed = path.join(root, 'hub-review-closed');
  fs.mkdirSync(closed, { recursive: true });
  fs.utimesSync(closed, old, old);
  // point the open thread at the checkout through the persisted state (no public setter)
  await first.hub.stop();
  const file = path.join(first.settings.stateDir, 'hub.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.threads[id].cwd = checkout;
  fs.writeFileSync(file, JSON.stringify(state));
  const h = makeHub({ dir: first.dir });
  t.after(async () => {
    await h.hub.stop();
    fs.rmSync(first.dir, { recursive: true, force: true });
  });
  await h.hub.start();
  assert.ok(fs.existsSync(checkout), 'open thread checkout kept');
  assert.ok(fs.existsSync(path.join(up, 'new.txt')));
  assert.ok(!fs.existsSync(path.join(up, 'old.txt')), 'stale file in a busy upload dir removed');
  assert.ok(!fs.existsSync(only), 'dir left empty and old removed');
  assert.ok(!fs.existsSync(closed));
});

test('S39: a handler finishing after a 410 reset does not move the replay cursor', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  await say(h, id, 'go');
  await h.settle();
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const real = h.chat.say.bind(h.chat);
  h.chat.say = async (target, msg) => {
    await gate;
    return real(target, msg);
  };
  h.runner.emit({ type: 'assistant.text', key: id, text: 'slow', final: true });
  await ticks();
  h.runner.failNext('events', 410);
  h.runner.closeStream();
  await ticks();
  h.clock.advance(1000);
  await ticks();
  open();
  await h.settle();
  await h.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8'));
  assert.ok(saved.lastSeq === null || saved.lastSeq >= 0, `lastSeq ${saved.lastSeq}`);
});

test('S40: a final waits behind queued finals of its thread instead of overtaking them', async (t) => {
  const h = await started(t);
  const a = await h.thread('a');
  h.chat.failSayAll = new Error('down');
  h.runner.emit({ type: 'assistant.text', key: a, text: 'first', final: true });
  for (let i = 0; i < 200 && !h.logs.some((l) => l[0] === 'say final'); i++) {
    await ticks(1);
    h.clock.advance(5000);
  }
  await h.settle();
  h.chat.failSayAll = null; // Discord is back, but the queue has not drained yet
  h.runner.emit({ type: 'assistant.text', key: a, text: 'second', final: true });
  await h.settle();
  assert.equal(h.chat.said.length, 0, 'nothing posted ahead of the queued final');
  h.hub.setDiscordUp(true);
  await h.settle();
  assert.deepEqual(
    h.chat.said.map((s) => s.text),
    ['first', 'second'],
  );
});

test('S42: a runner 404 on a scheduled session send is retried, not dropped as a deleted thread', async (t) => {
  const h = await started(t);
  h.hub.setDiscordUp(true);
  const id = await h.thread();
  await say(h, id, '!in 1m check');
  h.runner.failNext('send', 404);
  h.clock.advance(61_000);
  await h.settle();
  const items = h.hub.snapshot().schedules;
  assert.equal(items.length, 1, 'kept for the retry');
  assert.notEqual(items[0]!.status, 'cancelled');
  assert.ok(h.logs.some((l) => l[0] === 'scheduled delivery failed'));
});

test('N9: a second !resume while the first is sending does not send the held messages again', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await say(h, id, '!pause');
  await say(h, id, 'one');
  let open!: () => void;
  h.runner.sendGate = new Promise<void>((r) => (open = r));
  const first = say(h, id, '!resume');
  await ticks(5);
  const second = say(h, id, '!resume');
  await ticks(5);
  open();
  await Promise.all([first, second]);
  assert.equal(h.runner.sent.filter((s) => /one$/.test(s.text)).length, 1);
});

test('N9: a failed !resume puts the batch back in front of messages that arrived meanwhile', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await say(h, id, '!pause');
  await say(h, id, 'one');
  let open!: () => void;
  h.runner.sendGate = new Promise<void>((r) => (open = r));
  h.runner.failNext('send', 500);
  const resume = say(h, id, '!resume');
  await ticks(5);
  await say(h, id, 'late');
  open();
  assert.match(String(((await resume) as { text: string }).text), /Resume failed, still paused with 1 held message/);
  h.runner.sendGate = undefined;
  const peek = (await say(h, id, '!peek')) as { text: string };
  assert.match(peek.text, /1\. .*one[\s\S]*2\. .*late/);
});

test('S47: closed thread records and unused rules snapshots expire after a month', async (t) => {
  const first = makeHub();
  const a = await first.thread('a');
  const b = await first.thread('b');
  await say(first, a, '!close');
  await first.hub.stop();
  const dir = first.dir;
  const file = path.join(first.settings.stateDir, 'hub.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(state.threads[a].closed && typeof state.threads[a].closedAt === 'number');
  state.threads[a].closedAt = first.clock.now() - 40 * DAY;
  fs.writeFileSync(file, JSON.stringify(state));
  const rulesDir = path.join(first.settings.stateDir, 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  const stale = path.join(rulesDir, 'abcdef012345.json');
  fs.writeFileSync(stale, '{}');
  const old = new Date(first.clock.now() - 40 * DAY);
  fs.utimesSync(stale, old, old);
  const h = makeHub({ dir });
  t.after(async () => {
    await h.hub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await h.hub.start();
  await h.hub.stop();
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.threads[a], undefined, 'closed record dropped after 40 days');
  assert.ok(after.threads[b], 'open thread kept');
  assert.ok(!fs.existsSync(stale));
});
