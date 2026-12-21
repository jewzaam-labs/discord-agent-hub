import assert from 'node:assert/strict';
import test from 'node:test';
import { HELP, parse } from '../src/service/commands.ts';
import { compactDumpPrompt, compactFocus, parseHandoffPath, resumePrompt } from '../src/service/hub.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

const say = (h: Harness, threadId: string, text: string, origin: 'web' | 'discord' = 'discord') =>
  h.hub.incoming({ threadId, text, origin });
const finish = async (
  h: Harness,
  id: string,
  text: string | null,
  result: 'success' | 'error' | 'interrupted' = 'success',
  pct?: number,
) => {
  if (text !== null) h.runner.emit({ type: 'assistant.text', key: id, text, final: true });
  h.runner.emit({ type: 'turn.finished', key: id, result, ...(pct === undefined ? {} : { contextPercent: pct }) });
  await h.settle();
};
const started = async (h: Harness) => {
  await h.hub.start();
  const id = await h.thread();
  await say(h, id, 'hi'); // creates the session
  await finish(h, id, 'hello');
  return id;
};
const sentTexts = (h: Harness) => h.runner.sent.map((s) => s.text);
const HANDOFF = '/work/handoff/2026-12-15-x.md';

test('parse, help and board: !compact [focus]', () => {
  assert.deepEqual(parse('!compact'), { name: 'compact', text: '' });
  assert.deepEqual(parse('!compact keep the PR list'), { name: 'compact', text: 'keep the PR list' });
  assert.equal(parse('!compact ' + 'x'.repeat(501))?.name, 'error');
  assert.match(HELP, /!compact \[focus\]/);
});

test('prompt texts', () => {
  const p = compactDumpPrompt({ sourceRoot: 'C:\\s', githubUser: 'me' }, '2026-12-15');
  assert.match(p, /Run the dump skill/);
  assert.match(p, /C:\/s\/work\/handoff\/2026-12-15-<short-slug>\.md/);
  assert.match(p, /HANDOFF: <full path of the file>/);
  assert.match(compactDumpPrompt({ handoffDir: 'D:\\h' }, 'd'), /D:\/h\/d-/);
  assert.equal(parseHandoffPath(`blah\nHANDOFF: ${HANDOFF}\n`), HANDOFF);
  assert.equal(parseHandoffPath('nothing'), '');
  assert.equal(
    compactFocus('keep x', HANDOFF),
    `/compact keep x. After the compaction read ${HANDOFF} first, then continue with the next steps in it.`,
  );
  assert.match(compactFocus('', ''), /^\/compact After the compaction read the newest file/);
  const r = resumePrompt(HANDOFF, ['C:\\s\\_claude\\PROCESS.md', 'C:\\h\\.claude\\CLAUDE.md']);
  assert.match(r, /^The context was compacted\. Before anything else, re-read the rules/);
  assert.match(r, /removed the detailed rules/);
  assert.match(r, /- C:\\s\\_claude\\PROCESS\.md\n- C:\\h\\\.claude\\CLAUDE\.md\n/);
  assert.match(r, /standing instructions and override your defaults/);
  assert.match(
    r,
    new RegExp(`Then read ${HANDOFF} and continue with the next steps in it\\. Reply with one short line`),
  );
  assert.ok(r.split('\n').length <= 12);
  assert.match(resumePrompt('', []), /SESSION-BOOT\.md.*newest handoff note/s);
});

test('!compact runs dump -> /compact -> resume and posts only the closing note', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await started(h);
  const said = h.chat.said.length;
  assert.equal((await say(h, id, '!compact keep the rest')).kind, 'none');
  await h.settle();
  assert.match(sentTexts(h)[1]!, /HANDOFF: <full path/);
  assert.match(sentTexts(h)[1]!, /Run the dump skill/);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  assert.equal(
    sentTexts(h)[2],
    `/compact keep the rest. After the compaction read ${HANDOFF} first, then continue with the next steps in it.`,
  );
  await finish(h, id, null);
  assert.match(
    sentTexts(h)[3]!,
    /^The context was compacted[^]*\n- \S+SESSION-BOOT\.md\n[^]*Then read \/work\/handoff\/2026-12-15-x\.md/,
  );
  assert.equal(h.chat.said.length, said); // nothing posted yet
  await finish(h, id, 'Read it, continuing.');
  const out = h.chat.texts(id).slice(-2);
  assert.equal(out[0], 'Read it, continuing.');
  assert.equal(out[1], `Compacted. Handoff note: ${HANDOFF}`);
  assert.equal(h.runner.sent.length, 4);
  // sequence over: a second one may start
  assert.equal((await say(h, id, '!compact')).kind, 'none');
  assert.match((await say(h, id, '!compact')).kind === 'text' ? 'text' : '', /text/);
});

test('a second !compact while one runs is refused', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await started(h);
  await say(h, id, '!compact');
  const r = await say(h, id, '!compact');
  assert.equal(r.kind, 'text');
  assert.match((r as { text: string }).text, /already running/);
});

