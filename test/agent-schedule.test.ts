import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_PENDING, parseArgs, readSchedules, send } from '../scripts/schedule.mjs';
import { makeHub } from '../testkit/fake-runner.ts';

// ---- script ----
const NOW = Date.parse('2026-12-27T15:00:00Z');
test('schedule args: in/at/list/cancel, thread, limits', () => {
  const env = { HUB_THREAD_ID: '7' };
  const p = (a: string[], e: Record<string, string> = env) => parseArgs(a, e, NOW);
  assert.match(p(['in', '10m', '--', 'x'], {}).error ?? '', /no thread/);
  assert.deepEqual(p(['in', '1h30m', '--', 'check', 'CI']), {
    cmd: 'in',
    thread: '7',
    due: NOW + 5_400_000,
    text: 'check CI',
  });
  assert.match(p(['--thread', '9', 'in', '2m', '--', 'x']).error ?? '', /first word/, 'no --thread flag');
  const at = p(['at', '2026-12-30', '9am', '--', 'x']);
  assert.equal(at.cmd, 'at');
  assert.equal(at.text, 'x');
  assert.match(p(['in', '30s', '--', 'x']).error ?? '', /at least 1 minute/);
  assert.match(p(['in', '800h', '--', 'x']).error ?? '', /30 days/);
  assert.match(p(['in', '10m']).error ?? '', /after --/);
  assert.match(p(['in', 'soon', '--', 'x']).error ?? '', /duration/);
  assert.match(p(['at', '3', '--', 'x']).error ?? '', /am\/pm/);
  assert.deepEqual(p(['list']), { cmd: 'list', thread: '7' });
  assert.deepEqual(p(['cancel', '#4']), { cmd: 'cancel', thread: '7', id: 4 });
  assert.match(p(['cancel']).error ?? '', /needs an id/);
  assert.match(p(['later']).error ?? '', /first word/);
});

test('schedule writes an inject file only while the hub runs', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'));
  try {
    assert.throws(() => send(d, { op: 'schedule-cancel' }), /not running/);
    assert.throws(() => readSchedules(d, '1'), /not running/);
    fs.mkdirSync(path.join(d, 'inject'));
    fs.writeFileSync(path.join(d, 'inject-ready'), 'x');
    assert.deepEqual(readSchedules(d, '1'), []);
    send(d, { op: 'schedule-cancel', threadId: '1', id: 2 });
    const [f] = fs.readdirSync(path.join(d, 'inject'));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, 'inject', f!), 'utf8')), {
      op: 'schedule-cancel',
      threadId: '1',
      id: 2,
    });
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
    fs.writeFileSync(path.join(dir, `s${++n}.json`), JSON.stringify({ op: 'schedule-add', ...v }));
  const poll = async () => {
    h.clock.advance(31_000);
    await h.settle();
  };
  const to = (id: string) => h.runner.sent.filter((s) => s.key === id).map((s) => s.text);
  const fileOf = (t: string) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'schedules', `${t}.json`), 'utf8'));
    } catch {
      return [];
    }
  };
  const file = () => [...fileOf(a), ...fileOf(b)];
  return { h, a, b, put, poll, to, file, fileOf };
};

test('add: own thread only, silent success, per-thread schedules file, fires as a thread-scheduled message', async (t) => {
  const { h, a, b, put, poll, to, file } = await setup(t);
  const sent0 = to(a).length;
  put({ threadId: a, due: h.clock.now() + 10 * 60_000, text: 'check the build' });
  await poll();
  assert.equal(to(a).length, sent0, 'success sends nothing to the session');
  const l = file();
  assert.equal(l.length, 1);
  assert.deepEqual(
    { ...l[0], at: undefined },
    { id: l[0].id, threadId: a, at: undefined, origin: 'agent', text: 'check the build' },
  );
  assert.equal(l[0].at, new Date(h.clock.now() - 31_000 + 10 * 60_000).toISOString());
  assert.equal(h.hub.snapshot().schedules[0]!.origin, 'agent');
  assert.deepEqual(to(b), []);
  h.clock.advance(11 * 60_000);
  await h.settle();
  const m = to(a).at(-1)!;
  assert.match(m, /^\[scheduled by this thread at .* ET, id \d+\] check the build$/);
  assert.deepEqual(file(), []);
});

