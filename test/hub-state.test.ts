import { recordingLogger } from '../testkit/recording-logger.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CHAT_RING, HubStore, loadAnnounced, normalizeState, stripIcons } from '../src/service/state.ts';
import type { RunnerEvent } from '../src/service/types.ts';
import { RunnerError } from '../src/service/types.ts';
import { FakeClock, FakeRunner, makeHub } from '../testkit/fake-runner.ts';

const tmp = (t: { after(f: () => unknown): void }): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-st-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('stripIcons removes leading status icons only', () => {
  assert.equal(stripIcons('⏳ Fix the build'), 'Fix the build');
  assert.equal(stripIcons('🟢 🟡 ⚪ ⏸️ topic'), 'topic');
  assert.equal(stripIcons('2️⃣ second'), 'second');
  assert.equal(stripIcons('plain ⏳ inside'), 'plain ⏳ inside');
  assert.equal(stripIcons('  spaced  '), 'spaced');
});

test('normalizeState keeps what is well-formed and defaults the rest', () => {
  assert.deepEqual(normalizeState(null).threads, {});
  assert.deepEqual(normalizeState('junk').schedules, { nextId: 1, items: [] });
  const s = normalizeState({
    threads: {
      a: { name: 'A', model: 5 },
      b: 'bad',
      c: { name: 'C', model: 'opus', created: 3, lastUserMessageAt: 9, held: [{ t: 1, text: 'x' }] },
    },
    folders: { a: 'A', b: 4 },
    schedules: { nextId: 'x', items: [] },
    todos: { nextId: 4, items: [{ id: 3 }] },
    lastSeq: 'nope',
    announcedPrs: ['k', 5],
    prOrigin: { 'o/r#1': 'a', bad: 7 },
  });
  assert.deepEqual(Object.keys(s.threads), ['a', 'c']);
  assert.equal(s.threads['a']!.model, 'sonnet');
  assert.equal(s.threads['a']!.id, 'a');
  assert.deepEqual(
    [s.threads['c']!.model, s.threads['c']!.lastUserMessageAt, s.threads['c']!.held?.length],
    ['opus', 9, 1],
  );
  assert.deepEqual(s.folders, { a: 'A' });
  assert.equal(s.schedules.nextId, 1);
  assert.equal(s.todos.nextId, 4);
  assert.equal(s.lastSeq, null);
  assert.deepEqual(s.announcedPrs, ['k']);
  assert.deepEqual(s.prOrigin, { 'o/r#1': 'a' });
});

test('HubStore: debounced save writes owner-only state once; flush and stop write at once', (t) => {
  const dir = tmp(t);
  const clock = new FakeClock();
  const st = new HubStore({ dir, clock, delayMs: 500 });
  st.load();
  st.state.lastSeq = 5;
  st.save();
  st.state.lastSeq = 6;
  st.save();
  assert.equal(fs.existsSync(path.join(dir, 'hub.json')), false);
  assert.equal(clock.pending, 1, 'one timer for any number of saves');
  clock.advance(500);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8')).lastSeq, 6);
  assert.equal(clock.pending, 0);
  st.state.lastSeq = 7;
  st.save();
  st.stop();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8')).lastSeq, 7);
  assert.equal(clock.pending, 0);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'hub.json')).mode & 0o077, 0);
});

test('HubStore: chat history is a ring of 200, persisted per thread, updatable, droppable', (t) => {
  const dir = tmp(t);
  const clock = new FakeClock();
  const st = new HubStore({ dir, clock });
  st.load();
  for (let i = 0; i < CHAT_RING + 5; i++)
    st.addChat({ id: `m${i}`, threadId: '42', role: 'user', text: `t${i}`, t: i });
  assert.equal(st.chat('42').length, CHAT_RING);
  assert.equal(st.chat('42')[0]!.id, 'm5');
  assert.equal(st.updateChat('42', 'm10', { text: 'edited' })!.text, 'edited');
  assert.equal(st.updateChat('42', 'zzz', {}), null);
  st.addChat({ id: 'x', threadId: '../../evil', role: 'user', text: 'no file', t: 0 });
  st.flush();
  assert.deepEqual(fs.readdirSync(path.join(dir, 'chat')), ['42.json']);
  const again = new HubStore({ dir, clock });
  again.load();
  assert.equal(again.chat('42').length, CHAT_RING);
  assert.equal(again.chat('42').find((m) => m.id === 'm10')!.text, 'edited');
  assert.deepEqual(again.chat('nothing'), []);
  again.dropChat('42');
  assert.equal(fs.existsSync(path.join(dir, 'chat', '42.json')), false);
  assert.deepEqual(again.chat('42'), []);
});

