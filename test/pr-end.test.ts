import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { afterGh, labelPr, parseArgs, prKey, register } from '../scripts/pr-create.mjs';
import { parse } from '../src/service/commands.ts';
import { normalizeState } from '../src/service/state.ts';
import { makeHub } from '../testkit/fake-runner.ts';

const URL5 = 'https://github.com/o/r/pull/5';
const started = async (t: { after(f: () => unknown): void }) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const final = async (id: string, text: string) => {
    h.runner.emit({ type: 'assistant.text', key: id, text, final: true });
    await h.settle();
  };
  return { h, final };
};

test('pr-create args: --end required, thread from flag or HUB_THREAD_ID, gh args after --', () => {
  assert.match(parseArgs(['--', '--title', 't'], {}).error ?? '', /--end/);
  assert.match(parseArgs(['--end', 'maybe', '--', 'x'], {}).error ?? '', /--end/);
  assert.match(parseArgs(['--end', 'silent'], {}).error ?? '', /after --/);
  assert.match(parseArgs(['--bogus', '--end', 'silent', '--'], {}).error ?? '', /unknown option/);
  assert.deepEqual(parseArgs(['--end', 'silent', '--', '--title', 'a b'], { HUB_THREAD_ID: '7' }), {
    end: 'silent',
    thread: '7',
    ghArgs: ['--title', 'a b', '--draft'],
  });
  assert.equal(parseArgs(['--end', 'notify', '--thread', '9', '--'], { HUB_THREAD_ID: '7' }).thread, '9');
  assert.equal(parseArgs(['--end', 'notify', '--'], {}).thread, undefined);
  assert.equal(prKey(`see ${URL5}`), 'o/r#5');
});

test('pr-create: gh non-zero with a PR url still registers and keeps gh status', () => {
  const ok = afterGh({ status: 0, stdout: `${URL5}\n` });
  assert.deepEqual([ok.registerOwner, ok.exit, ok.createdDespiteError, ok.url], [true, 0, false, URL5]);
  const partial = afterGh({ status: 1, stdout: `${URL5}\n` });
  assert.deepEqual([partial.registerOwner, partial.exit, partial.createdDespiteError], [true, 1, true]);
  const failed = afterGh({ status: 1, stdout: '' });
  assert.deepEqual([failed.registerOwner, failed.exit, failed.createdDespiteError], [false, 1, false]);
  assert.equal(afterGh({ status: null, stdout: undefined }).exit, 1);
});

test('registration file overrides the first-mention owner and sets silent; merged is board-only', async (t) => {
  const { h, final } = await started(t);
  const a = await h.thread('first');
  const b = await h.thread('second');
  await final(a, `Opened ${URL5}`);
  register(h.settings.stateDir, 'o/r#5', b, 'silent');
  h.clock.advance(31_000);
  await h.settle();
  const sent = h.runner.sent.length;
  h.hub.onMerged({ repo: 'o/r', number: 5, url: URL5 });
  await h.settle();
  assert.equal(h.runner.sent.length, sent, 'no turn started');
  assert.ok(!h.hub.history(a).some((m) => m.text.includes('merged')), 'first thread no longer owns it');
  const e = h.hub.history(b).find((m) => m.text.includes('merged'))!;
  assert.equal(e.role, 'system');
  assert.equal(e.text, `PR ${URL5} was merged (not sent to the thread)`);
  h.hub.onClosed({ repo: 'o/r', number: 5, url: URL5 });
  await h.settle();
  assert.equal(h.runner.sent.length, sent);
  assert.ok(h.hub.history(b).some((m) => m.text.includes('closed without merging (not sent')));
  assert.equal(fs.readdirSync(path.join(h.settings.stateDir, 'inject')).length, 0);
});

test('notify is the default and an explicit notify registration keeps the session notice', async (t) => {
  const { h, final } = await started(t);
  const a = await h.thread('first');
  await final(a, `Opened ${URL5}`);
  h.hub.onMerged({ repo: 'o/r', number: 5, url: URL5 });
  await h.settle();
  assert.equal(h.runner.sent.at(-1)!.text, `PR ${URL5} was merged.`);
  register(h.settings.stateDir, 'o/r#5', a, 'notify');
  h.clock.advance(31_000);
  await h.settle();
  h.hub.onMerged({ repo: 'o/r', number: 5, url: URL5 });
  await h.settle();
  assert.equal(h.runner.sent.filter((s) => s.text.includes('was merged')).length, 2);
});

test('an invalid registration is dropped without changing ownership', async (t) => {
  const { h, final } = await started(t);
  const a = await h.thread('first');
  await final(a, `Opened ${URL5}`);
  const dir = path.join(h.settings.stateDir, 'inject');
  fs.writeFileSync(
    path.join(dir, 'x.json'),
    JSON.stringify({ op: 'pr-register', key: 'bad', threadId: '../x', end: 'silent' }),
  );
  h.clock.advance(31_000);
  await h.settle();
  assert.deepEqual(fs.readdirSync(dir), []);
  h.hub.onMerged({ repo: 'o/r', number: 5, url: URL5 });
  await h.settle();
  assert.equal(h.runner.sent.at(-1)!.text, `PR ${URL5} was merged.`, 'still owned by the first thread, notify');
});

test('!pr-owner silent persists across a state reload and silences the end notice', async (t) => {
  const { h, final } = await started(t);
  const a = await h.thread('first');
  await final(a, `Opened ${URL5}`);
  const r = await h.hub.incoming({ threadId: a, text: `!pr-owner o/r#5 silent`, origin: 'web' });
  assert.match(r.kind === 'text' ? r.text : '', /belongs to .* \(\d+\); merge and close notices: silent/);
  await h.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8'));
  assert.deepEqual(normalizeState(saved).prEnd, { 'o/r#5': 'silent' });
  assert.deepEqual(normalizeState({ prEnd: { a: 'silent', b: 'x' } }).prEnd, { a: 'silent' });
});

test('!pr-owner parses the silent|notify flag; the old forms still parse', () => {
  assert.deepEqual(parse('!pr-owner o/r#5 silent'), { name: 'pr-owner', pr: 'o/r#5', end: 'silent' });
  assert.deepEqual(parse('!pr-owner o/r#5 main NOTIFY'), {
    name: 'pr-owner',
    pr: 'o/r#5',
    target: 'main',
    end: 'notify',
  });
  assert.equal(parse('!pr-owner a b c')?.name, 'error');
});

test('pr-create: --draft added once; label step creates labels, retries, and only warns on failure', () => {
  assert.deepEqual(parseArgs(['--end', 'silent', '--', '--draft', '-t', 'x'], {}).ghArgs, ['--draft', '-t', 'x']);
  const calls: string[][] = [];
  const ok = labelPr(URL5, 'o/r', (a) => (calls.push(a), { status: 0 }));
  assert.deepEqual(ok, []);
  assert.deepEqual(calls.at(-1), ['pr', 'edit', URL5, '--add-label', 'agent/working']);
  assert.equal(calls.filter((a) => a[0] === 'label').length, 3);
  const exists = labelPr(URL5, 'o/r', (a) =>
    a[0] === 'label' ? { status: 1, stderr: 'already exists' } : { status: 0 },
  );
  assert.deepEqual(exists, []);
  let edits = 0;
  const flaky = labelPr(URL5, 'o/r', (a) => (a[0] === 'pr' && ++edits === 1 ? { status: 1 } : { status: 0 }));
  assert.deepEqual([flaky, edits], [[], 2]);
  const bad = labelPr(URL5, 'o/r', () => ({ status: 1, stderr: 'boom' }));
  assert.equal(bad.length, 4);
});
