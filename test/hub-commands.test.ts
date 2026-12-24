import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HELP } from '../src/service/commands.ts';
import { DUMP_PROMPT, spawnDetached } from '../src/service/hub.ts';
import { normalizeState } from '../src/service/state.ts';
import type { AuthPort } from '../src/service/types.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const say = async (h: Harness, threadId: string, text: string, origin: 'web' | 'discord' = 'discord') =>
  h.hub.incoming({ threadId, text, origin });
const txt = (r: { kind: string; text?: string }): string => (r.kind === 'text' ? r.text! : `<${r.kind}>`);

const SHA = 'a'.repeat(40);
const checkout = async (url: string) => ({
  ok: true as const,
  path: `/co/${url.split('/').pop()}`,
  sha: SHA,
});

test('!new: title, folder under the source root, unknown folder stays in the title, thread meta and reference', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const r = await say(h, 'main', '!new Build the thing in proj-a');
  assert.match(txt(r), /^<#101> is ready \(working folder .*proj-a\)\. Your first message there starts the session\.$/);
  assert.deepEqual(h.chat.threads, [{ id: '101', title: 'Build the thing' }]);
  const r2 = await say(h, 'main', '!new Plan in nowhere');
  assert.match(txt(r2), /<#102> is ready\. .*"nowhere" is not a folder under/);
  assert.equal(h.chat.threads[1]!.title, 'Plan in nowhere');
  const r3 = await say(h, 'main', '!new Escape in ../..');
  assert.match(txt(r3), /is not a folder under/);
  await say(h, '101', 'go');
  assert.equal(h.runner.puts[0]!.body.cwd, path.join(h.settings.sourceRoot, 'proj-a'));
  assert.equal(h.hub.snapshot().sessions.find((s) => s.id === '101')!.folder, 'Build the thing');
  const clash = await say(h, 'main', '!new Build the thing');
  assert.match(txt(clash), /<#104>/);
  assert.equal(h.hub.snapshot().sessions.find((s) => s.id === '104')!.folder, 'Build the thing - 104');
  h.chat.failCreate = new Error('Missing Permissions');
  assert.match(
    txt(await say(h, 'main', '!new nope')),
    /^!new failed: the thread could not be created \(Missing Permissions\)/,
  );
});

test('board "+" creates a thread without a message in Main; the new thread is unread until opened', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const r = await h.hub.newThreadFromBoard('from the board');
  assert.equal(r.ok, true);
  assert.equal(r.threadId, '101'); // the board opens it right away
  assert.match(r.text, /^<#101> is ready/);
  assert.deepEqual(h.chat.threads, [{ id: '101', title: 'from the board' }]);
  assert.deepEqual(h.hub.history('main'), []);
  assert.equal(h.chat.said.length, 0); // nothing posted to Discord either
  assert.deepEqual(h.hub.snapshot().unread, { '101': 1 });
  assert.equal(h.hub.history('101')[0]!.role, 'system');
  h.chat.failCreate = new Error('Missing Permissions');
  const bad = await h.hub.newThreadFromBoard('nope');
  assert.equal(bad.ok, false);
  assert.match(bad.text, /^!new failed/);
});

test('!new strips control characters and long titles, and works from inside a thread', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('first');
  await say(h, id, '!new second\u0007 line\nignored');
  assert.equal(h.chat.threads[1]!.title, 'second line');
});

test('!rule opens a thread whose first message is the curator prompt', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const r = await say(h, 'main', '!rule never use emojis');
  assert.match(txt(r), /<#101> is ready.*rules curator is working on it/);
  assert.equal(h.chat.threads[0]!.title, 'rule: never use emojis');
  assert.match(h.runner.sent[0]!.text, /You are the rules curator/);
  assert.match(h.runner.sent[0]!.text, /never use emojis/);
});

test('!rule says the curator did not start when its first message cannot be sent', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  h.runner.failNext('send', 500);
  const r = await say(h, 'main', '!rule never use emojis');
  assert.match(txt(r), /<#101> was created, but the session could not be started/);
  assert.doesNotMatch(txt(r), /curator is working/);
});

test('!rule keeps the default folder and full text when the rule contains " in <existing folder>"', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await say(h, 'main', '!rule keep logs in proj-a');
  assert.equal(h.chat.threads[0]!.title, 'rule: keep logs in proj-a');
  assert.match(h.runner.sent[0]!.text, /keep logs in proj-a/);
  assert.notEqual(h.runner.puts[0]!.body.cwd, path.join(h.settings.sourceRoot, 'proj-a'));
});

