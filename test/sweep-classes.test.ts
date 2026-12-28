// Class-wide fixes from the defect-class sweep: one focused test per class instance not covered elsewhere.
import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Auth } from '../src/web/auth.ts';
import { loadSettings, parseConfig } from '../src/config.ts';
import { loadConfig as loadDropConfig } from '../src/drop/config.ts';
import { PrFeed } from '../src/service/prs.ts';
import type { RawPr } from '../src/service/prs.ts';
import { run } from '../src/service/review.ts';
import * as rules from '../src/service/rules.ts';
import { HubStore } from '../src/service/state.ts';
import { parseJsonFile } from '../src/util/store.ts';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sweep-'));

test('auth: unauthenticated refusals are logged once a minute per reason and address', async () => {
  const logs: unknown[][] = [];
  const clock = { t: 1_000_000 };
  const auth = new Auth({
    notifier: { postRequest: async () => 'ref', deleteRequest: async () => {}, notify: async () => {} },
    now: () => clock.t,
    log: recordingLogger(logs),
  });
  await auth.request('10.0.0.1', 'UA'); // accepted
  for (let i = 0; i < 5; i++) await auth.request('10.0.0.1', 'UA'); // "a request is already open", five times
  assert.equal(logs.filter((l) => l[0] === 'sign-in request refused').length, 1);
  clock.t += 61_000;
  await auth.request('10.0.0.1', 'UA');
  assert.equal(logs.filter((l) => l[0] === 'sign-in request refused').length, 2);
});

test('state: a failing save is retried every debounce but logged once a minute', () => {
  const dir = tmp();
  const logs: unknown[][] = [];
  const t = { now: 1_000 };
  const timers: (() => void)[] = [];
  const clock = {
    now: () => t.now,
    setTimeout: ((fn: () => void) => (timers.push(fn), timers.length)) as unknown as typeof setTimeout,
    clearTimeout: (() => {}) as typeof clearTimeout,
  };
  const st = new HubStore({ dir, clock, delayMs: 500, log: recordingLogger(logs) });
  st.load();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.writeFileSync(dir, 'a file where the state folder should be'); // every write now fails
  st.save();
  for (let i = 0; i < 4; i++) timers.shift()!(); // four retries
  assert.equal(logs.filter((l) => l[0] === 'state save failed').length, 1);
  t.now += 61_000;
  timers.shift()!();
  assert.equal(logs.filter((l) => l[0] === 'state save failed').length, 2);
  fs.rmSync(dir, { force: true });
});

test('config: a JSON syntax error never quotes the file content', () => {
  const secret = 'S3CRET-VALUE-123';
  assert.throws(
    () => parseJsonFile(`{"a": ${secret}}`, 'config.json'),
    (e: Error) => e.message === 'config.json is not valid JSON',
  );
  assert.throws(
    () => parseConfig(`{"applicationId": ${secret}`),
    (e: Error) => !e.message.includes(secret),
  );
  const d = tmp();
  fs.writeFileSync(path.join(d, 'config.json'), `{"x": ${secret}`);
  assert.throws(
    () => loadSettings(d),
    (e: Error) => !e.message.includes(secret),
  );
  const f = path.join(d, 'drop.json');
  fs.writeFileSync(f, `{"x": ${secret}`);
  assert.throws(
    () => loadDropConfig(f),
    (e: Error) => !e.message.includes(secret),
  );
  fs.rmSync(d, { recursive: true, force: true });
});

test('prs: a throwing merged consumer is logged, and the merge is still not announced twice', async () => {
  const logs: [string, string][] = [];
  let calls = 0;
  let cur = [
    {
      repo: 'o/r',
      number: 1,
      url: 'https://github.com/o/r/pull/1',
      title: 't',
      labels: ['review-dismissed'],
      reviewRequestedFrom: ['x'],
    },
  ] as unknown as RawPr[];
  const f = new PrFeed({
    githubUser: 'x',
    agentUser: 'a',
    fetch: async () => cur,
    isMerged: async () => true,
    onMerged: () => {
      calls++;
      throw new Error('consumer broke');
    },
    log: recordingLogger(logs),
  } as unknown as ConstructorParameters<typeof PrFeed>[0]);
  await f.poll();
  cur = [];
  await f.poll();
  await f.poll();
  assert.equal(calls, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0]![1], /consumer broke/);
});

test('rules: store is an exclusive create and never rewrites an existing snapshot', () => {
  const d = tmp();
  const snap = { hash: 'abcdef012345', map: { '/a/.claude/rules/boot.md': 'one' } };
  rules.store(d, snap);
  const file = path.join(d, 'rules', `${snap.hash}.json`);
  fs.writeFileSync(file, '{"kept":"yes"}');
  rules.store(d, snap); // EEXIST is fine
  assert.equal(fs.readFileSync(file, 'utf8'), '{"kept":"yes"}');
  fs.rmSync(d, { recursive: true, force: true });
});

test('run: child output is bounded', async () => {
  const r = await run(process.execPath, ['-e', "process.stdout.write('x'.repeat(40 * 1024 * 1024))"], {
    timeoutMs: 30_000,
  });
  assert.equal(r.code, 0);
  assert.ok(r.stdout.length >= 32 * 1024 * 1024 && r.stdout.length < 40 * 1024 * 1024);
});