test('limits: delay under 1 min, over 30 days, 20 pending; the session is told', async (t) => {
  const { h, a, put, poll, to, file } = await setup(t);
  const now = h.clock.now();
  put({ threadId: a, due: now + 30_000, sentAt: 0, text: 'x' }); // a forged sentAt is ignored: the hub's clock decides
  put({ threadId: a, due: now + 31 * 86_400_000, text: 'x' });
  await poll();
  assert.deepEqual(file(), []);
  const told = to(a).filter((x) => x.startsWith('[schedule refused'));
  assert.equal(told.length, 2);
  assert.match(told[0]!, /at least 1 minute/);
  assert.match(told[1]!, /30 days/);
  for (let i = 0; i < MAX_PENDING; i++) put({ threadId: a, due: h.clock.now() + 3_600_000, text: 'n' + i });
  put({ threadId: a, due: h.clock.now() + 3_600_000, text: 'one too many' });
  await poll();
  assert.equal(file().length, MAX_PENDING);
  assert.match(to(a).at(-1)!, /already has 20 pending/);
});

test('cancel: own agent item ok; owner item and other threads refused', async (t) => {
  const { h, a, b, put, poll, to, file } = await setup(t);
  await h.hub.incoming({ threadId: a, text: '!in 1h owner thing', origin: 'web' });
  put({ threadId: a, due: h.clock.now() + 3_600_000, text: 'mine' });
  await poll();
  const [owner, mine] = file();
  assert.deepEqual([owner.origin, mine.origin], ['owner', 'agent']);
  const cancel = (threadId: string, id: number) =>
    fs.writeFileSync(
      path.join(h.settings.stateDir, 'inject', `c${id}${threadId}.json`),
      JSON.stringify({ op: 'schedule-cancel', threadId, id }),
    );
  cancel(a, owner.id);
  cancel(b, mine.id);
  await poll();
  assert.equal(file().length, 2);
  assert.match(to(a).at(-1)!, /set by the owner/);
  assert.match(to(b).at(-1)!, /no pending item/);
  cancel(a, mine.id);
  await poll();
  assert.deepEqual(
    file().map((i: { id: number }) => i.id),
    [owner.id],
  );
});

test('a paused thread holds the fired item; it survives a restart', async (t) => {
  const { h, a, put, poll } = await setup(t);
  await h.hub.incoming({ threadId: a, text: '!pause', origin: 'web' });
  put({ threadId: a, due: h.clock.now() + 5 * 60_000, text: 'later' });
  await poll();
  await h.hub.stop();
  const h2 = makeHub({ dir: h.dir });
  t.after(h2.cleanup);
  assert.equal(h2.hub.snapshot().schedules.filter((i) => i.origin === 'agent').length, 1);
  await h2.hub.start();
  h2.clock.advance(6 * 60_000);
  await h2.settle();
  assert.deepEqual(
    h2.runner.sent.filter((s) => s.key === a && /scheduled by this thread/.test(s.text)),
    [],
    'not sent while paused',
  );
  const peek = await h2.hub.incoming({ threadId: a, text: '!peek', origin: 'discord' });
  assert.ok(peek.kind === 'text' && /scheduled by this thread at .*id \d+\] later/.test(peek.text));
});

test('files are per thread: no owner reminders, no other thread, deleted when empty or closed', async (t) => {
  const { h, a, b, put, poll, fileOf } = await setup(t);
  const dir = path.join(h.settings.stateDir, 'schedules');
  await h.hub.incoming({ threadId: a, text: '!remind 1h secret reminder', origin: 'web' });
  put({ threadId: a, due: h.clock.now() + 3_600_000, text: 'alpha item' });
  put({ threadId: b, due: h.clock.now() + 3_600_000, text: 'beta item' });
  await poll();
  assert.deepEqual(
    fileOf(a).map((i: { text: string }) => i.text),
    ['alpha item'],
  );
  assert.deepEqual(
    fileOf(b).map((i: { text: string }) => i.text),
    ['beta item'],
  );
  assert.ok(!fs.existsSync(path.join(h.settings.stateDir, 'schedules.json')));
  const id = fileOf(b)[0].id;
  fs.writeFileSync(
    path.join(h.settings.stateDir, 'inject', 'c.json'),
    JSON.stringify({ op: 'schedule-cancel', threadId: b, id }),
  );
  await poll();
  assert.ok(!fs.existsSync(path.join(dir, `${b}.json`)), 'empty thread: no file');
  assert.ok(fs.existsSync(path.join(dir, `${a}.json`)));
  await h.hub.incoming({ threadId: a, text: '!close', origin: 'web' });
  await h.settle();
  assert.ok(!fs.existsSync(path.join(dir, `${a}.json`)), 'closed thread: no file');
});

// ---- usage limit: one automatic continue ----
const limitSetup = async (t: { after(f: () => unknown): void }) => {
  const s = await setup(t);
  const hit = async (id: string, inMs?: number) => {
    s.h.runner.emit({
      type: 'limit.reached',
      key: id,
      ...(inMs === undefined ? {} : { resetsAt: new Date(s.h.clock.now() + inMs).toISOString() }),
    });
    await s.h.settle();
  };
  const pending = () => s.h.hub.snapshot().schedules.filter((i) => i.origin === 'limit' && i.status === 'open');
  return { ...s, hit, pending };
};

