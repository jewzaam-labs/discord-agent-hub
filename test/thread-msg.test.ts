import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_TEXT, parseArgs, readThreads, resolve, send, spokespersonId } from '../scripts/thread-send.mjs';
import { parse } from '../src/service/commands.ts';
import { normalizeState } from '../src/service/state.ts';
import { makeHub } from '../testkit/fake-runner.ts';

// ---- script ----
test('thread-send args: sender, spokesperson and message are required; hop; limits', () => {
  const env = { HUB_THREAD_ID: '1' };
  assert.match(parseArgs(['--to', 'a', '--spokesperson', 'me', '--', 'hi'], {}).error ?? '', /no sender/);
  assert.match(parseArgs(['--to', 'a', '--', 'hi'], env).error ?? '', /--spokesperson/);
  assert.match(parseArgs(['--to', 'a', '--spokesperson', 'me'], env).error ?? '', /after --/);
  assert.match(parseArgs(['--spokesperson', 'me', '--', 'hi'], env).error ?? '', /--to/);
  assert.match(parseArgs(['--bogus'], env).error ?? '', /unknown option/);
  assert.match(
    parseArgs(['--to', 'a', '--spokesperson', 'me', '--reply-to-hop', 'x', '--', 'hi'], env).error ?? '',
    /hop/,
  );
  assert.match(
    parseArgs(['--to', 'a', '--spokesperson', 'me', '--', 'x'.repeat(MAX_TEXT + 1)], env).error ?? '',
    /limit/,
  );
  assert.deepEqual(
    parseArgs(['--to', 'a b', '--reply-to-hop', '2', '--spokesperson', 'you', '--', 'hi', 'there'], {
      HUB_THREAD_ID: '7',
    }),
    { list: false, hop: 2, text: 'hi there', to: 'a b', from: '7', spokesperson: 'you' },
  );
  assert.equal(parseArgs(['--to', 'a', '--spokesperson', 'me', '--from', '9', '--', 'x'], env).from, '9');
  assert.equal(parseArgs(['--list'], {}).list, true);
});

test('spokesperson: me, you or the id of one of the two threads', () => {
  assert.deepEqual(spokespersonId({ from: '1', spokesperson: 'me' }, '2'), { id: '1' });
  assert.deepEqual(spokespersonId({ from: '1', spokesperson: 'you' }, '2'), { id: '2' });
  assert.deepEqual(spokespersonId({ from: '1', spokesperson: '2' }, '2'), { id: '2' });
  assert.match(spokespersonId({ from: '1', spokesperson: '3' }, '2').error ?? '', /must be me, you/);
});

test('thread-send resolves id or exact name; unknown and ambiguous list candidates', () => {
  const ts = [
    { id: '1', name: 'alpha' },
    { id: '2', name: 'beta' },
    { id: '3', name: 'beta' },
  ];
  assert.deepEqual(resolve(ts, '1'), { id: '1' });
  assert.deepEqual(resolve(ts, 'alpha'), { id: '1' });
  assert.match(resolve(ts, 'beta').error ?? '', /ambiguous[\s\S]*2 {2}beta[\s\S]*3 {2}beta/);
  assert.match(resolve(ts, 'alp').error ?? '', /unknown[\s\S]*alpha/);
});

test('thread-send writes an inject file only while the hub runs', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-'));
  const m = { from: '1', to: '2', text: 't', hop: 1, spokesperson: '2' };
  try {
    assert.throws(() => send(d, m), /not running/);
    assert.throws(() => readThreads(d), /no thread list/);
    fs.mkdirSync(path.join(d, 'inject'));
    fs.writeFileSync(path.join(d, 'inject-ready'), 'x');
    send(d, m);
    const [f] = fs.readdirSync(path.join(d, 'inject'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, 'inject', f!), 'utf8')), { op: 'thread-msg', ...m });
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---- hub ----
const setup = async (t: { after(f: () => unknown): void }) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const a = await h.thread('alpha');
  const b = await h.thread('beta');
  const dir = path.join(h.settings.stateDir, 'inject');
  let n = 0;
  const put = (v: Record<string, unknown>) =>
    fs.writeFileSync(
      path.join(dir, `m${++n}.json`),
      JSON.stringify({ op: 'thread-msg', hop: 0, text: 'hello', spokesperson: v['from'], ...v }),
    );
  const poll = async () => {
    h.clock.advance(31_000);
    await h.settle();
  };
  const to = (id: string) => h.runner.sent.filter((s) => s.key === id).map((s) => s.text);
  const sys = (id: string) =>
    h.hub
      .history(id)
      .filter((m) => m.role === 'system')
      .map((m) => m.text);
  return { h, a, b, put, poll, to, sys, dir };
};