test('HubStore: a corrupt state file is set aside and the hub starts empty; a corrupt chat file too', (t) => {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, 'chat'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'hub.json'), '{ not json');
  fs.writeFileSync(path.join(dir, 'chat', '7.json'), '[[[');
  const st = new HubStore({ dir });
  st.load();
  assert.deepEqual(st.state.threads, {});
  assert.deepEqual(st.chat('7'), []);
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('hub.json.bad-')));
  assert.ok(fs.readdirSync(path.join(dir, 'chat')).some((f) => f.startsWith('7.json.corrupt-')));
});

test('loadAnnounced reads the saved keys and survives a missing or broken file', (t) => {
  const dir = tmp(t);
  assert.deepEqual(loadAnnounced(dir), []);
  fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ announcedPrs: ['a#1@x'] }));
  assert.deepEqual(loadAnnounced(dir), ['a#1@x']);
  fs.writeFileSync(path.join(dir, 'hub.json'), 'garbage');
  assert.deepEqual(loadAnnounced(dir), []);
});

test('everything survives a restart: threads, folders, schedules, to-dos, held messages, seq, chat, PR origin', async (t) => {
  const dir = tmp(t);
  const a = makeHub({ dir });
  await a.hub.start();
  const id = await a.thread('⏳ Long job');
  await a.hub.incoming({ threadId: id, text: '!in 1h later', origin: 'discord' });
  await a.hub.incoming({ threadId: id, text: '!todo remember', origin: 'discord' });
  await a.hub.incoming({ threadId: id, text: '!pause', origin: 'discord' });
  await a.hub.incoming({ threadId: id, text: 'held text', origin: 'discord' });
  a.runner.emit({ type: 'assistant.text', key: id, text: 'see https://github.com/o/r/pull/3', final: true });
  await a.settle();
  const before = a.hub.snapshot();
  await a.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'hub.json'), 'utf8'));
  assert.equal(saved.threads[id].name, 'Long job', 'stored without the status icon');
  assert.equal(saved.lastSeq, a.runner.seq);
  assert.deepEqual(saved.prOrigin, { 'o/r#3': id });

  const b = makeHub({ dir });
  t.after(b.cleanup);
  const after = b.hub.snapshot();
  assert.deepEqual({ ...after, now: 0, health: before.health }, { ...before, now: 0, health: before.health });
  assert.equal(after.sessions[0]!.scheduleCount, 1);
  assert.equal(after.sessions[0]!.todoCount, 1);
  assert.ok(b.hub.history(id).some((m) => m.text === 'held text'));
  const peek = await b.hub.incoming({ threadId: id, text: '!peek', origin: 'discord' });
  assert.ok(peek.kind === 'text' && /held text/.test(peek.text));
  await b.hub.start();
  assert.equal(b.runner.connectedSince, saved.lastSeq, 'the stream resumes after the saved seq');
  await b.cleanup();
  // the files of the first harness live in the shared dir: clean up through the harness that owns it
  await a.cleanup();
});

test('start reconciles with the runner and is idempotent; stop clears every timer and the stream', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('Known');
  await h.runner.putSession(id, { model: 'opus', cwd: '/x' });
  await h.runner.putSession('orphan', { model: 'sonnet', cwd: '/y' });
  await h.runner.send(id, 'hi');
  assert.equal(h.hub.snapshot().sessions[0]!.state, 'stopped', 'not yet reconciled');
  await h.hub.start();
  await h.hub.start();
  await h.settle();
  assert.equal(h.runner.streams, 1, 'one stream however often start is called');
  const s = h.hub.snapshot();
  assert.equal(s.sessions.length, 1, 'the orphan is not a board thread');
  assert.equal(s.sessions[0]!.state, 'running');
  assert.equal(s.health.runner, true);
  assert.ok(h.clock.pending > 0);
  await h.hub.stop();
  assert.equal(h.clock.pending, 0, 'no timer left running');
  h.runner.emit({ type: 'assistant.text', key: id, text: 'after stop', final: true });
  await h.settle();
  assert.equal(h.chat.said.length, 0, 'stream is closed');
});