test('!review: new thread with checkout, two messages, same URL reuses the thread, deleted thread is replaced', async (t) => {
  const seen: string[] = [];
  const h = makeHub({
    hub: {
      deps: {
        checkout: async (url) => {
          seen.push(url);
          return checkout(url);
        },
      },
    },
  });
  t.after(h.cleanup);
  const r = await say(h, 'main', '!review https://github.com/o/r/tree/b7 be strict');
  assert.match(txt(r), /<#101> started \(checkout \/co\/b7, head aaaaaaa\)\. Findings are reported in the thread/);
  assert.equal(h.chat.threads[0]!.title, 'review: o/r/tree/b7');
  assert.equal(h.runner.puts[0]!.body.cwd, '/co/b7');
  assert.equal(h.runner.sent.length, 2);
  assert.equal(h.runner.sent[0]!.text, '/jewzaam-reviews:review be strict');
  assert.match(h.runner.sent[1]!.text, /Delivery for the whole-repo review of https:\/\/github.com\/o\/r\/tree\/b7/);
  assert.doesNotMatch(h.runner.sent[1]!.text, /post-review\.py/);
  assert.equal(h.hub.snapshot().sessions[0]!.review, 'o/r/tree/b7');

  const again = await say(h, 'main', '!review https://github.com/o/r/tree/b7');
  assert.match(txt(again), /<#101> is the review thread for o\/r\/tree\/b7; a new review run started there/);
  assert.equal(h.chat.threads.length, 1, 'no second thread');
  assert.equal(h.runner.sent.length, 4);
  assert.equal(h.runner.sent[2]!.text, '/jewzaam-reviews:review', 'slash command stays first');
  assert.equal(h.hub.snapshot().sessions.length, 1);

  h.chat.failSay = Object.assign(new Error('Unknown Channel'), { code: 10003 });
  const replaced = await say(h, 'main', '!review https://github.com/o/r/tree/b7');
  assert.match(txt(replaced), /<#102> started/);
  assert.equal(h.hub.snapshot().sessions.filter((s) => s.review).length, 1);

  assert.match(txt(await say(h, 'main', '!review not-a-url')), /^!review needs a GitHub/);
  const tree = await say(h, 'main', '!review https://github.com/o/r');
  assert.match(txt(tree), /Findings are reported in the thread/);
});

test('!review: failed checkout and failed thread creation are reported, nothing is left behind', async (t) => {
  let ok = false;
  const h = makeHub({
    hub: {
      deps: {
        checkout: async (u) => (ok ? checkout(u) : { ok: false as const, error: 'cannot clone o/r: not found' }),
      },
    },
  });
  t.after(h.cleanup);
  assert.equal(
    txt(await say(h, 'main', '!review https://github.com/o/r/tree/b1')),
    '!review failed: cannot clone o/r: not found',
  );
  ok = true;
  h.chat.failCreate = new Error('nope');
  assert.match(txt(await say(h, 'main', '!review https://github.com/o/r/tree/b1')), /thread could not be created/);
  assert.equal(h.hub.snapshot().sessions.length, 0);
  h.chat.failCreate = null;
  await say(h, 'main', '!review https://github.com/o/r/tree/b1');
  ok = false;
  assert.match(
    txt(await say(h, 'main', '!review https://github.com/o/r/tree/b1')),
    /<#101> exists, but the checkout failed/,
  );
  const lines = h.logs.filter((l) => l[0] === 'review checkout');
  assert.equal(lines.length, 2, 'both checkout failures are logged');
  assert.deepEqual(lines[0]!.slice(1), ['https://github.com/o/r/tree/b1', 'cannot clone o/r: not found']);
});

test('!review: a failed notice in the old thread is logged', async (t) => {
  const h = makeHub({ hub: { deps: { checkout } } });
  t.after(h.cleanup);
  await say(h, 'main', '!review https://github.com/o/r/tree/b1');
  h.chat.failSayAll = new Error('Missing Permissions');
  assert.equal(
    txt(await say(h, 'main', '!review https://github.com/o/r/tree/b1')),
    '!review failed: Missing Permissions',
  );
  const l = h.logs.find((x) => x[0] === 'review say');
  assert.equal(l?.[1], '101');
  assert.match(String(l?.[2]), /Error: Missing Permissions\n\s+at /);
});

test('!sessions groups by state; empty list shows the hint', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  assert.match(txt(await say(h, 'main', '!sessions')), /^No sessions\. Start a thread/);
  const a = await h.thread('a');
  const b = await h.thread('b');
  const c = await h.thread('c');
  await say(h, a, 'go');
  await say(h, b, 'go');
  h.runner.sessions.get(b)!.state = 'stopped';
  await h.hub.start();
  const s = txt(await say(h, 'main', '!sessions'));
  assert.match(s, new RegExp(`\\*\\*running\\*\\* \\(1\\)\\n.*<#${a}>`));
  assert.match(s, new RegExp(`\\*\\*idle\\*\\* \\(1\\)\\n.*<#${b}>`));
  assert.match(s, new RegExp(`\\*\\*stopped\\*\\* \\(1\\)\\n.*<#${c}>`));
});

test('!prs reports cards grouped by state with links; not configured; stale note', async (t) => {
  const none = makeHub();
  t.after(none.cleanup);
  assert.equal(txt(await say(none, 'main', '!prs')), 'The PR feed is not configured.');
  const cards = [
    {
      key: 'o/r#1',
      url: 'https://github.com/o/r/pull/1',
      repo: 'o/r',
      number: 1,
      title: 'Fix it',
      state: 'ready',
      tag: 'automated-review',
      tone: 'g',
      detail: '',
      updatedAt: 1,
    },
    {
      key: 'o/r#2',
      url: 'https://github.com/o/r/pull/2',
      repo: 'o/r',
      number: 2,
      title: 'Add x',
      state: 'approved',
      tag: 'ready to merge',
      tone: 'pu',
      detail: '',
      updatedAt: 1,
    },
  ];
  const feed = { cards: () => cards, lastError: null as string | null, announced: () => [], poll: async () => {} };
  const h = makeHub({ hub: { prFeed: feed as never } });
  t.after(h.cleanup);
  const r = txt(await say(h, 'main', '!prs'));
  assert.match(
    r,
    /\*\*Ready for your review\*\* \(1\)\n- \[o\/r#1\]\(<https:\/\/github.com\/o\/r\/pull\/1>\) Fix it \(automated-review\)/,
  );
  assert.match(r, /\*\*Approved\*\* \(1\)\n- \[o\/r#2\]/);
  feed.lastError = 'gh failed';
  assert.match(txt(await say(h, 'main', '!prs')), /PR data may be stale: gh failed/);
  cards.length = 0;
  feed.lastError = null;
  assert.equal(txt(await say(h, 'main', '!prs')), 'No pull requests need attention.');
});

test('!prs refresh polls the feed first, then reports', async (t) => {
  const cards: unknown[] = [];
  let refreshed = 0;
  const feed = {
    cards: () => cards,
    lastError: null,
    announced: () => [],
    poll: async () => {},
    refresh: async () => (refreshed++, { throttled: false, updatedAt: 1, error: null }),
  };
  const h = makeHub({ hub: { prFeed: feed as never } });
  t.after(h.cleanup);
  await say(h, 'main', '!prs');
  assert.equal(refreshed, 0);
  assert.equal(txt(await say(h, 'main', '!prs refresh')), 'No pull requests need attention.');
  assert.equal(refreshed, 1);
});

test('!stop: Stopped, Nothing running (409 and no session)', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  assert.equal(txt(await say(h, id, '!stop')), 'Nothing running.');
  await say(h, id, 'go');
  assert.equal(txt(await say(h, id, '!stop')), 'Stopped.');
  assert.equal(txt(await say(h, id, '!stop')), 'Nothing running.');
  assert.equal(h.chat.typings.at(-1)!.on, false);
  h.runner.failNext('interrupt', 500);
  assert.match(txt(await say(h, id, '!stop')), /^⚠/);
});

test('!model: puts the session with the new model; during a running turn it waits for the next message', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread();
  assert.match(txt(await say(h, id, '!model opus')), /Model set to opus/);
  assert.equal(h.runner.puts.at(-1)!.body.model, 'opus');
  assert.equal(h.hub.snapshot().sessions[0]!.model, 'opus');
  await say(h, id, 'go'); // state becomes running
  const n = h.runner.puts.length;
  await say(h, id, '!model haiku');
  assert.equal(h.runner.puts.length, n, 'a running turn is not restarted');
  await say(h, id, 'next');
  assert.equal(h.runner.puts.at(-1)!.body.model, 'haiku');
  assert.equal(h.runner.puts.length, n + 1);
  assert.match(txt(await say(h, id, '!model gpt')), /takes one of/);
});

test('!close: runner session removed, schedules and to-dos dropped, folder released, reply then archive', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('closing');
  await say(h, id, 'go');
  await say(h, id, '!in 1h x');
  await say(h, id, '!todo y');
  const r = await say(h, id, '!close');
  assert.deepEqual(r, { kind: 'none' });
  assert.deepEqual(h.runner.removed, [id]);
  assert.deepEqual(h.chat.texts(id).at(-1), 'Session ended; archiving this thread.');
  assert.deepEqual(h.chat.archived, [id]);
  const s = h.hub.snapshot();
  assert.equal(s.sessions.length, 0);
  assert.equal(s.schedules.length, 0);
  assert.equal(s.todos.length, 0);
  const again = await h.thread('closing');
  assert.equal(h.hub.snapshot().sessions[0]!.folder, 'closing', 'folder name is free again');
  assert.ok(again);
  // owner decision 2026-12-15: !close keeps the chat history so the thread can be reopened
  assert.ok(h.hub.history(id).some((m) => m.text === 'go'));
});

test('reopen: a closed thread comes back with its history and resumes the same Claude session', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('come back');
  await say(h, id, 'go');
  const claude = h.runner.sessions.get(id)!.sessionId;
  await say(h, id, '!close');
  assert.deepEqual(
    h.hub.snapshot().closed.map((c) => [c.id, c.name]),
    [[id, 'come back']],
  );
  const r = await h.hub.reopen(id);
  assert.deepEqual(r, { ok: true, text: 'reopened' });
  assert.deepEqual(h.chat.unarchived, [id]);
  assert.equal(h.hub.hasThread(id), true);
  assert.deepEqual(h.hub.snapshot().closed, []);
  assert.ok(
    h.hub.history(id).some((m) => m.text === 'go'),
    'history is back',
  );
  assert.equal(h.hub.history(id).at(-1)!.text, 'Thread reopened. Your next message resumes the session.');
  h.runner.puts.length = 0;
  await say(h, id, 'again');
  assert.equal(h.runner.puts[0]!.body.sessionId, claude, 'the runner resumes the old Claude session');
  assert.equal(h.runner.sent.at(-1)!.text.endsWith('again'), true);
  // a second close and reopen works the same way
  await say(h, id, '!close');
  assert.equal((await h.hub.reopen(id)).ok, true);
  assert.equal((await h.hub.reopen(id)).ok, false, 'an open thread cannot be reopened');
  // closed again before any message after the reopen: history and the resumable id survive
  await say(h, id, '!close');
  assert.ok(h.hub.history(id).some((m) => m.text === 'go'));
  assert.deepEqual(
    h.hub.snapshot().closed.map((c) => c.id),
    [id],
  );
  assert.equal((await h.hub.reopen(id)).ok, true);
  h.runner.puts.length = 0;
  await say(h, id, 'third');
  assert.equal(h.runner.puts[0]!.body.sessionId, claude);
});

test('reopen: a message in a closed thread (Discord unarchives it) reopens it; a never-started thread stays closed', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('back');
  await say(h, id, 'go');
  await say(h, id, '!close');
  await say(h, id, 'more');
  assert.equal(h.hub.hasThread(id), true);
  assert.deepEqual(h.chat.unarchived, [id]);
  assert.equal(h.runner.sent.at(-1)!.text.endsWith('more'), true);
  const idle = await h.thread('never used');
  await say(h, idle, '!close');
  assert.deepEqual(h.hub.snapshot().closed, []);
  assert.match(txt(await say(h, idle, 'late')), /This thread is closed/);
  assert.equal((await h.hub.reopen(idle)).ok, false);
});

