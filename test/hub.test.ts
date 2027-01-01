import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyToken } from '../src/drop/tokens.ts';
import { MAX_UPLOAD_BYTES } from '../src/service/hub.ts';
import { RunnerError } from '../src/service/types.ts';
import type { HubEvent, Quota } from '../src/service/types.ts';
import { makeHub } from '../testkit/fake-runner.ts';

const webm = (n = 64): Uint8Array => {
  const b = new Uint8Array(n);
  b.set([0x1a, 0x45, 0xdf, 0xa3]);
  return b;
};

test('snapshot: known threads are stopped without a runner session; main items are listed', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('my work');
  await h.hub.incoming({ threadId: id, text: '!todo buy milk', origin: 'web' });
  await h.hub.incoming({ threadId: id, text: '!in 10m ping', origin: 'web' });
  await h.hub.incoming({ threadId: 'main', text: '!todo main thing', origin: 'web' });
  await h.hub.incoming({ threadId: 'main', text: '!remind 1h stand up', origin: 'web' });
  const s = h.hub.snapshot();
  assert.equal(s.sessions.length, 1);
  const b = s.sessions[0]!;
  assert.deepEqual(
    [b.id, b.name, b.state, b.asking, b.model, b.scheduleCount, b.todoCount],
    [id, 'my work', 'stopped', false, 'sonnet', 1, 1],
  );
  assert.equal(s.todos.length, 2, 'main to-do included');
  assert.equal(s.schedules.length, 2, 'main schedule included');
  assert.equal(s.main.name, 'Main');
  assert.equal(s.quota, null);
  assert.deepEqual(s.health, { runner: false, drop: null });
  assert.equal(s.now, h.clock.now());
});

test('state events are coalesced within a tick; unsubscribe stops them', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const seen: HubEvent[] = [];
  const off = h.hub.subscribe((e) => seen.push(e));
  h.hub.publish();
  h.hub.publish();
  h.hub.publish();
  assert.equal(seen.length, 0, 'published in a microtask');
  await Promise.resolve();
  assert.equal(seen.filter((e) => e.type === 'state').length, 1);
  off();
  seen.length = 0;
  h.hub.publish();
  await Promise.resolve();
  assert.equal(seen.length, 0);
});

test('quota comes from the provider and null hides it; a throwing provider is survived', async (t) => {
  let q: Quota | null = { percentLeft: 40, resetsAt: null, label: '7-day' };
  const h = makeHub({ hub: { quota: () => q } });
  t.after(h.cleanup);
  assert.equal(h.hub.snapshot().quota?.percentLeft, 40);
  q = null;
  assert.equal(h.hub.snapshot().quota, null);
  const bad = makeHub({
    hub: {
      quota: () => {
        throw new Error('boom');
      },
    },
  });
  t.after(bad.cleanup);
  assert.equal(bad.hub.snapshot().quota, null);
  assert.ok(bad.logs.some((l) => l[0] === 'quota'));
});

test('health: runner reachability after start, drop flag from its probe', async (t) => {
  const h = makeHub({
    settings: { drop: { url: 'http://127.0.0.1:9', secretFile: 'x' } },
    hub: { deps: { dropHealth: async () => true } },
  });
  t.after(h.cleanup);
  h.runner.healthy = false;
  await h.hub.start();
  await h.settle();
  assert.deepEqual(h.hub.snapshot().health.drop, true);
  h.runner.healthy = true;
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.hub.snapshot().health.runner, true);
});

test('health transitions are logged once per edge: runner, drop', async (t) => {
  let dropUp = true;
  const h = makeHub({
    settings: { drop: { url: 'http://127.0.0.1:9', secretFile: 'x' } },
    hub: { deps: { dropHealth: async () => dropUp } },
  });
  t.after(h.cleanup);
  h.runner.healthy = false;
  await h.hub.start();
  await h.settle();
  const edges = () => h.logs.map((l) => String(l[0])).filter((m) => /^(runner|drop) (up|down)$/.test(m));
  assert.deepEqual(edges(), ['runner up', 'drop up']); // the event stream opened
  h.runner.healthy = true;
  dropUp = false;
  h.clock.advance(61_000);
  await h.settle();
  assert.deepEqual(edges(), ['runner up', 'drop up', 'drop down']);
});