test('a missing HANDOFF line still compacts, with the fallback text', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await started(h);
  await say(h, id, '!compact');
  await finish(h, id, 'I forgot the line');
  assert.equal(sentTexts(h)[2], '/compact After the compaction read the newest file in the handoff folder first.');
  await finish(h, id, null);
  assert.match(sentTexts(h)[3]!, /Then read the newest handoff note and continue/);
  await finish(h, id, 'ok');
  assert.match(h.chat.texts(id).at(-1)!, /No handoff note was written/);
});

for (const stage of [0, 1, 2]) {
  for (const result of ['error', 'interrupted'] as const) {
    test(`${result} in stage ${stage} abandons the sequence`, async (t) => {
      const h = makeHub();
      t.after(h.cleanup);
      const id = await started(h);
      await say(h, id, '!compact');
      if (stage > 0) await finish(h, id, `HANDOFF: ${HANDOFF}`);
      if (stage > 1) await finish(h, id, null);
      const n = h.runner.sent.length;
      await finish(h, id, null, result);
      assert.equal(h.runner.sent.length, n);
      assert.match(h.chat.texts(id).at(-1)!, /Compaction abandoned/);
      await finish(h, id, null); // a later turn does not resume it
      assert.equal(h.runner.sent.length, n);
      assert.equal((await say(h, id, '!compact')).kind, 'none'); // and a new one can start
    });
  }
}

test('a usage limit abandons the sequence and blocks auto-compact', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await started(h);
  await say(h, id, '!compact');
  h.runner.emit({ type: 'limit.reached', key: id });
  await finish(h, id, 'You hit your limit', 'success', 95);
  assert.equal(h.runner.sent.length, 2);
});

test('a failed send abandons the sequence', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await started(h);
  await say(h, id, '!compact');
  h.runner.failNext('send', 500);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  assert.match(h.chat.texts(id).at(-1)!, /Compaction abandoned/);
  assert.equal((await say(h, id, '!compact')).kind, 'none');
});

test('!compact is allowed from the board', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await started(h);
  assert.equal((await say(h, id, '!compact', 'web')).kind, 'none');
});

test('!compact names a missing memory script like !dump', async (t) => {
  const h = makeHub({ settings: { memoryScript: '/nope/memory.ps1' } });
  t.after(h.cleanup);
  const id = await started(h);
  assert.match(((await say(h, id, '!compact')) as { text: string }).text, /^!compact failed: memory script not found/);
});

test('auto-compact: at the threshold, with a note, a 30 minute cooldown and the guards', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await started(h);
  await finish(h, id, 'below', 'success', 69);
  assert.equal(h.runner.sent.length, 1);
  await finish(h, id, 'at', 'success', 70.4);
  assert.equal(h.runner.sent.length, 2);
  assert.match(sentTexts(h)[1]!, /HANDOFF: <full path/);
  await finish(h, id, `HANDOFF: ${HANDOFF}`);
  await finish(h, id, null);
  await finish(h, id, 'done');
  assert.match(h.chat.texts(id).at(-1)!, /^Auto-compacted at 70% context\. Handoff note: /);
  assert.equal(h.runner.sent.length, 4);
  // still big 10 minutes later: cooldown
  h.clock.advance(10 * 60_000);
  await finish(h, id, 'again', 'success', 90);
  assert.equal(h.runner.sent.length, 4);
  h.clock.advance(21 * 60_000);
  await finish(h, id, 'again', 'success', 90);
  assert.equal(h.runner.sent.length, 5);
});

test('auto-compact guards: off, background tasks, queued messages, failed turn, paused', async (t) => {
  const off = makeHub({ settings: { autoCompactPct: 0 } });
  t.after(off.cleanup);
  const a = await started(off);
  await finish(off, a, 'x', 'success', 99);
  assert.equal(off.runner.sent.length, 1);

  const h = makeHub({ settings: { autoCompactPct: 50 } });
  t.after(h.cleanup);
  const id = await started(h);
  const session = h.runner.sessions.get(id)!;
  session.background = 2;
  h.runner.emit({ type: 'session.updated', key: id, session: { ...session } });
  await finish(h, id, 'x', 'success', 80);
  assert.equal(h.runner.sent.length, 1);
  session.background = 0;
  session.queued = 1;
  h.runner.emit({ type: 'session.updated', key: id, session: { ...session } });
  await finish(h, id, 'x', 'success', 80);
  assert.equal(h.runner.sent.length, 1);
  session.queued = 0;
  h.runner.emit({ type: 'session.updated', key: id, session: { ...session } });
  await finish(h, id, null, 'error', 80);
  assert.equal(h.runner.sent.length, 1);
  await say(h, id, '!pause');
  await finish(h, id, 'x', 'success', 80);
  assert.equal(h.runner.sent.length, 1);
  await say(h, id, '!resume'); // nothing was held; the pause was the only guard
  await finish(h, id, 'x', 'success', 80);
  assert.equal(h.runner.sent.length, 2);
});

test('auto-compact uses the mirrored context percent when the event has none', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await started(h);
  const session = h.runner.sessions.get(id)!;
  session.contextPercent = 75;
  h.runner.emit({ type: 'session.updated', key: id, session: { ...session } });
  await finish(h, id, 'x');
  assert.equal(h.runner.sent.length, 2);
});