test('a failing runner at start does not stop the hub; the stream retries', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  h.runner.failNext('health', 503);
  h.runner.failNext('listSessions', 503);
  await h.hub.start();
  assert.equal(h.hub.snapshot().sessions.length, 0);
  assert.ok(h.logs.some((l) => l[0] === 'listSessions'));
});

test('thread names with status icons are stored clean', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('🟢 Titled');
  await h.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8'));
  assert.equal(saved.threads[id].name, 'Titled');
  assert.equal(saved.threads[id].folder, 'Titled');
});

// ---------- the fake runner itself ----------
test('FakeRunner: emit assigns seq and time; events replays after since and rejects 410 when too old', async () => {
  const r = new FakeRunner({ bufferMax: 3, now: () => 1_000 });
  for (let i = 0; i < 5; i++) r.emit({ type: 'assistant.text', key: 'k', text: String(i), final: false });
  assert.deepEqual(
    r.buffer.map((e) => e.seq),
    [3, 4, 5],
  );
  assert.equal(r.buffer[0]!.t, new Date(1_000).toISOString());
  const got: RunnerEvent[] = [];
  const ac = new AbortController();
  const p = r.events(3, (e) => got.push(e), ac.signal);
  assert.deepEqual(
    got.map((e) => e.seq),
    [4, 5],
  );
  assert.equal(r.connectedSince, 3);
  r.emit({ type: 'assistant.text', key: 'k', text: 'live', final: true });
  assert.equal(got.at(-1)!.seq, 6);
  ac.abort();
  await p;
  r.emit({ type: 'assistant.text', key: 'k', text: 'after', final: true });
  assert.equal(got.length, 3, 'aborted stream gets nothing more');
  await assert.rejects(
    r.events(1, () => {}, new AbortController().signal),
    (e: unknown) => e instanceof RunnerError && e.status === 410,
  );
  await r.events(5, () => {}, AbortSignal.abort()); // already aborted: resolves at once
  const c = new AbortController();
  const p2 = r.events(undefined, (e) => got.push(e), c.signal);
  r.closeStream();
  await p2;
});

test('FakeRunner: sessions, failNext, answers, interrupts, stops, removals, autoReply', async () => {
  const r = new FakeRunner();
  await assert.rejects(r.send('nope', 'x'), (e: unknown) => e instanceof RunnerError && e.status === 404);
  await assert.rejects(r.putSession('bad key!', { model: 'm', cwd: '/' }), /fake putSession failed|invalid key/);
  const s = await r.putSession('k', { model: 'sonnet', cwd: '/w', appendSystemPrompt: 'p' });
  assert.deepEqual([s.state, s.live, s.model], ['stopped', false, 'sonnet']);
  assert.equal((await r.putSession('k', { model: 'opus', cwd: '/w' })).model, 'opus');
  r.failNext('send', 429);
  await assert.rejects(r.send('k', 'x'), (e: unknown) => e instanceof RunnerError && e.status === 429);
  await r.send('k', 'x', ['/a']);
  assert.deepEqual(r.sent, [{ key: 'k', text: 'x', attachments: ['/a'] }]);
  assert.equal(r.sessions.get('k')!.state, 'running');
  r.sessions.get('k')!.question = { requestId: 'q', questions: [] };
  await assert.rejects(r.answer('k', 'zz', {}), (e: unknown) => e instanceof RunnerError && e.status === 409);
  await r.answer('k', 'q', { a: 'b' });
  assert.equal(r.answers.length, 1);
  await r.interrupt('k');
  await assert.rejects(r.interrupt('k'), (e: unknown) => e instanceof RunnerError && e.status === 409);
  await r.stop('k');
  assert.deepEqual([r.interrupts, r.stops], [['k'], ['k']]);
  assert.equal((await r.listSessions()).length, 1);
  await r.remove('k');
  assert.deepEqual(r.removed, ['k']);
  assert.equal(await r.health(), true);

  const auto = new FakeRunner();
  auto.autoReply = true;
  await auto.putSession('k', { model: 'm', cwd: '/' });
  const got: string[] = [];
  const ac = new AbortController();
  void auto.events(0, (e) => got.push(e.type === 'assistant.text' ? e.text : e.type), ac.signal);
  auto.demoReply('k', 'canned');
  await auto.send('k', 'hello');
  await new Promise((r2) => setImmediate(r2));
  await auto.send('k', 'second');
  await new Promise((r2) => setImmediate(r2));
  ac.abort();
  assert.deepEqual(
    got.filter((x) => x === 'canned' || x === 'echo: second' || x === 'turn.finished'),
    ['canned', 'turn.finished', 'echo: second', 'turn.finished'],
  );
});