test('main: plain text gets the hint, thread-only commands say so, allowed commands work', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const plain = await h.hub.incoming({ threadId: 'main', text: 'hello', origin: 'web' });
  assert.deepEqual(plain, {
    kind: 'text',
    text: 'Start a thread with !new <title> (or !new <title> in <folder>). !help lists the commands.',
  });
  for (const c of ['!stop', '!model opus', '!close', '!dump', '!pause', '!in 5m x']) {
    const r = await h.hub.incoming({ threadId: 'main', text: c, origin: 'web' });
    assert.ok(r.kind === 'text' && /works in a thread/.test(r.text), c);
  }
  for (const c of ['!help', '!sessions', '!prs', '!schedules', '!todo']) {
    const r = await h.hub.incoming({ threadId: 'main', text: c, origin: 'web' });
    assert.ok(!(r.kind === 'text' && /works in a thread/.test(r.text)), c);
  }
  const err = await h.hub.incoming({ threadId: 'main', text: '!bogus', origin: 'web' });
  assert.ok(err.kind === 'text' && /unknown command/.test(err.text));
  assert.equal(h.runner.sent.length, 0);
});

test('ordinary thread text: chat record, sort key, session created with prompt, sent, typing', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('Fix the build');
  const t0 = h.clock.now();
  h.clock.advance(5000);
  const up = await h.hub.saveUpload(id, 'b.txt', new TextEncoder().encode('data'));
  const r = await h.hub.incoming({ threadId: id, text: 'please look', origin: 'web', attachments: [up.handle] });
  assert.deepEqual(r, { kind: 'none' });
  const put = h.runner.puts[0]!;
  assert.equal(put.key, id);
  assert.equal(put.body.model, 'sonnet');
  assert.equal(put.body.cwd, h.settings.sourceRoot);
  const prompt = put.body.appendSystemPrompt!;
  assert.match(prompt, /BOOT RULE ONE/);
  assert.match(prompt, /\[\[file:<absolute path>\]\]/);
  assert.match(prompt, /Your thread folder: in\\Fix the build, out\\Fix the build/);
  assert.match(prompt, /Thread title: Fix the build/);
  assert.equal(h.runner.sent.length, 1);
  assert.equal(h.runner.sent[0]!.text, 'please look');
  assert.ok(h.runner.sent[0]!.attachments![0]!.endsWith('b.txt'));
  assert.deepEqual(h.chat.typings, [{ threadId: id, on: true }]);
  assert.equal(h.hub.snapshot().sessions[0]!.lastUserMessageAt, t0 + 5000);
  assert.equal(
    h.hub.history(id).filter((m) => m.role === 'user' && m.text === 'please look' && m.origin === 'web').length,
    1,
  );
  await h.hub.incoming({ threadId: id, text: 'second', origin: 'web' });
  assert.equal(h.runner.puts.length, 1, 'session is created once');
  assert.equal(h.chat.texts(id).length, 0, 'no chat output between receipt and the final reply');
});

test('board messages are not mirrored into chat', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: 'from web', origin: 'web' });
  assert.deepEqual(h.chat.said, []);
});
test('only user text moves lastUserMessageAt: replies, rules notices, dump and schedules do not', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: 'go', origin: 'web' });
  const key = h.hub.snapshot().sessions[0]!.lastUserMessageAt;
  h.clock.advance(60_000);
  h.runner.emit({ type: 'assistant.text', key: id, text: 'done', final: true });
  await h.settle();
  await h.hub.incoming({ threadId: id, text: '!dump', origin: 'web' });
  await h.hub.incoming({ threadId: id, text: '!in 1m later', origin: 'web' });
  h.clock.advance(61_000);
  await h.settle();
  assert.ok(
    h.runner.sent.some((s) => s.text === 'later'),
    'scheduled text reached the session',
  );
  assert.equal(h.hub.snapshot().sessions[0]!.lastUserMessageAt, key);
  await h.hub.incoming({ threadId: id, text: 'again', origin: 'web' });
  assert.ok(h.hub.snapshot().sessions[0]!.lastUserMessageAt! > key!);
});