test('delivery: framed message with spokesperson and quiet rule; no board lines, no Discord posts', async (t) => {
  const { h, a, b, put, poll, to, sys, dir } = await setup(t);
  const said = h.chat.said.length;
  const lines = h.hub.history(a).length + h.hub.history(b).length;
  put({ from: a, to: b, text: 'please check X', hop: 1 }); // alpha is the spokesperson
  await poll();
  const m = to(b);
  assert.equal(m.length, 1);
  assert.match(
    m[0]!,
    new RegExp(
      `^\\[thread message from "alpha" \\(${a}\\), hop 1, spokesperson "alpha" \\(${a}\\)\\] please check X\\n\\n`,
    ),
  );
  assert.match(m[0]!, /you do not report to the owner[\s\S]*exactly \[\[quiet\]\]/);
  assert.match(m[0]!, new RegExp(`thread-send\\.mjs.* --to ${a} --reply-to-hop 2 --spokesperson ${a} -- `));
  assert.match(m[0]!, /you may do the requested work/);
  assert.doesNotMatch(m[0]!, /own scope|own repo|owns/);
  assert.equal(h.chat.said.length, said, 'nothing posted to Discord');
  assert.equal(h.hub.history(a).length + h.hub.history(b).length, lines, 'nothing on the board');
  assert.deepEqual(
    sys(a)
      .concat(sys(b))
      .filter((x) => /→|←/.test(x)),
    [],
  );
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.ok(
    h.logs.some((l) => JSON.stringify(l).includes('thread message')),
    'delivery is logged',
  );
  assert.ok(!h.logs.some((l) => JSON.stringify(l).includes('please check X')), 'no text in the log');
});

test('the spokesperson is told to post one summary; a non-spokesperson final is not posted', async (t) => {
  const { h, a, b, put, poll, to } = await setup(t);
  put({ from: a, to: b, spokesperson: b });
  await poll();
  assert.match(to(b)[0]!, /spokesperson you\]/);
  assert.match(to(b)[0]!, /You are the spokesperson[\s\S]*ONE outcome summary/);
  // beta speaks: its final goes out
  h.runner.emit({ type: 'assistant.text', key: b, text: 'summary for the owner', final: true });
  await h.settle();
  assert.ok(h.chat.said.some((m) => m.target === b && /summary for the owner/.test(m.text)));
  // alpha is not the spokesperson: a thread message starts a turn whose final is suppressed
  put({ from: b, to: a, spokesperson: b, hop: 1 });
  await poll();
  h.runner.emit({ type: 'assistant.text', key: a, text: 'chatter', final: true });
  h.runner.emit({ type: 'turn.finished', key: a, result: 'success' } as never);
  await h.settle();
  assert.ok(!h.chat.said.some((m) => m.target === a && /chatter/.test(m.text)));
  assert.ok(!h.hub.history(a).some((m) => /chatter/.test(m.text)));
  // after the turn, alpha speaks again
  h.runner.emit({ type: 'assistant.text', key: a, text: 'later', final: true });
  await h.settle();
  assert.ok(h.chat.said.some((m) => m.target === a && /later/.test(m.text)));
});