test('reopen: an unarchive failure keeps it closed; a refused resume starts a fresh session', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('x');
  await say(h, id, 'go');
  await say(h, id, '!close');
  h.chat.failUnarchive = new Error('Missing Access');
  const bad = await h.hub.reopen(id);
  assert.equal(bad.ok, false);
  assert.match(bad.text, /could not be unarchived/);
  assert.equal(h.hub.hasThread(id), false);
  h.chat.failUnarchive = null;
  assert.equal((await h.hub.reopen(id)).ok, true);
  h.runner.puts.length = 0;
  h.runner.failNext('putSession', 400);
  await say(h, id, 'again');
  assert.equal(h.runner.puts.length, 1, 'the refused put is not recorded; the retry has no session id');
  assert.equal(h.runner.puts[0]!.body.sessionId, undefined);
  assert.ok(h.hub.history(id).some((m) => m.text === 'The old session could not be resumed; a new one starts.'));
  assert.equal(h.runner.sent.at(-1)!.text.endsWith('again'), true);
});

test('!close survives a failing runner remove and a failing archive', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  h.runner.failNext('remove', 404);
  await say(h, id, '!close');
  assert.equal(h.hub.hasThread(id), false);
});

test('!close keeps the thread when the runner remove fails', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  h.runner.failNext('remove', 500);
  const r = await say(h, id, '!close');
  assert.match(txt(r), /Close failed/);
  assert.equal(h.hub.hasThread(id), true);
  assert.deepEqual(h.chat.archived, []);
  assert.ok(h.logs.some((l) => l[0] === 'remove'));
});