test('paused thread holds messages (and still moves the sort key); web text is not mirrored', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: '!pause', origin: 'web' });
  const up = await h.hub.saveUpload(id, 'y.txt', new Uint8Array(1));
  await h.hub.incoming({ threadId: id, text: 'one', origin: 'web', attachments: [up.handle] });
  assert.equal(h.runner.sent.length, 0);
  assert.deepEqual(h.chat.texts(id), ['⏸ Paused. Messages are held until !resume.']); // the command reply only, not the held text
  const peek = await h.hub.incoming({ threadId: id, text: '!peek', origin: 'web' });
  assert.ok(peek.kind === 'text' && /1\. \[/.test(peek.text) && /attachment: .*y\.txt/.test(peek.text));
});

test('answer: true on success, false when no such open question (409), other errors throw', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: 'go', origin: 'web' });
  h.runner.sessions.get(id)!.question = { requestId: 'r1', questions: [] };
  assert.equal(await h.hub.answer(id, 'r1', { q: 'a' }), true);
  assert.equal(await h.hub.answer(id, 'r1', { q: 'a' }), false);
  h.runner.failNext('answer', 500);
  await assert.rejects(h.hub.answer(id, 'r1', {}), (e: unknown) => e instanceof RunnerError && e.status === 500);
});

test('stop(threadId) interrupts, ignores 409 and 404, rethrows others', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.stop(id); // no session: 404 ignored
  await h.hub.incoming({ threadId: id, text: 'go', origin: 'web' });
  await h.hub.stop(id);
  assert.deepEqual(h.runner.interrupts, [id]);
  await h.hub.stop(id); // not running now: 409 ignored
  h.runner.failNext('interrupt', 500);
  await assert.rejects(h.hub.stop(id));
});

test('schedule and to-do board actions delegate and publish', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: '!remind 1h x', origin: 'web' });
  await h.hub.incoming({ threadId: id, text: '!todo a', origin: 'web' });
  const ev: HubEvent[] = [];
  h.hub.subscribe((e) => ev.push(e));
  assert.equal(h.hub.cancelSchedule(1), true);
  assert.equal(h.hub.cancelSchedule(1), false);
  assert.equal(h.hub.snapshot().schedules[0]!.status, 'cancelled');
  assert.equal(h.hub.restoreSchedule(1), true);
  assert.equal(h.hub.snapshot().schedules[0]!.status, 'open');
  assert.equal(h.hub.setTodoDone(1, true), true);
  assert.equal(h.hub.snapshot().sessions[0]!.todoCount, 0);
  assert.equal(h.hub.setTodoDone(1, false), true);
  assert.equal(h.hub.setTodoDone(99, true), false);
  await Promise.resolve();
  assert.ok(ev.some((e) => e.type === 'state'));
});