test('FakeClock: timers fire in order, including ones armed by timers; clear works', () => {
  const c = new FakeClock(0);
  const log: number[] = [];
  c.setTimeout(() => {
    log.push(1);
    c.setTimeout(() => log.push(3), 10);
  }, 5);
  const h = c.setTimeout(() => log.push(99), 6);
  c.setTimeout(() => log.push(2), 8);
  c.clearTimeout(h);
  c.advance(20);
  assert.deepEqual(log, [1, 2, 3]);
  assert.equal(c.now(), 20);
});

test('HubStore.load: absent file starts empty without setting anything aside', (t) => {
  const dir = tmp(t);
  const st = new HubStore({ dir });
  st.load();
  assert.deepEqual(st.state.threads, {});
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('HubStore.load: an unreadable hub.json throws, is not overwritten and no empty state is saved', (t) => {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, 'hub.json')); // reading a directory fails with EISDIR, not ENOENT
  const logs: unknown[][] = [];
  const st = new HubStore({ dir, log: recordingLogger(logs) });
  assert.throws(() => st.load(), /cannot read .*hub\.json/);
  assert.ok(logs.some((l) => l[0] === 'state unreadable'));
  assert.ok(fs.statSync(path.join(dir, 'hub.json')).isDirectory());
  assert.ok(!fs.readdirSync(dir).some((f) => f.startsWith('hub.json.bad-')));
});

test('HubStore.load: a corrupt hub.json that cannot be set aside is logged and never overwritten', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'hub.json'), '{ not json');
  const rec: unknown[][] = [];
  const st = new HubStore({ dir, log: recordingLogger(rec) });
  const rename = t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('denied'), { code: 'EPERM' });
  });
  st.load();
  rename.mock.restore();
  const logs = rec.map((a) => a.join(' '));
  assert.ok(logs.some((l) => /could not set aside .*hub\.json.*EPERM/.test(l)));
  assert.ok(!logs.some((l) => l.startsWith('state corrupt, set aside')));
  st.save();
  st.flush();
  assert.equal(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8'), '{ not json');
});

test('HubStore.flush: a failed chat write is retried, keeps its dirty mark and does not skip the other chats', (t) => {
  const dir = tmp(t);
  const clock = new FakeClock();
  const logs: unknown[][] = [];
  const st = new HubStore({ dir, clock, delayMs: 500, log: recordingLogger(logs) });
  st.load();
  fs.mkdirSync(path.join(dir, 'chat', 'a.json'), { recursive: true }); // a directory where the file goes: the rename fails
  st.addChat({ id: '1', threadId: 'a', role: 'user', text: 'x', t: 1 });
  st.addChat({ id: '2', threadId: 'b', role: 'user', text: 'y', t: 2 });
  clock.advance(500);
  assert.ok(fs.statSync(path.join(dir, 'chat', 'b.json')).isFile(), 'b written despite a failing');
  assert.ok(logs.some((l) => l[0] === 'chat save failed'));
  assert.equal(clock.pending, 1, 'retry armed');
  fs.rmSync(path.join(dir, 'chat', 'a.json'), { recursive: true });
  clock.advance(500);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'chat', 'a.json'), 'utf8'))[0].id, '1');
  assert.equal(clock.pending, 0);
});

test('stop(): state is flushed even when a background job never finishes, and stop is bounded', async (t) => {
  const h = makeHub({ hub: { deps: { stopWaitMs: 50 } } });
  t.after(h.cleanup);
  const id = await h.thread('x');
  await h.hub.incoming({ threadId: id, text: 'go', origin: 'discord' });
  (h.hub as unknown as { track(p: Promise<unknown>): void }).track(new Promise(() => {})); // never resolves
  const t0 = Date.now();
  await h.hub.stop();
  assert.ok(Date.now() - t0 < 5000);
  const saved = JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8'));
  assert.ok(saved.threads[id]);
});