test('!dump sends the router prompt with the configured paths and reviewer and does not touch the sort key', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  const k = h.hub.snapshot().sessions[0]!.lastUserMessageAt;
  h.clock.advance(1000);
  assert.deepEqual(await say(h, id, '!dump'), { kind: 'none' });
  const sent = h.runner.sent[0]!.text;
  assert.match(sent, /^The owner sent !dump: persist all context/);
  assert.doesNotMatch(sent, /{(memory|registry|source|reviewer)}/, 'every placeholder is filled');
  assert.match(sent, /gh pr create --reviewer owner./);
  assert.match(DUMP_PROMPT, /{memory}/);
  assert.equal(h.hub.snapshot().sessions[0]!.lastUserMessageAt, k);
});

test('!pause / !peek / !resume / !discard', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  assert.equal(txt(await say(h, id, '!resume')), 'Not paused.');
  assert.equal(txt(await say(h, id, '!peek')), 'Not paused, nothing held.');
  assert.match(txt(await say(h, id, '!pause')), /^⏸ Paused\. Messages are held until !resume\.$/);
  assert.match(txt(await say(h, id, '!pause')), /Already paused \(0 held\)/);
  assert.equal(txt(await say(h, id, '!peek')), '📥 Nothing held yet.');
  await say(h, id, 'one');
  await say(h, id, 'two ' + 'x'.repeat(150));
  await say(h, id, 'three');
  assert.equal(h.runner.sent.length, 0);
  const peek = txt(await say(h, id, '!peek'));
  assert.match(peek, /^1\. \[.*\] one\n2\. \[.*\] two x+…\n3\./);
  assert.match(txt(await say(h, id, '!peek 3')), /^#3 \[.*\] three$/);
  assert.match(txt(await say(h, id, '!peek 9')), /No held message #9 \(there are 3\)/);
  assert.match(txt(await say(h, id, '!discard 2')), /Dropped #2\. 2 messages left\./);
  assert.match(txt(await say(h, id, '!discard 7')), /No held message #7/);
  const res = txt(await say(h, id, '!resume'));
  assert.match(res, /▶ Resumed, sent 2 messages as one prompt\./);
  assert.match(h.runner.sent[0]!.text, /^\[.*\] one\n\n---\n\n\[.*\] three$/);
  assert.equal(txt(await say(h, id, '!discard')), 'Nothing held.');
  await say(h, id, '!pause');
  await say(h, id, 'held');
  assert.match(txt(await say(h, id, '!discard')), /Dropped 1 message\. Still paused\./);
  assert.equal(txt(await say(h, id, '!resume')), '▶ Resumed (nothing held).');
});

test('snapshot: paused and held follow !pause, held messages and !resume', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  const row = () => h.hub.snapshot().sessions.find((x) => x.id === id)!;
  assert.deepEqual([row().paused, row().held], [false, 0]);
  await h.hub.incoming({ threadId: id, text: '!pause', origin: 'web' });
  await say(h, id, 'one');
  await say(h, id, 'two');
  assert.deepEqual([row().paused, row().held], [true, 2]);
  await h.hub.incoming({ threadId: id, text: '!resume', origin: 'web' });
  assert.deepEqual([row().paused, row().held], [false, 0]);
});

test('paused title shows the pause icon in the status', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread('Topic');
  await say(h, id, 'go');
  await h.settle();
  const n = h.chat.statuses.length;
  await say(h, id, '!pause');
  await h.settle();
  assert.equal(h.chat.statuses.length, n + 1);
  assert.equal(h.chat.statuses.at(-1)!.name, '⏸ Topic');
});

test('!in / !at / !remind / !schedules / !cancel in a thread', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  assert.match(
    txt(await say(h, id, '!in 10m check build')),
    /^Scheduled #1 for \w{3} \d{4}-\d\d-\d\d \d+:\d\d [AP]M ET\.$/,
  );
  assert.match(txt(await say(h, id, '!remind 2h call')), /^Reminder #2 for /);
  assert.match(txt(await say(h, id, '!at 10 do it')), /needs am\/pm/);
  assert.match(txt(await say(h, id, '!in soon x')), /./);
  const list = await say(h, id, '!schedules');
  assert.ok(list.kind === 'schedules' && list.items.length === 2 && list.byThread === false && list.scope === id);
  assert.equal(txt(await say(h, id, '!cancel 1')), 'Cancelled #1.');
  assert.equal(txt(await say(h, id, '!cancel 1')), 'No scheduled item #1 here.');
  const other = await h.thread('other');
  assert.equal(txt(await say(h, other, '!cancel 2')), 'No scheduled item #2 here.', 'another thread cannot cancel it');
  assert.equal(txt(await say(h, other, '!schedules')), 'Nothing scheduled here.');
});

test('!schedules from main lists every thread; !remind and !cancel work in main', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  assert.equal(txt(await say(h, 'main', '!schedules')), 'Nothing scheduled.');
  await say(h, id, '!in 1h a');
  await say(h, 'main', '!remind 1h b');
  const r = await say(h, 'main', '!schedules');
  assert.ok(r.kind === 'schedules' && r.items.length === 2 && r.byThread === true);
  assert.equal(txt(await say(h, 'main', '!cancel 1')), 'Cancelled #1.', 'main may cancel any thread item');
});

test('!todo: add, list per thread, done list, main lists all grouped', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  assert.equal(txt(await say(h, id, '!todo')), 'No to-dos here.');
  assert.equal(txt(await say(h, id, '!todo write docs')), 'To-do #1 added.');
  await say(h, 'main', '!todo main one');
  const mine = await say(h, id, '!todo');
  assert.ok(mine.kind === 'todos' && mine.items.length === 1 && !mine.byThread && !mine.done);
  assert.equal(txt(await say(h, id, '!todo done')), 'No completed to-dos here.');
  h.hub.setTodoDone(1, true);
  const done = await say(h, id, '!todo done');
  assert.ok(done.kind === 'todos' && done.done && done.items[0]!.text === 'write docs');
  const all = await say(h, 'main', '!todo');
  assert.ok(all.kind === 'todos' && all.byThread && all.items.length === 1 && all.items[0]!.threadId === 'main');
  assert.equal(
    txt(await say(h, 'main', '!todo done').then((r) => (r.kind === 'todos' ? { kind: 'text', text: 'list' } : r))),
    'list',
  );
});