test('voice: pending bubble, transcript delivered as a web message, file deleted', async (t) => {
  let seen = '';
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async (f) => {
          seen = f;
          assert.ok(fs.existsSync(f));
          return 'hello world';
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  const ev: HubEvent[] = [];
  h.hub.subscribe((e) => ev.push(e));
  await h.hub.voice(id, webm());
  const first = ev.find((e) => e.type === 'chat');
  assert.ok(first?.type === 'chat' && first.message.role === 'voice' && first.message.pending === true);
  await h.settle();
  assert.equal(fs.existsSync(seen), false, 'audio deleted');
  const bubbles = h.hub.history(id).filter((m) => m.role === 'voice');
  assert.equal(bubbles.length, 1);
  assert.deepEqual([bubbles[0]!.pending, bubbles[0]!.text], [false, '🎙 hello world']);
  assert.deepEqual(h.runner.sent.at(-1), { key: id, text: '[voice message transcript] hello world' });
  assert.equal(h.hub.history(id).filter((m) => m.role === 'user').length, 0, 'no duplicate user bubble');
  assert.deepEqual(h.chat.texts(id), []);
});

test('voice: a text result from handle() is recorded once', async (t) => {
  const h = makeHub({ hub: { deps: { transcribe: async () => 'hi' } } });
  t.after(h.cleanup);
  const id = await h.thread();
  h.runner.failNext('send', 500);
  await h.hub.voice(id, webm());
  await h.settle();
  assert.equal(h.hub.history(id).filter((m) => m.role === 'system' && /could not reach/.test(m.text)).length, 1);
});

test('voice: failure updates the bubble, deletes the file, delivers nothing', async (t) => {
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async () => {
          throw new Error('transcription failed: no model');
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voice(id, webm());
  await h.settle();
  const b = h.hub.history(id).find((m) => m.role === 'voice')!;
  assert.equal(b.pending, false);
  assert.match(b.text, /transcription failed: no model/);
  assert.equal(h.runner.sent.length, 0);
  const dir = path.join(h.settings.quarantineRoot, `hub-voice-${id}`);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('voice limits: size, container sniffing, 6 per 10 minutes per thread, unknown thread', async (t) => {
  const h = makeHub({ hub: { deps: { transcribe: async () => 'x' } } });
  t.after(h.cleanup);
  const id = await h.thread();
  await assert.rejects(h.hub.voice(id, new Uint8Array(30 * 1024 * 1024)), /too large/);
  await assert.rejects(h.hub.voice(id, new TextEncoder().encode('MZ not audio at all')), /unsupported audio/);
  await assert.rejects(h.hub.voice('999', webm()), /unknown thread/);
  const other = await h.thread('other');
  for (let i = 0; i < 6; i++) await h.hub.voice(id, webm()); // rejected requests above took no slot
  await assert.rejects(h.hub.voice(id, webm()), /too many voice/);
  await h.hub.voice(other, webm()); // other thread has its own budget
  h.clock.advance(11 * 60_000);
  await h.hub.voice(id, webm());
  await h.settle();
});

test('saveUpload stores under the quarantine folder; over 20 MiB is refused', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  const r = await h.hub.saveUpload(id, '../evil name?.txt', new TextEncoder().encode('data'));
  assert.equal(r.size, 4);
  await h.hub.incoming({ threadId: id, text: 'x', origin: 'web', attachments: [r.handle] });
  const p = h.runner.sent.at(-1)!.attachments![0]!;
  assert.ok(p.startsWith(path.join(h.settings.quarantineRoot, `hub-upload-${id}`)));
  assert.equal(fs.readFileSync(p, 'utf8'), 'data');
  assert.equal(r.sha256.length, 64);
  await assert.rejects(h.hub.saveUpload(id, 'big.bin', new Uint8Array(MAX_UPLOAD_BYTES + 1)), /too large/);
  await assert.rejects(h.hub.saveUpload('999', 'a.txt', new Uint8Array(1)), /unknown thread/);
});

test('dropToken: null without a drop, signed token with the thread folder when configured', async (t) => {
  const none = makeHub();
  t.after(none.cleanup);
  const id0 = await none.thread();
  assert.equal(none.hub.dropToken(id0, 'read'), null);

  const secret = Buffer.from('s'.repeat(32));
  const h = makeHub({
    settings: {
      drop: { url: 'https://drop.example', secretFile: 'x' },
      board: { host: '127.0.0.1', port: 0, origin: 'https://hub.example' },
    },
    hub: { dropSecret: secret },
  });
  t.after(h.cleanup);
  const id = await h.thread('Big logs');
  const r = h.hub.dropToken(id, 'read')!;
  assert.deepEqual([r.url, r.folder], ['https://drop.example', 'Big logs']);
  const claims = verifyToken(r.token, secret, h.clock.now())!;
  assert.deepEqual(
    [claims.op, claims.thread, claims.folder, claims.origin],
    ['read', id, 'Big logs', 'https://hub.example'],
  );
  const up = h.hub.dropToken(id, 'upload', { name: 'a.log', size: 5, sha256: 'ab' })!;
  assert.equal(verifyToken(up.token, secret, h.clock.now())!.name, 'a.log');
  assert.equal(h.hub.dropToken('main', 'read')!.folder, 'Main');
  assert.equal(h.hub.dropToken('999', 'read'), null);
  assert.throws(() => h.hub.dropToken(id, 'upload'));
});

test('hasThread: main, known, closed, unknown', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  assert.equal(h.hub.hasThread('main'), true);
  assert.equal(h.hub.hasThread(id), true);
  assert.equal(h.hub.hasThread('424242'), false);
  await h.hub.incoming({ threadId: id, text: '!close', origin: 'web' });
  assert.equal(h.hub.hasThread(id), false);
  assert.deepEqual(await h.hub.incoming({ threadId: id, text: 'hi', origin: 'web' }), {
    kind: 'text',
    text: 'This thread is closed.',
    failed: true,
  });
});

test('a send failure comes back as a short warning and turns typing off', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  h.runner.failNext('putSession', 503);
  const r = await h.hub.incoming({ threadId: id, text: 'go', origin: 'web' });
  assert.ok(r.kind === 'text' && /could not reach the session \(503\)/.test(r.text));
  assert.ok(r.kind === 'text' && r.failed, 'marked as not delivered, so the board keeps the draft');
  await h.hub.incoming({ threadId: id, text: 'go2', origin: 'web' });
  h.runner.failNext('send', 500);
  const r2 = await h.hub.incoming({ threadId: id, text: 'go3', origin: 'web' });
  assert.ok(r2.kind === 'text' && /500/.test(r2.text));
  assert.equal(h.chat.typings.at(-1)!.on, false);
  const odd = await h.hub.incoming({ threadId: 'bad id!', text: 'x', origin: 'web' });
  assert.deepEqual(odd, { kind: 'text', text: 'Unknown thread.', failed: true });
});

test('an unknown thread is not registered', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const r = await h.hub.incoming({ threadId: '778', text: 'hi', origin: 'web' });
  assert.deepEqual(r, { kind: 'text', text: 'Unknown thread.', failed: true });
  assert.equal(h.hub.snapshot().sessions.length, 0);
});

