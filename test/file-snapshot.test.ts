import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { chatFilesDir } from '../src/discord/files.ts';
import { CHAT_RING, HubStore } from '../src/service/state.ts';
import { FakeClock, makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const started = async (t: { after(f: () => unknown): void }) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  return h;
};
const send = async (h: Harness, id: string, f: string) => {
  h.runner.emit({ type: 'assistant.text', key: id, text: `shot\n[[file:${f}]]`, final: true });
  await h.settle();
  return h.hub
    .history(id)
    .filter((m) => m.role === 'assistant')
    .at(-1)!;
};
const served = (h: Harness, id: string, m: { id: string }) =>
  h.hub.chatFile(id, m.id, 0) as { path: string; name: string; error?: string };

test('a sent file is a snapshot: overwriting or deleting the original changes nothing', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const orig = path.join(h.settings.sourceRoot, 'shot.png');
  fs.writeFileSync(orig, 'v1');
  const m = await send(h, id, orig);
  const snap = m.files![0]!.path;
  assert.notEqual(snap, fs.realpathSync(orig));
  assert.ok(snap.startsWith(chatFilesDir(h.settings.stateDir)));
  assert.equal(m.files![0]!.name, 'shot.png');
  assert.equal(h.chat.said[0]!.files![0], snap); // Discord is sent the same copy
  fs.writeFileSync(orig, 'v2 longer');
  assert.equal(fs.readFileSync(served(h, id, m).path, 'utf8'), 'v1');
  fs.rmSync(orig);
  const r = served(h, id, m);
  assert.equal(r.error, undefined);
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'v1');
});

test('the file route refuses record paths outside the thread snapshot folder and the legacy roots', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const other = await h.thread();
  const store = (h.hub as unknown as { store: { addChat(m: object): void } }).store;
  const outside = path.join(fs.mkdtempSync(path.join(h.settings.stateDir, '..', 'outside-')), 'x.png');
  fs.writeFileSync(outside, 'x');
  const orig = path.join(h.settings.sourceRoot, 'a.png');
  fs.writeFileSync(orig, 'a');
  const m = await send(h, other, orig); // a real snapshot, but of another thread
  store.addChat({
    id: 'o1',
    threadId: id,
    role: 'assistant',
    text: '',
    t: 1,
    files: [{ name: 'x.png', path: outside }],
  });
  store.addChat({
    id: 'o2',
    threadId: id,
    role: 'assistant',
    text: '',
    t: 2,
    files: [{ name: 'a.png', path: m.files![0]!.path }],
  });
  store.addChat({
    id: 'o3',
    threadId: id,
    role: 'assistant',
    text: '',
    t: 3,
    files: [{ name: 'x.png', path: path.join(chatFilesDir(h.settings.stateDir), id, '..', '..', '..', '..', 'x.png') }],
  });
  assert.match((h.hub.chatFile(id, 'o1', 0) as { error: string }).error, /not downloadable/);
  assert.match((h.hub.chatFile(id, 'o3', 0) as { error: string }).error, /no longer exists|not downloadable/);
  // another thread's snapshot falls to the legacy check, which allows it as an attachable file: it is only reachable via a record the hub wrote
  assert.ok(!('error' in h.hub.chatFile(other, m.id, 0)));
});

test('a legacy record with only the original path is still served', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const store = (h.hub as unknown as { store: { addChat(m: object): void } }).store;
  const orig = path.join(h.settings.sourceRoot, 'old.png');
  fs.writeFileSync(orig, 'old');
  store.addChat({
    id: 'l1',
    threadId: id,
    role: 'assistant',
    text: '',
    t: 1,
    files: [{ name: 'old.png', path: orig }],
  });
  assert.equal((h.hub.chatFile(id, 'l1', 0) as { name: string }).name, 'old.png');
});

test('snapshots are removed with their pruned messages and with a dropped chat', (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env['TEMP'] ?? '/tmp'), 'snap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const st = new HubStore({ dir, clock: new FakeClock() });
  st.load();
  const mk = (n: string) => {
    const d = path.join(chatFilesDir(dir), '42', n);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'a.png'), 'x');
    return path.join(d, 'a.png');
  };
  const first = mk('f-1');
  const second = mk('f-2');
  st.addChat({ id: 'm0', threadId: '42', role: 'assistant', text: '', t: 0, files: [{ name: 'a.png', path: first }] });
  for (let i = 1; i < CHAT_RING; i++) st.addChat({ id: `m${i}`, threadId: '42', role: 'user', text: '', t: i });
  st.addChat({
    id: 'f',
    threadId: '42',
    role: 'assistant',
    text: '',
    t: 999,
    files: [{ name: 'a.png', path: second }],
  });
  assert.equal(fs.existsSync(first), false); // m0 fell out of the ring
  assert.equal(fs.existsSync(second), true);
  st.dropChat('42');
  assert.equal(fs.existsSync(path.join(chatFilesDir(dir), '42')), false);
});

test('a failed copy falls back to the original path and the message is still recorded', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  fs.mkdirSync(path.join(h.settings.stateDir, 'out'), { recursive: true });
  fs.writeFileSync(chatFilesDir(h.settings.stateDir), 'in the way'); // mkdir under a file fails
  const orig = path.join(h.settings.sourceRoot, 'shot.png');
  fs.writeFileSync(orig, 'v1');
  const m = await send(h, id, orig);
  assert.equal(m.files![0]!.path, fs.realpathSync(orig));
  assert.equal(h.chat.said[0]!.files![0], fs.realpathSync(orig));
});