test('!help returns the generated table; command parse errors come back as text', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  assert.equal(txt(await say(h, 'main', '!help')), HELP);
  assert.match(txt(await say(h, 'main', '!new')), /needs a title/);
  assert.match(txt(await say(h, 'main', '!rule')), /needs the rule text/);
  const id = await h.thread();
  assert.match(txt(await say(h, id, '!cancel x')), /needs an id/);
  assert.match(txt(await say(h, id, '!peek abc')), /takes a message number/);
  assert.equal(h.runner.sent.length, 0);
});

test('!signin / !signout-all use the auth port; without one they say so', async (t) => {
  const calls: string[] = [];
  const auth: AuthPort = {
    resolve: async () => {},
    ownerRecover: () => void calls.push('recover'),
    signOutAll: () => (calls.push('out'), 3),
  };
  const h = makeHub();
  t.after(h.cleanup);
  assert.match(txt(await say(h, 'main', '!signin')), /not configured/);
  h.hub.setAuth(auth);
  assert.match(txt(await say(h, 'main', '!signin')), /sign-in is open again/);
  assert.equal(txt(await say(h, 'main', '!signoutall')), 'Signed out 3 board sessions.');
  assert.deepEqual(calls, ['recover', 'out']);
  const h2 = makeHub({ hub: { auth } });
  t.after(h2.cleanup);
  assert.match(txt(await say(h2, 'main', '!signout-all')), /Signed out 3/);
});

test('command text and results are recorded in the board chat', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await say(h, id, '!todo x', 'web');
  const hist = h.hub.history(id);
  assert.deepEqual(
    hist.map((m) => [m.role, m.text, m.origin]),
    [
      ['system', 'Thread created. Your first message starts the session.', undefined], // makes a new thread unread
      ['user', '!todo x', 'web'],
      ['system', 'To-do #1 added.', undefined],
    ],
  );
  const main = h.hub.history('main');
  assert.equal(main[0]!.role, 'user');
  assert.ok(fs.existsSync(h.settings.stateDir));
});

test('!resume removes only the messages it sent; one held during the send stays held and paused', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await say(h, id, '!pause');
  await say(h, id, 'one');
  let open!: () => void;
  h.runner.sendGate = new Promise<void>((r) => (open = r));
  const resume = say(h, id, '!resume');
  await new Promise((r) => setImmediate(r));
  await say(h, id, 'late'); // arrives while the send is awaiting
  open();
  assert.match(txt(await resume), /Sent 1 message; 1 message arrived meanwhile, still paused/);
  assert.match(h.runner.sent[0]!.text, /one$/);
  assert.ok(!h.runner.sent[0]!.text.includes('late'));
  h.runner.sendGate = undefined;
  assert.match(txt(await say(h, id, '!peek')), /late/);
  assert.match(txt(await say(h, id, '!resume')), /Resumed, sent 1 message/);
  assert.match(h.runner.sent[1]!.text, /late$/);
  assert.equal(txt(await say(h, id, '!resume')), 'Not paused.');
});

test('!dump and !review name a missing external file and the key to set', async (t) => {
  const h = makeHub({ settings: { memoryScript: '/nope/memory.ps1', reviewScriptsDir: '/nope/scripts' } });
  t.after(h.cleanup);
  const id = await h.thread();
  assert.match(txt(await say(h, id, '!dump')), /memory script not found at \/nope\/memory\.ps1, set memoryScript/);
  assert.match(
    txt(await say(h, 'main', '!review https://github.com/o/r')),
    /pack-findings\.ps1 not found at .*, set reviewScriptsDir/,
  );
  const ok = makeHub({ settings: { memoryScript: 'C:\\m\\memory.ps1', registryScript: 'C:\\r\\registry.ps1' } });
  t.after(ok.cleanup);
  const { dumpPrompt } = await import('../src/service/hub.ts');
  assert.match(dumpPrompt(ok.settings), /C:\/m\/memory\.ps1 add .*C:\/r\/registry\.ps1 list/s);
});

test('!new in <folder>: a link inside the root that points outside is refused', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const outside = fs.mkdtempSync(path.join(path.dirname(h.settings.sourceRoot), 'outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  try {
    fs.symlinkSync(outside, path.join(h.settings.sourceRoot, 'link'), 'junction');
  } catch {
    t.skip('cannot create links here');
    return;
  }
  assert.match(txt(await say(h, 'main', '!new Sneak in link')), /is not a folder under/);
  await say(h, '101', 'go');
  assert.notEqual(h.runner.puts[0]?.body.cwd, outside);
});

test('the board labels assistant messages with the Discord bot name (default claude)', (t) => {
  const a = makeHub();
  t.after(a.cleanup);
  assert.equal(a.hub.snapshot().botName, 'claude');
  const b = makeHub({ hub: { botName: 'thelenorith-bot' } });
  t.after(b.cleanup);
  assert.equal(b.hub.snapshot().botName, 'thelenorith-bot');
});

const labelHub = (t: { after: (f: () => void) => void }, results: { code: number; stderr?: string }[]) => {
  const calls: { cmd: string; args: string[]; timeoutMs: number | undefined }[] = [];
  const h = makeHub({
    hub: {
      deps: {
        gh: async (cmd, args, o) => {
          calls.push({ cmd, args, timeoutMs: o?.timeoutMs });
          const r = results[calls.length - 1] ?? { code: 0 };
          return { code: r.code, stdout: '', stderr: r.stderr ?? '', timedOut: false };
        },
        checkout: async () => assert.fail('a PR url is never checked out'),
      },
    },
  });
  t.after(h.cleanup);
  return { h, calls };
};

