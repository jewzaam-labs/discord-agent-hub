import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { randomThreadId } from '../src/util/ids.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const real = { deps: { threadId: undefined } }; // the real generator instead of the harness counter
const say = (h: Harness, threadId: string, text: string) => h.hub.incoming({ threadId, text, origin: 'web' });

test('randomThreadId: a letter, then 15 lowercase base36 characters, never a snowflake, no repeats', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const id = randomThreadId();
    assert.match(id, /^t[0-9a-z]{15}$/);
    assert.ok(!/^\d+$/.test(id));
    assert.ok(/^[A-Za-z0-9_-]{1,64}$/.test(id), 'accepted by register() and the runner key format');
    seen.add(id);
  }
  assert.equal(seen.size, 2000);
});

test('new threads get a generated id; an id that already names a thread (closed ones too) is skipped', async (t) => {
  const taken = ['t' + 'a'.repeat(15), 't' + 'b'.repeat(15)];
  const queue = [...taken, 't' + 'c'.repeat(15)];
  const h = makeHub({ hub: { deps: { threadId: () => queue.shift()! } } });
  t.after(h.cleanup);
  const a = await h.thread('first');
  assert.equal(a, taken[0]);
  await say(h, a, '!close'); // a closed record still owns its id (it can be reopened)
  queue.unshift(taken[0]!, taken[1]!);
  const b = await h.thread('second');
  assert.equal(b, taken[1]);
  queue.unshift(taken[1]!, 't' + 'd'.repeat(15));
  assert.equal(await h.thread('third'), 't' + 'd'.repeat(15));
  const r = await say(h, 'main', '!new fourth');
  assert.match(r.kind === 'text' ? r.text : '', /^fourth \(.+\) is ready/);
});

test('real generator: a new thread id has the generated shape, starts a session and is a valid runner key', async (t) => {
  const h = makeHub({ hub: real });
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread('fresh');
  assert.match(id, /^t[0-9a-z]{15}$/);
  await say(h, id, 'go');
  assert.equal(h.runner.puts.at(-1)!.key, id);
  assert.equal(h.hub.snapshot().sessions[0]!.id, id);
  const r = await say(h, 'main', '!new via command');
  assert.match(r.kind === 'text' ? r.text : '', /^via command \(t[0-9a-z]{15}\) is ready/);
});

test('migration: snowflake-keyed state and chat load as before, a thread still takes messages, new ids never collide', async (t) => {
  const dir = path.join(
    fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'hub-mig-')),
    'h', // makeHub creates its own dir content under it
  );
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(path.join(stateDir, 'chat'), { recursive: true });
  const A = '1234567890123456789';
  const B = '1234567890123456790';
  const C = '1234567890123456791';
  const thread = (id: string, name: string, extra: object = {}) => ({
    id,
    name,
    folder: name,
    cwd: '/x',
    model: 'sonnet',
    created: 1,
    lastUserMessageAt: 2,
    ...extra,
  });
  fs.writeFileSync(
    path.join(stateDir, 'hub.json'),
    JSON.stringify({
      version: 1,
      threads: {
        [A]: thread(A, 'alpha'),
        [B]: thread(B, 'beta'),
        [C]: thread(C, 'gamma', { closed: true, closedAt: Date.now(), sessionId: 's-c' }),
      },
      folders: { [A]: 'alpha', [B]: 'beta', [C]: 'gamma' },
      order: [B, A],
      groups: [{ id: 'g1', name: 'grp', members: [A, B] }],
    }),
  );
  fs.writeFileSync(
    path.join(stateDir, 'chat', `${A}.json`),
    JSON.stringify([{ id: 'm1', threadId: A, role: 'user', text: 'old hello', t: 5, origin: 'discord' }]),
  );
  const h = makeHub({ dir, hub: real, settings: { stateDir } });
  t.after(h.cleanup);
  await h.hub.start();
  const snap = h.hub.snapshot();
  assert.deepEqual(snap.order, [B, A]);
  assert.deepEqual(
    snap.groups.map((g) => [g.id, g.members]),
    [['g1', [A, B]]],
  );
  assert.deepEqual(snap.sessions.map((s) => s.id).sort(), [A, B]);
  assert.deepEqual(
    snap.closed.map((c) => c.id),
    [C],
  );
  assert.equal(h.hub.hasThread(A), true);
  assert.equal(h.hub.history(A)[0]!.text, 'old hello');
  assert.equal(h.hub.history(A)[0]!.origin, 'discord' as never); // an old entry loads as it was
  // the old thread still resolves and takes a user message, keyed by its old id
  await say(h, A, 'still here');
  assert.equal(h.runner.sent.at(-1)!.key, A);
  assert.match(h.runner.sent.at(-1)!.text, /still here$/);
  assert.ok(h.hub.history(A).some((m) => m.role === 'user' && m.text === 'still here'));
  // a new thread gets a generated id outside the old set
  const fresh = await h.thread('new one');
  assert.ok(![A, B, C].includes(fresh));
  assert.match(fresh, /^t[0-9a-z]{15}$/);
  // nothing of the old state was rewritten
  await h.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'hub.json'), 'utf8')) as {
    threads: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(saved.threads).sort(), [A, B, C, fresh].sort());
});
