import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeHub } from '../testkit/fake-runner.ts';

const say = (h: ReturnType<typeof makeHub>, threadId: string, text: string) =>
  h.hub.incoming({ threadId, text, origin: 'discord' });

test('review checkouts: removed on !close and on re-run, never outside quarantineRoot, old ones swept at start', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const q = h.settings.quarantineRoot;
  fs.mkdirSync(q, { recursive: true });
  let n = 0;
  const mk = (name: string): string => {
    const p = path.join(q, name);
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'f.txt'), 'x');
    return p;
  };
  const dirs = [mk('hub-review-r-aaaa0001'), mk('hub-review-r-aaaa0002')];
  const h2 = makeHub({
    dir: h.dir,
    hub: {
      deps: { checkout: async () => ({ ok: true as const, path: dirs[n++]!, sha: 'a'.repeat(40), base: 'main' }) },
    },
  });
  t.after(h2.cleanup);
  await say(h2, 'main', '!review https://github.com/o/r/pull/7');
  assert.ok(fs.existsSync(dirs[0]!));
  await say(h2, 'main', '!review https://github.com/o/r/pull/7');
  assert.ok(!fs.existsSync(dirs[0]!), 're-run removes the replaced checkout');
  assert.ok(fs.existsSync(dirs[1]!));
  await say(h2, '101', '!close');
  assert.ok(!fs.existsSync(dirs[1]!), '!close removes the checkout');

  // a thread whose cwd is elsewhere is never deleted
  const elsewhere = path.join(h.dir, 'work', 'hub-review-x');
  fs.mkdirSync(elsewhere, { recursive: true });
  const id = await h2.thread('plain');
  (h2.hub as unknown as { store: { state: { threads: Record<string, { cwd: string }> } } }).store.state.threads[
    id
  ]!.cwd = elsewhere;
  await say(h2, id, '!close');
  assert.ok(fs.existsSync(elsewhere));

  // start-up sweep: only old hub-review-* go
  const oldDir = mk('hub-review-old-bbbb0001');
  const newDir = mk('hub-review-new-bbbb0002');
  const other = mk('keep-me');
  const old = new Date(Date.now() - 31 * 24 * 3600_000);
  fs.utimesSync(oldDir, old, old);
  fs.utimesSync(other, old, old);
  const h3 = makeHub({ dir: h.dir });
  t.after(h3.cleanup);
  await h3.hub.start();
  assert.ok(!fs.existsSync(oldDir));
  assert.ok(fs.existsSync(newDir));
  assert.ok(fs.existsSync(other));
});

test('!review re-run: a failing start keeps the previous checkout, a later success removes it', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const q = h.settings.quarantineRoot;
  const dirs = ['hub-review-r-cccc0001', 'hub-review-r-cccc0002', 'hub-review-r-cccc0003'].map((n) => {
    const p = path.join(q, n);
    fs.mkdirSync(p, { recursive: true });
    return p;
  });
  let n = 0;
  const h2 = makeHub({
    dir: h.dir,
    hub: {
      deps: { checkout: async () => ({ ok: true as const, path: dirs[n++]!, sha: 'a'.repeat(40), base: 'main' }) },
    },
  });
  t.after(h2.cleanup);
  await say(h2, 'main', '!review https://github.com/o/r/pull/9');
  const threads = (h2.hub as unknown as { store: { state: { threads: Record<string, { cwd: string }> } } }).store.state
    .threads;
  h2.runner.failNext('putSession', 500);
  const r = await say(h2, 'main', '!review https://github.com/o/r/pull/9');
  assert.match(JSON.stringify(r), /could not be started/);
  assert.equal(threads['101']!.cwd, dirs[0], 'previous cwd restored');
  assert.ok(fs.existsSync(dirs[0]!), 'previous checkout kept');
  assert.ok(!fs.existsSync(dirs[1]!), 'unused new checkout removed');
  await say(h2, 'main', '!review https://github.com/o/r/pull/9');
  assert.equal(threads['101']!.cwd, dirs[2]);
  assert.ok(!fs.existsSync(dirs[0]!), 'previous checkout removed after the switch');
});

test('!review re-run: a failed start after a successful put re-points the runner at the old checkout', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const q = h.settings.quarantineRoot;
  const dirs = ['hub-review-r-dddd0001', 'hub-review-r-dddd0002'].map((n) => {
    const p = path.join(q, n);
    fs.mkdirSync(p, { recursive: true });
    return p;
  });
  let n = 0;
  const h2 = makeHub({
    dir: h.dir,
    hub: {
      deps: { checkout: async () => ({ ok: true as const, path: dirs[n++]!, sha: 'a'.repeat(40), base: 'main' }) },
    },
  });
  t.after(h2.cleanup);
  await say(h2, 'main', '!review https://github.com/o/r/pull/9');
  const hub = h2.hub as unknown as { needPut: Set<string> };
  assert.ok(!hub.needPut.has('101'));
  h2.runner.failNext('send', 500); // putSession succeeds on the new cwd, then the start fails
  const r = await say(h2, 'main', '!review https://github.com/o/r/pull/9');
  assert.match(JSON.stringify(r), /could not be started/);
  assert.ok(hub.needPut.has('101'), 'put pending for the restored cwd');
  await say(h2, '101', 'hello');
  assert.equal(h2.runner.puts.at(-1)!.body.cwd, dirs[0]);
});