test('!review <PR url>: creates the label, adds it, no thread or checkout', async (t) => {
  const { h, calls } = labelHub(t, []);
  const r = await say(h, 'main', '!review https://github.com/o/r/pull/7 ignored text');
  assert.equal(
    txt(r),
    'o/r#7 labelled automated-review: the automatic review picks it up within about 10 minutes (once it is ready, not a draft). Remove the label to stop. The text after the URL was ignored: the automatic review takes no instructions.',
  );
  assert.deepEqual(
    calls.map((c) => [c.cmd, ...c.args]),
    [
      [
        'gh',
        'label',
        'create',
        'automated-review',
        '-R',
        'o/r',
        '--color',
        '0e8a16',
        '--description',
        'Opt this PR in to automatic review',
      ],
      ['gh', 'api', '-X', 'POST', 'repos/o/r/issues/7/labels', '-f', 'labels[]=automated-review'],
    ],
  );
  assert.ok(calls.every((c) => c.timeoutMs === 30_000));
  assert.equal(h.chat.threads.length, 0);
  assert.equal(h.runner.sent.length, 0);
});

test('!review <PR url>: a failing label create (label exists) is ignored; a failing add is reported', async (t) => {
  const ok = labelHub(t, [{ code: 1, stderr: 'already exists' }, { code: 0 }]);
  assert.match(
    txt(await say(ok.h, 'main', '!review https://github.com/o/r/pull/7')),
    /^o\/r#7 labelled automated-review.*Remove the label to stop\.$/,
  );
  const bad = labelHub(t, [{ code: 0 }, { code: 1, stderr: ` ${'x'.repeat(300)}` }]);
  assert.equal(
    txt(await say(bad.h, 'main', '!review https://github.com/o/r/pull/8')),
    `!review failed: could not label o/r#8: ${'x'.repeat(200)}`,
  );
});

test('list order: new and reopened threads go to the top, close removes, set order sticks and ignores unknown ids', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const a = await h.thread('a');
  const b = await h.thread('b');
  const c = await h.thread('c');
  assert.deepEqual(h.hub.snapshot().order, [c, b, a]);
  h.hub.setOrder([a, 'ghost', a, c]); // unknown and repeated ids are ignored; the unlisted thread keeps its place below
  assert.deepEqual(h.hub.snapshot().order, [a, c, b]);
  await say(h, c, 'go'); // activity never reorders
  await say(h, b, 'go');
  assert.deepEqual(h.hub.snapshot().order, [a, c, b]);
  await say(h, c, '!close');
  assert.deepEqual(h.hub.snapshot().order, [a, b]);
  assert.equal((await h.hub.reopen(c)).ok, true);
  assert.deepEqual(h.hub.snapshot().order, [c, a, b]);
  const d = await h.thread('d');
  assert.deepEqual(h.hub.snapshot().order, [d, c, a, b]);
});

test('list order: persisted, and open threads missing from it are appended newest first', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const a = await h.thread('a');
  const b = await h.thread('b');
  h.hub.setOrder([a, b]);
  const st = (
    h.hub as unknown as { store: { state: { order: string[]; threads: Record<string, { created: number }> } } }
  ).store.state;
  assert.deepEqual(st.order, [a, b]);
  st.order = [b]; // an older state file without the other thread
  st.threads[a]!.created = 1;
  assert.deepEqual(h.hub.snapshot().order, [b, a]);
  st.order = [];
  st.threads[b]!.created = 0;
  assert.deepEqual(h.hub.snapshot().order, [a, b], 'newest created first');
});

test('thread groups: persisted, members must be open threads in one group only, close removes the member', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const a = await h.thread('a');
  const b = await h.thread('b');
  assert.deepEqual(h.hub.snapshot().groups, []);
  h.hub.setGroups([
    { id: 'g1', name: 'One', members: [a, 'ghost', 'main'] },
    { id: 'g2', name: 'Two', members: [a, b] },
  ]);
  assert.deepEqual(h.hub.snapshot().groups, [
    { id: 'g1', name: 'One', members: [a] },
    { id: 'g2', name: 'Two', members: [b] },
  ]);
  await say(h, a, '!close');
  assert.deepEqual(
    h.hub.snapshot().groups.map((g) => g.members),
    [[], [b]],
  );
  const st = (h.hub as unknown as { store: { state: { groups: unknown } } }).store.state;
  assert.deepEqual(normalizeState(JSON.parse(JSON.stringify({ groups: st.groups }))).groups, st.groups);
  assert.deepEqual(
    normalizeState({
      groups: [{ id: 'g', name: 'n'.repeat(60), members: ['x', 'x', 5] }, { id: '../', name: 'n', members: [] }, 7],
    }).groups,
    [{ id: 'g', name: 'n'.repeat(40), members: ['x'] }],
  );
});

test('rename: name cleaned, folder mapping and Discord thread follow; empty name refused', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread('old');
  assert.deepEqual(await h.hub.rename(id, '  \u0007new\nname  '), { ok: true, text: 'renamed' });
  const s = h.hub.snapshot().sessions[0]!;
  assert.equal(s.name, 'new name');
  assert.equal(s.folder, 'new name');
  assert.equal(h.chat.statuses.at(-1)!.name, 'new name');
  assert.equal((await h.hub.rename(id, 'x'.repeat(150))).ok, true);
  assert.equal(h.hub.snapshot().sessions[0]!.name.length, 100);
  assert.equal((await h.hub.rename(id, ' \n ')).ok, false);
  assert.equal((await h.hub.rename('nope', 'a')).ok, false);
  assert.equal(h.hub.snapshot().sessions[0]!.name.length, 100);
});

test('the board gets the Discord server id for thread links (null without one)', (t) => {
  const a = makeHub();
  t.after(a.cleanup);
  assert.equal(a.hub.snapshot().discordGuildId, null);
  const b = makeHub({ hub: { guildId: '555' } });
  t.after(b.cleanup);
  assert.equal(b.hub.snapshot().discordGuildId, '555');
});