test('a web message with an attachment records the file on the chat message; chatFile serves only recorded files', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  const up = await h.hub.saveUpload(id, 'shot.png', new Uint8Array([1, 2, 3]));
  await h.hub.incoming({ threadId: id, text: 'look', origin: 'web', attachments: [up.handle] });
  const m = h.hub.history(id).find((x) => x.role === 'user')!;
  assert.equal(m.files?.[0]?.name, 'shot.png');
  assert.equal((h.hub.chatFile(id, m.id, 0) as { path: string }).path, m.files![0]!.path);
  assert.match((h.hub.chatFile(id, m.id, 1) as { error: string }).error, /no file number 1/);
  assert.match((h.hub.chatFile(id, 'nope', 0) as { error: string }).error, /no such message/);
  assert.ok('error' in h.hub.chatFile('other', m.id, 0));
});

test('chatFile re-checks the stored path: a file outside the attachable roots is not served', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  const outside = path.join(fs.mkdtempSync(path.join(h.settings.stateDir, '..', 'outside-')), 'secret.png');
  fs.writeFileSync(outside, 'x');
  const store = (h.hub as unknown as { store: { addChat(m: object): void } }).store;
  store.addChat({
    id: 'f1',
    threadId: id,
    role: 'assistant',
    text: '',
    t: 1,
    files: [{ name: 'secret.png', path: outside }],
  });
  assert.match(
    (h.hub.chatFile(id, 'f1', 0) as { error: string }).error,
    /secret\.png is not downloadable: outside the allowed folders/,
  );
  const inRoot = path.join(h.settings.fileRoots[0]!, 'ok.png');
  fs.mkdirSync(path.dirname(inRoot), { recursive: true });
  fs.writeFileSync(inRoot, 'x');
  store.addChat({
    id: 'f2',
    threadId: id,
    role: 'assistant',
    text: '',
    t: 2,
    files: [{ name: 'ok.png', path: inRoot }],
  });
  assert.equal((h.hub.chatFile(id, 'f2', 0) as { name: string }).name, 'ok.png');
});

test('a message sent while the runner is down is queued and sent when it is back', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.start();
  await h.settle();
  h.runner.healthy = false;
  h.runner.failNext('send', 0); // no answer: the runner pod is restarting
  const r = await h.hub.incoming({ threadId: id, text: 'while down', origin: 'web' });
  assert.ok(r.kind === 'text' && /queued/.test(r.text) && !r.failed);
  assert.equal(h.runner.sent.length, 0);
  h.clock.advance(31_000); // health poll sees it down
  await h.settle();
  h.runner.failNext('send', 0);
  const r2 = await h.hub.incoming({ threadId: id, text: 'still down', origin: 'web' });
  assert.ok(r2.kind === 'text' && /queued/.test(r2.text));
  assert.equal(h.hub.snapshot().health.runner, false);
  h.runner.healthy = true;
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.runner.sent.length, 1, 'both queued messages go out as one batch');
  assert.match(h.runner.sent[0]!.text, /while down[\s\S]*still down/);
});