test('limit: scheduled at reset+2m, moved not duplicated, fires quiet with the text', async (t) => {
  const { h, a, hit, pending, to } = await limitSetup(t);
  const t0 = h.clock.now();
  await hit(a, 600_000);
  assert.equal(pending().length, 1);
  assert.equal(pending()[0]!.due, t0 + 600_000 + 120_000);
  assert.match(h.chat.said.at(-1)!.text, /continues automatically at/);
  await hit(a, 1_200_000);
  assert.equal(pending().length, 1, 'one per thread');
  assert.equal(pending()[0]!.due, t0 + 1_200_000 + 120_000);
  h.clock.advance(1_200_000 + 119_000);
  await h.settle();
  assert.ok(!to(a).some((x) => x.startsWith('[automated, limit]')), 'not before reset+2m');
  h.clock.advance(2_000);
  await h.settle();
  assert.equal(
    to(a).at(-1),
    '[automated, limit] The usage limit stopped your last turn; it has reset now. Continue where you left off; background work started before the limit may have died, check it.',
  );
  assert.equal(pending().length, 0);
});

test('limit: unknown reset schedules nothing and says so', async (t) => {
  const { h, a, hit, pending } = await limitSetup(t);
  await hit(a);
  assert.equal(pending().length, 0);
  assert.match(h.chat.said.at(-1)!.text, /no automatic continue: reset time unknown/);
});

test('limit: an owner message cancels the pending continue', async (t) => {
  const { h, a, hit, pending, to } = await limitSetup(t);
  await hit(a, 600_000);
  assert.equal(pending().length, 1);
  await h.hub.incoming({ threadId: a, text: 'carry on', origin: 'web' });
  await h.settle();
  assert.equal(pending().length, 0);
  h.clock.advance(900_000);
  await h.settle();
  assert.ok(!to(a).some((x) => x.startsWith('[automated, limit]')));
});

test('limit: a paused thread holds the continue', async (t) => {
  const { h, a, hit, to } = await limitSetup(t);
  await h.hub.incoming({ threadId: a, text: '!pause', origin: 'web' });
  await hit(a, 600_000);
  h.clock.advance(800_000);
  await h.settle();
  assert.ok(!to(a).some((x) => x.startsWith('[automated, limit]')), 'not sent while paused');
  const peek = await h.hub.incoming({ threadId: a, text: '!peek', origin: 'discord' });
  assert.ok(peek.kind === 'text' && /\[automated, limit\] The usage limit stopped/.test(peek.text));
});

// ---- hidden from the owner ----
test('agent and limit schedules are hidden from the owner but still fire, tagged, and the agent still lists them', async (t) => {
  const { h, a, b, put, poll, to, file } = await setup(t);
  const count = (id: string) => h.hub.snapshot().sessions.find((s) => s.id === id)!.scheduleCount;
  put({ threadId: a, due: h.clock.now() + 3_600_000, text: 'agent item' });
  await poll();
  assert.equal(count(a), 0, 'agent item is not counted');
  assert.equal(h.chat.statuses.filter((s) => s.threadId === a).at(-1)?.scheduled ?? false, false, 'no title marker');
  assert.equal(file().length, 1, 'schedule.mjs list still shows the agent item');
  assert.equal(h.hub.snapshot().schedules[0]!.origin, 'agent', 'served data stays tagged');
  const none = await h.hub.incoming({ threadId: a, text: '!schedules', origin: 'web' });
  assert.ok(none.kind === 'text' && /Nothing scheduled/.test(none.text), 'not listed');
  // an owner item is counted, marked and listed next to it
  await h.hub.incoming({ threadId: a, text: '!in 2h owner item', origin: 'web' });
  await h.settle();
  assert.equal(count(a), 1);
  assert.equal(h.chat.statuses.filter((s) => s.threadId === a).at(-1)!.scheduled, true);
  const list = await h.hub.incoming({ threadId: a, text: '!schedules', origin: 'web' });
  assert.ok(list.kind === 'schedules' && list.items.length === 1 && list.items[0]!.text === 'owner item');
  assert.equal(count(b), 0);
  // the agent item still fires, tagged in the chat line
  h.clock.advance(3_700_000);
  await h.settle();
  assert.match(to(a).at(-1)!, /^\[scheduled by this thread at .*\] agent item$/);
  assert.ok(
    h.hub.history(a).some((m) => m.role === 'inject' && /^\[agent schedule\] ⏰ #\d+ .*agent item$/.test(m.text)),
  );
});