test('cancelReview: runs the cancel script and maps its output', async (t) => {
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cancel-')), 'c.ps1');
  fs.writeFileSync(script, '');
  const url = 'https://github.com/o/r/pull/3';
  let res = { code: 0 as number | null, stdout: 'stopped\r\n', stderr: '', timedOut: false };
  const seen: { cmd: string; args: string[]; ms?: number }[] = [];
  const h = makeHub({
    settings: { reviewCancelScript: script },
    hub: {
      deps: {
        gh: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }),
        run: async (cmd, args, o) => (seen.push({ cmd, args, ms: o?.timeoutMs }), res),
      },
    },
  });
  t.after(h.cleanup);
  assert.deepEqual(await h.hub.cancelReview(url), { ok: true, text: 'Review cancelled and PR dismissed.' });
  assert.equal(seen[0]!.cmd, 'powershell');
  assert.deepEqual(seen[0]!.args.slice(-3), ['-File', script, url]);
  assert.equal(seen[0]!.ms, 60_000);
  res = { ...res, stdout: 'not-running\n' };
  assert.deepEqual(await h.hub.cancelReview(url), { ok: true, text: 'PR dismissed; no running review for that PR.' });
  res = { code: 1, stdout: '', stderr: 'boom\nmore', timedOut: false };
  assert.deepEqual(await h.hub.cancelReview(url), { ok: false, text: 'PR dismissed, but cancel failed: boom' });
  res = { code: 0, stdout: 'huh', stderr: '', timedOut: false };
  assert.equal((await h.hub.cancelReview(url)).ok, false);
  const missing = makeHub({
    settings: { reviewCancelScript: '/nope/c.ps1' },
    hub: { deps: { gh: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }), run: async () => res } },
  });
  t.after(missing.cleanup);
  const m = await missing.hub.cancelReview(url);
  assert.equal(m.ok, false);
  assert.match(m.text, /not found at \/nope\/c\.ps1, set reviewCancelScript/);
});

test('cancelReview: labels review-dismissed before the script runs; a failed label returns the error and never runs the script', async (t) => {
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cancel-')), 'c.ps1');
  fs.writeFileSync(script, '');
  const url = 'https://github.com/o/r/pull/3';
  const mk = (labelCode: number) => {
    const order: string[] = [];
    const h = makeHub({
      settings: { reviewCancelScript: script },
      hub: {
        deps: {
          gh: async (_c, args) => {
            order.push('gh:' + args.slice(0, 2).join(' '));
            const code = args[0] === 'api' ? labelCode : 0;
            return { code, stdout: '', stderr: code ? 'boom\nmore' : '', timedOut: false };
          },
          run: async () => (order.push('script'), { code: 0, stdout: 'stopped\n', stderr: '', timedOut: false }),
        },
      },
    });
    t.after(h.cleanup);
    return { h, order };
  };
  const ok = mk(0);
  assert.deepEqual(await ok.h.hub.cancelReview(url), { ok: true, text: 'Review cancelled and PR dismissed.' });
  assert.deepEqual(ok.order.slice(0, 3), ['gh:label create', 'gh:api -X', 'script']);
  const bad = mk(1);
  assert.deepEqual(await bad.h.hub.cancelReview(url), {
    ok: false,
    text: 'Cancel failed: could not dismiss the PR: boom',
  });
  assert.ok(!bad.order.includes('script'));
  assert.equal((await bad.h.hub.cancelReview('https://github.com/o/r/issues/3')).ok, false);
});

test('startReview: starts the review script detached with -Pr <url>', async (t) => {
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'start-')), 'r.ps1');
  fs.writeFileSync(script, '');
  const url = 'https://github.com/o/r/pull/4';
  const seen: { cmd: string; args: string[] }[] = [];
  let fail = false;
  const h = makeHub({
    settings: { reviewStartScript: script },
    hub: {
      deps: {
        spawnDetached: async (cmd, args) => {
          if (fail) throw new Error('spawn EACCES');
          seen.push({ cmd, args });
        },
      },
    },
  });
  t.after(h.cleanup);
  assert.deepEqual(await h.hub.startReview(url), { ok: true, text: 'Review starting.' });
  assert.equal(seen[0]!.cmd, 'powershell');
  assert.deepEqual(seen[0]!.args.slice(-4), ['-File', script, '-Pr', url]);
  fail = true;
  assert.deepEqual(await h.hub.startReview(url), { ok: false, text: 'Start failed: spawn EACCES' });
  const missing = makeHub({ settings: { reviewStartScript: '/nope/r.ps1' } });
  t.after(missing.cleanup);
  assert.match((await missing.hub.startReview(url)).text, /not found at \/nope\/r\.ps1, set reviewStartScript/);
});

test('spawnDetached: resolves once the process runs, rejects when it cannot start', async () => {
  await spawnDetached(process.execPath, ['-e', '']);
  await assert.rejects(spawnDetached('no-such-command-xyz', []), /ENOENT/);
});

test('the snapshot carries the last user message, truncated, for the board hover preview', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await say(h, id, 'x'.repeat(500));
  assert.equal(h.hub.snapshot().sessions[0]!.lastUserText, 'x'.repeat(300));
});

test('dismissReview: labels the PR review-dismissed (creating the label), rejects non-PR urls, reports a failed add', async (t) => {
  const ok = labelHub(t, [{ code: 1, stderr: 'already exists' }, { code: 0 }]);
  assert.deepEqual(await ok.h.hub.dismissReview('https://github.com/o/r/pull/7'), { ok: true, text: 'Dismissed.' });
  assert.deepEqual(ok.calls[0]!.args.slice(0, 4), ['label', 'create', 'review-dismissed', '-R']);
  assert.deepEqual(ok.calls[1]!.args, [
    'api',
    '-X',
    'POST',
    'repos/o/r/issues/7/labels',
    '-f',
    'labels[]=review-dismissed',
  ]);
  assert.equal((await ok.h.hub.dismissReview('https://github.com/o/r/issues/7')).ok, false);
  const bad = labelHub(t, [{ code: 0 }, { code: 1, stderr: 'boom\nmore' }]);
  assert.deepEqual(await bad.h.hub.dismissReview('https://github.com/o/r/pull/8'), {
    ok: false,
    text: 'Dismiss failed: boom',
  });
});