test('voice: a thread closed during transcription shows its reply once', async (t) => {
  let close = (): void => {};
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async () => {
          close();
          return 'hi';
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  const threads = (h.hub as unknown as { store: { state: { threads: Record<string, { closed?: boolean }> } } }).store
    .state.threads;
  close = () => void (threads[id]!.closed = true);
  await h.hub.voice(id, Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]));
  await h.settle();
  assert.equal(h.hub.history(id).filter((m) => m.role === 'system' && /closed/.test(m.text)).length, 1);
});

test('rules note and chat entry are recorded only after the send succeeds', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('r');
  await h.hub.incoming({ threadId: id, text: 'go', origin: 'discord' });
  await h.hub.stop();
  const boot = path.join(h.settings.sourceRoot, '_claude', 'templates', 'SESSION-BOOT.md');
  fs.writeFileSync(boot, 'BOOT RULE ONE: be brief.\nNEW RULE TWO.');
  const meta = (h.hub as unknown as { store: { state: { threads: Record<string, { rulesHash?: string }> } } }).store
    .state.threads[id]!;
  meta.rulesHash = 'stale';
  const before = h.chat.texts(id).length;
  h.runner.failNext('send', 500);
  await h.hub.incoming({ threadId: id, text: 'again', origin: 'discord' });
  assert.equal(h.hub.history(id).filter((m) => m.role === 'inject').length, 0);
  assert.equal(h.chat.texts(id).filter((x) => /Global rules changed/.test(x)).length, 0);
  assert.ok(h.chat.texts(id).length >= before);
  await h.hub.incoming({ threadId: id, text: 'third', origin: 'discord' });
  assert.equal(h.hub.history(id).filter((m) => m.role === 'inject').length, 1);
});

test('HubStore.load: corrupt state log carries the path and error class, never the parse message or content', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'hub.json'), '{"secret-token-xyz": nope}');
  const rec: unknown[][] = [];
  new HubStore({ dir, log: recordingLogger(rec) }).load();
  const logs = rec.map((a) => a.join(' '));
  const l = logs.find((x) => x.startsWith('state corrupt, set aside'));
  assert.ok(l && l.includes('hub.json') && l.includes('SyntaxError'));
  assert.ok(!logs.join('\n').includes('secret-token-xyz'));
  assert.ok(!logs.join('\n').includes('Unexpected'));
});

test('stop(): a handler sleeping in the stop-aware sleep ends at once, not after stopWaitMs', async (t) => {
  const h = makeHub({ hub: { deps: { stopWaitMs: 20_000 } } });
  t.after(h.cleanup);
  const inner = h.hub as unknown as { track(p: Promise<unknown>): void; sleep(ms: number): Promise<void> };
  inner.track(inner.sleep(600_000)); // the fake clock never fires it
  const t0 = Date.now();
  await h.hub.stop();
  assert.ok(Date.now() - t0 < 5000, `stop took ${Date.now() - t0} ms`);
});

test('a closed thread records no chat afterwards', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('x');
  await h.hub.incoming({ threadId: id, text: '!close', origin: 'discord' });
  await h.hub.incoming({ threadId: id, text: 'late', origin: 'discord' });
  assert.deepEqual(h.hub.history(id), []);
});

test('web upload handle survives a failed send and is consumed by a good one', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('x');
  const up = await h.hub.saveUpload(id, 'a.txt', new Uint8Array(1));
  h.runner.failNext('send', 500);
  await h.hub.incoming({ threadId: id, text: 'one', origin: 'web', attachments: [up.handle] });
  assert.equal(h.runner.sent.length, 0);
  await h.hub.incoming({ threadId: id, text: 'two', origin: 'web', attachments: [up.handle] });
  assert.equal(h.runner.sent.length, 1);
  const again = await h.hub.incoming({ threadId: id, text: 'three', origin: 'web', attachments: [up.handle] });
  assert.ok(again.kind === 'text' && /Unknown attachment/.test(again.text));
});