test('refusals go to the sender session, not the board or Discord', async (t) => {
  const { h, a, b, put, poll, to, dir } = await setup(t);
  const gone = await h.thread('gone');
  await h.hub.incoming({ threadId: gone, text: '!close', origin: 'discord' });
  put({ from: a, to: a });
  put({ from: a, to: gone });
  put({ from: a, to: '999999' });
  put({ from: '999999', to: a }); // unknown sender: dropped
  put({ from: a, to: b, text: '' });
  put({ from: a, to: b, spokesperson: '555' }); // neither thread
  const said = h.chat.said.length;
  await poll();
  assert.equal(to(b).length, 0);
  assert.equal(h.chat.said.length, said);
  const told = to(a);
  assert.equal(told.length, 3);
  assert.ok(told.some((x) => /to alpha not delivered: a thread cannot message itself/.test(x)));
  assert.ok(told.some((x) => /to gone not delivered: that thread is closed/.test(x)));
  assert.ok(told.some((x) => /to 999999 not delivered: that thread is closed or unknown/.test(x)));
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('12 deliveries per pair, counted by the hub (a forged hop does not help), then the owner is told in the spokesperson thread', async (t) => {
  const { h, a, b, put, poll, to } = await setup(t);
  for (let i = 0; i < 12; i++) put({ from: i % 2 ? b : a, to: i % 2 ? a : b, text: `m${i}`, spokesperson: a }); // hop 0 every time
  await poll();
  assert.equal(to(a).length + to(b).length, 12, 'no rate limit below the cap');
  put({ from: b, to: a, spokesperson: a });
  await poll();
  assert.equal(to(a).length, 6, 'the 13th is not delivered although its hop says 0');
  assert.equal(to(b).filter((x) => /limit of 12/.test(x)).length, 1, 'the sender session is told');
  const note =
    'Thread conversation with beta stopped at the 12-message limit (likely not converging). Last message from beta was not delivered.';
  assert.ok(
    h.hub.history(a).some((m) => m.text === note && !m.quiet),
    'board line in the spokesperson thread',
  );
  assert.ok(
    h.chat.said.some((m) => m.target === a && m.text === note && m.mention === true && !m.silent),
    'and in Discord',
  );
  assert.equal(h.hub.history(b).filter((m) => m.text === note).length, 0);
  // other pairs are separate
  const c = await h.thread('gamma');
  put({ from: a, to: c, spokesperson: a });
  await poll();
  assert.equal(to(c).length, 1);
});

test('the pair count is persisted and reset when the owner writes in either thread', async (t) => {
  const { h, a, b, put, poll } = await setup(t);
  put({ from: a, to: b });
  await poll();
  const file = path.join(h.settings.stateDir, 'hub.json');
  h.hub.setInterThread(true); // forces a save
  h.hub.snapshot();
  await h.hub.stop();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).threadPairs, { [[a, b].sort().join('>')]: 1 });
  assert.deepEqual(normalizeState({ threadPairs: { 'x>y': 3, bad: 'n', 'p>q': 0 } }).threadPairs, { 'x>y': 3 });
  assert.equal(normalizeState({}).threadPairs, undefined);
  const h2 = makeHub({ dir: h.dir });
  t.after(h2.cleanup);
  await h2.hub.start();
  for (let i = 0; i < 11; i++) {
    fs.writeFileSync(
      path.join(h2.settings.stateDir, 'inject', `r${i}.json`),
      JSON.stringify({ op: 'thread-msg', from: a, to: b, text: 'x', hop: 0, spokesperson: a }),
    );
  }
  h2.clock.advance(31_000);
  await h2.settle();
  assert.equal(h2.runner.sent.filter((s) => s.key === b).length, 11, 'one counted before the restart: 11 more fit');
  const put2 = (n: string) =>
    fs.writeFileSync(
      path.join(h2.settings.stateDir, 'inject', n),
      JSON.stringify({ op: 'thread-msg', from: a, to: b, text: 'x', hop: 0, spokesperson: a }),
    );
  put2('z1.json');
  h2.clock.advance(31_000);
  await h2.settle();
  assert.equal(h2.runner.sent.filter((s) => s.key === b).length, 11, 'capped after the restart');
  await h2.hub.incoming({ threadId: b, text: 'owner here', origin: 'web' });
  put2('z2.json');
  h2.clock.advance(31_000);
  await h2.settle();
  assert.equal(
    h2.runner.sent.filter((s) => s.key === b && /thread message/.test(s.text)).length,
    12,
    'owner message reset the count',
  );
});