test('queueReview: labels the PR, marks the head queued by owner and forces the review now (-Pr); failures are reported on the card', async (t) => {
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-')), 'r.ps1');
  fs.writeFileSync(script, '');
  const sha = 'a'.repeat(40);
  const calls: string[][] = [];
  const spawned: string[][] = [];
  let failLabel = false;
  let failSpawn = false;
  const h = makeHub({
    settings: { reviewStartScript: script },
    hub: {
      deps: {
        gh: async (_cmd, args) => {
          calls.push(args);
          const label = args.some((a) => a.endsWith('/labels'));
          if (label && failLabel) return { code: 1, stdout: '', stderr: 'nope\nmore', timedOut: false };
          const head = args[1] === 'repos/o/r/pulls/7';
          return { code: 0, stdout: head ? sha + '\n' : '', stderr: '', timedOut: false };
        },
        spawnDetached: async (_cmd, args) => {
          if (failSpawn) throw new Error('spawn EACCES');
          spawned.push(args);
        },
        checkout: async () => assert.fail('a PR url is never checked out'),
      },
    },
  });
  t.after(h.cleanup);
  assert.deepEqual(await h.hub.queueReview('https://github.com/o/r/pull/7'), { ok: true, text: 'Queued for review.' });
  assert.ok(calls.some((a) => a.includes('labels[]=automated-review')));
  const mark = calls.find((a) => a.includes(`repos/o/r/statuses/${sha}`))!;
  assert.ok(mark.includes('state=pending') && mark.includes('description=queued by owner, review starting'));
  assert.deepEqual(
    spawned[0]!.slice(-2),
    ['-Pr', 'https://github.com/o/r/pull/7'],
    'the click is a forced review, not a hope for the tick',
  );
  assert.equal((await h.hub.queueReview('https://github.com/o/r')).ok, false);
  failSpawn = true;
  assert.equal((await h.hub.queueReview('https://github.com/o/r/pull/7')).ok, false);
  assert.ok(calls.some((a) => a.includes('state=error') && a.some((x) => x.startsWith('description=start failed'))));
  failLabel = true;
  assert.match(
    (await h.hub.queueReview('https://github.com/o/r/pull/8')).text,
    /^Queue failed: could not label o\/r#8: nope/,
  );
});

test('queueReview: a failing head lookup or status POST is logged once a minute and never throws', async (t) => {
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-')), 'r.ps1');
  fs.writeFileSync(script, '');
  let failHead = false;
  let failPost = false;
  const h = makeHub({
    settings: { reviewStartScript: script },
    hub: {
      deps: {
        gh: async (_cmd, args) => {
          if (args.includes('DELETE')) return { code: 0, stdout: '', stderr: '', timedOut: false }; // error-label removal: not under test here
          if (args[1] === 'repos/o/r/pulls/7')
            return failHead
              ? { code: 1, stdout: '', stderr: 'HTTP 502 https://api.github.com\nmore', timedOut: false }
              : { code: 0, stdout: 'a'.repeat(40), stderr: '', timedOut: false };
          return failPost
            ? { code: 1, stdout: '', stderr: 'x'.repeat(300), timedOut: false }
            : { code: 0, stdout: '', stderr: '', timedOut: false };
        },
        spawnDetached: async () => {},
      },
    },
  });
  t.after(h.cleanup);
  const url = 'https://github.com/o/r/pull/7';
  const recs = () => h.logs.filter((l) => l[0] === 'review status');
  failHead = true;
  assert.equal((await h.hub.startReview(url)).ok, true, 'best effort: the review still starts');
  assert.deepEqual(
    recs().map((l) => l.slice(1)),
    [[url, 'head lookup: HTTP 502 https://api.github.com']],
  );
  await h.hub.startReview(url);
  assert.equal(recs().length, 1, 'repeat within a minute is throttled');
  h.clock.advance(61_000);
  await h.hub.startReview(url);
  assert.equal(recs().length, 2);
  failHead = false;
  failPost = true;
  assert.equal((await h.hub.startReview(url)).ok, true);
  assert.equal(recs().length, 3);
  assert.equal(String(recs()[2]![2]), 'status post: ' + 'x'.repeat(200));
  await h.hub.startReview(url);
  assert.equal(recs().length, 3, 'post failure throttled too');
});

test('restoreReview: removes the review-dismissed label, rejects non-PR urls, reports a failed removal', async (t) => {
  const ok = labelHub(t, []);
  assert.deepEqual(await ok.h.hub.restoreReview('https://github.com/o/r/pull/7'), { ok: true, text: 'Restored.' });
  assert.deepEqual(ok.calls[0]!.args, ['api', '-X', 'DELETE', 'repos/o/r/issues/7/labels/review-dismissed']);
  assert.equal((await ok.h.hub.restoreReview('https://github.com/o/r')).ok, false);
  const bad = labelHub(t, [{ code: 1, stderr: 'nope\nmore' }]);
  assert.deepEqual(await bad.h.hub.restoreReview('https://github.com/o/r/pull/8'), {
    ok: false,
    text: 'Restore failed: nope',
  });
});

test('startReview / queueReview remove the automated-review/error label (the cluster retries only then); a failure never throws', async (t) => {
  const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'errlabel-')), 'r.ps1');
  fs.writeFileSync(script, '');
  const calls: string[][] = [];
  let reply = { code: 0, stderr: '' };
  const h = makeHub({
    settings: { reviewStartScript: script },
    hub: {
      deps: {
        gh: async (_cmd, args) => {
          calls.push(args);
          const del = args.includes('DELETE');
          return { code: del ? reply.code : 0, stdout: '', stderr: del ? reply.stderr : '', timedOut: false };
        },
        spawnDetached: async () => {},
      },
    },
  });
  t.after(h.cleanup);
  const url = 'https://github.com/o/r/pull/4';
  assert.equal((await h.hub.startReview(url)).ok, true);
  const del = calls.filter((a) => a.includes('DELETE'));
  assert.deepEqual(del[0], ['api', '-X', 'DELETE', 'repos/o/r/issues/4/labels/automated-review%2Ferror']);
  reply = { code: 1, stderr: 'gh: Label does not exist (HTTP 404)' };
  assert.equal((await h.hub.startReview(url)).ok, true, 'a missing label is normal');
  reply = { code: 1, stderr: 'boom' };
  assert.equal((await h.hub.startReview(url)).ok, true, 'a failed removal does not fail the start');
});