test('normalizeState drops malformed schedule and to-do items with a warning', () => {
  const warns: unknown[][] = [];
  const good = { id: 1, kind: 'remind', threadId: 'main', due: 5, text: 't', status: 'open' };
  const s = normalizeState(
    {
      schedules: {
        nextId: 9,
        items: [
          good,
          null,
          'x',
          { ...good, id: 'a' },
          { ...good, due: Infinity },
          { ...good, threadId: 7 },
          { ...good, text: undefined },
          { ...good, status: 'weird' },
          { ...good, kind: 'nope' },
        ],
      },
      todos: {
        nextId: 4,
        items: [
          { id: 3, threadId: 'main', text: 'y', created: 2 },
          { id: 3 },
          { id: 4, threadId: 'm', text: 'z', created: NaN },
        ],
      },
    },
    (...a) => warns.push(a),
  );
  assert.deepEqual(s.schedules.items, [good]);
  assert.equal(s.todos.items.length, 1);
  assert.equal(s.schedules.nextId, 9);
  assert.equal(warns.length, 2);
});

test('lastSeq moves past an event only after its handler finished', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread('Slow');
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const say = h.chat.say.bind(h.chat);
  h.chat.say = async (...a: Parameters<typeof say>) => {
    await gate;
    return say(...a);
  };
  const seqBefore = h.runner.seq;
  h.runner.emit({ type: 'assistant.text', key: id, text: 'done', final: true });
  await new Promise((r) => setTimeout(r, 20));
  const saved = (): number | null => {
    return (h.hub as unknown as { store: { state: { lastSeq: number | null } } }).store.state.lastSeq;
  };
  assert.ok((saved() ?? -1) <= seqBefore, 'not advanced while the handler is pending');
  release();
  await h.settle();
  assert.equal(saved(), h.runner.seq);
});

test('final replies Discord refused survive a restart', async (t) => {
  const dir = tmp(t);
  const a = makeHub({ dir });
  await a.hub.start();
  const id = await a.thread('Down');
  a.chat.failSayAll = new Error('down');
  a.runner.emit({ type: 'assistant.text', key: id, text: 'later', final: true });
  let done = false;
  const settled = a.settle().then(() => void (done = true));
  while (!done) {
    await new Promise((r) => setImmediate(r)); // the retry back-off runs on the fake clock
    a.clock.advance(5000);
  }
  await settled;
  await a.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'hub.json'), 'utf8'));
  assert.equal(saved.pendingFinals[id][0].text, 'later');
  const b = makeHub({ dir }); // not started: the new runner knows no sessions yet
  b.hub.setDiscordUp(false);
  b.hub.setDiscordUp(true);
  await b.settle();
  assert.deepEqual(
    b.chat.said.map((s) => [s.target, s.text]),
    [[id, 'later']],
  );
  await b.cleanup();
  await a.cleanup();
});

test('pending finals are retried by the periodic timer while Discord stays up, never overlapping', async (t) => {
  const dir = tmp(t);
  const a = makeHub({ dir });
  await a.hub.start();
  const id = await a.thread('Down');
  a.chat.failSayAll = new Error('down');
  a.runner.emit({ type: 'assistant.text', key: id, text: 'later', final: true });
  let done = false;
  const settled = a.settle().then(() => void (done = true));
  while (!done) {
    await new Promise((r) => setImmediate(r));
    a.clock.advance(5000);
  }
  await settled;
  a.hub.setDiscordUp(true);
  a.chat.failSayAll = null;
  const before = a.chat.said.length;
  a.clock.advance(60_000);
  await a.settle();
  assert.equal(a.chat.said.slice(before).filter((s) => s.text === 'later').length, 1);
  await a.hub.stop();
  await a.cleanup();
});

test('normalizeState drops malformed optional thread fields', () => {
  const s = normalizeState({
    threads: {
      a: {
        name: 'A',
        held: [{ t: 1, text: 'ok' }, { t: 'x', text: 'bad' }, 'junk'],
        paused: 'yes',
        closed: true,
        review: 5,
        rulesHash: 'abc',
      },
      b: { name: 'B', held: 'nope' },
    },
  });
  const a = s.threads['a']!;
  assert.deepEqual(a.held, [{ t: 1, text: 'ok' }]);
  assert.equal(a.paused, undefined);
  assert.equal(a.closed, true);
  assert.equal(a.review, undefined);
  assert.equal(a.rulesHash, 'abc');
  assert.equal(s.threads['b']!.held, undefined);
});