test('switch off: nothing delivered, sender session told; on again delivers; persisted', async (t) => {
  const { h, a, b, put, poll, to } = await setup(t);
  assert.equal(h.hub.snapshot().interThread, true);
  h.hub.setInterThread(false);
  assert.equal(h.hub.snapshot().interThread, false);
  put({ from: a, to: b });
  await poll();
  assert.equal(to(b).length, 0);
  assert.deepEqual(to(a), ['[thread message to beta not delivered: thread-to-thread messages are off]']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8')).interThread, false);
  assert.equal(normalizeState({ interThread: false }).interThread, false);
  assert.equal(normalizeState({}).interThread, undefined);
  h.hub.setInterThread(true);
  put({ from: a, to: b });
  await poll();
  assert.equal(to(b).length, 1);
});

test('!threadmsg shows and sets the switch', async (t) => {
  const { h } = await setup(t);
  const say = async (text: string) => {
    const r = await h.hub.incoming({ threadId: 'main', text, origin: 'discord' });
    return r.kind === 'text' ? r.text : '';
  };
  assert.match(await say('!threadmsg'), /are on/);
  assert.match(await say('!threadmsg off'), /are off/);
  assert.equal(h.hub.snapshot().interThread, false);
  assert.match(await say('!threadmsg ON'), /are on/);
  assert.deepEqual(parse('!threadmsg maybe')?.name, 'error');
});

test('a paused target queues the message and the sender session is told it is held', async (t) => {
  const { h, a, b, put, poll, to } = await setup(t);
  await h.hub.incoming({ threadId: b, text: '!pause', origin: 'discord' });
  put({ from: a, to: b, text: 'while paused' });
  await poll();
  assert.equal(to(b).length, 0);
  assert.equal(h.hub.snapshot().sessions.find((s) => s.id === b)!.held, 1);
  assert.deepEqual(to(a), [
    '[thread message to beta is held: that thread is paused/held for quota; it will be delivered when it resumes]',
  ]);
  await h.hub.incoming({ threadId: b, text: '!resume', origin: 'discord' });
  assert.match(to(b)[0]!, /thread message from "alpha".*while paused/);
});

test('threads.json lists open threads only and follows changes', async (t) => {
  const { h, a, b } = await setup(t);
  const f = path.join(h.settings.stateDir, 'threads.json');
  const read = () => JSON.parse(fs.readFileSync(f, 'utf8')) as { id: string; name: string; folder?: string }[];
  await h.settle();
  assert.deepEqual(
    read()
      .map((x) => [x.id, x.name])
      .sort(),
    [
      [a, 'alpha'],
      [b, 'beta'],
    ].sort(),
  );
  assert.ok(!JSON.stringify(read()).includes('hello'));
  await h.hub.incoming({ threadId: a, text: '!close', origin: 'discord' });
  await h.settle();
  assert.deepEqual(
    read().map((x) => x.id),
    [b],
  );
});

const turnEnds = async (h: Awaited<ReturnType<typeof setup>>['h'], id: string, text: string) => {
  h.runner.emit({ type: 'assistant.text', key: id, text, final: true });
  await h.settle();
};

test('held peer message for a non-spokesperson: its reply is suppressed after release', async (t) => {
  const { h, a, b, put, poll } = await setup(t);
  await h.hub.incoming({ threadId: b, text: '!pause', origin: 'discord' });
  put({ from: a, to: b, spokesperson: a });
  await poll();
  await h.hub.incoming({ threadId: b, text: '!resume', origin: 'discord' });
  await turnEnds(h, b, 'chatter after release');
  assert.ok(!h.chat.said.some((m) => m.target === b && /chatter/.test(m.text)));
  h.runner.emit({ type: 'turn.finished', key: b, result: 'success' } as never);
  await h.settle();
  await turnEnds(h, b, 'owner turn');
  assert.ok(h.chat.said.some((m) => m.target === b && /owner turn/.test(m.text)));
});

test('held batch with owner text, or for the spokesperson, is not suppressed', async (t) => {
  const { h, a, b, put, poll } = await setup(t);
  await h.hub.incoming({ threadId: b, text: '!pause', origin: 'discord' });
  put({ from: a, to: b, spokesperson: a });
  await poll();
  await h.hub.incoming({ threadId: b, text: 'owner says hi', origin: 'web' }); // held with it
  await h.hub.incoming({ threadId: b, text: '!resume', origin: 'discord' });
  await turnEnds(h, b, 'mixed reply');
  assert.ok(h.chat.said.some((m) => m.target === b && /mixed reply/.test(m.text)));
  // spokesperson target
  await h.hub.incoming({ threadId: a, text: '!pause', origin: 'discord' });
  put({ from: b, to: a, spokesperson: a });
  await poll();
  await h.hub.incoming({ threadId: a, text: '!resume', origin: 'discord' });
  await turnEnds(h, a, 'summary');
  assert.ok(h.chat.said.some((m) => m.target === a && /summary/.test(m.text)));
});
