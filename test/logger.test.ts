import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createLogger, installCrashHandlers, nullLogger, resolveLogFile, takeLogFlag } from '../src/util/logger.ts';
import { setAclRunner } from '../src/util/store.ts';

process.env['HUB_SKIP_ACL'] = '1'; // no ACL step in unit tests

const T = new Date('2026-12-14T10:20:30.123Z');
const mk = (o: { debug?: boolean; quiet?: boolean } = {}) => {
  const lines: string[] = [];
  return { lines, log: createLogger({ name: 'hub', now: () => T, write: (l) => lines.push(l), ...o }) };
};

test('line format: timestamp, level, logger name, message, key=value fields', () => {
  const { lines, log } = mk();
  log.info('board listening', { url: 'https://x:1', note: 'a b', n: 3 });
  log.child('hub.runner').error('failed');
  assert.deepEqual(lines, [
    '2026-12-14T10:20:30.123Z INFO hub: board listening url=https://x:1 note="a b" n=3\n',
    '2026-12-14T10:20:30.123Z ERROR hub.runner: failed\n',
  ]);
});

test('levels: default INFO, --quiet WARNING, --debug DEBUG and wins over --quiet', () => {
  const all = (l: ReturnType<typeof mk>) => {
    l.log.debug('d');
    l.log.info('i');
    l.log.warn('w');
    l.log.error('e');
    l.log.critical('c');
    return l.lines.map((x) => x.split(' ')[1]);
  };
  assert.deepEqual(all(mk()), ['INFO', 'WARNING', 'ERROR', 'CRITICAL']);
  assert.deepEqual(all(mk({ quiet: true })), ['WARNING', 'ERROR', 'CRITICAL']);
  assert.deepEqual(all(mk({ debug: true })), ['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL']);
  assert.deepEqual(all(mk({ debug: true, quiet: true })), ['DEBUG', 'INFO', 'WARNING', 'ERROR', 'CRITICAL']);
});

test('--log-file appends, resolves to an absolute path and expands ~', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-log-'));
  try {
    const f = path.join(dir, 'hub.log');
    createLogger({ name: 'a', file: f }).info('one');
    createLogger({ name: 'b', file: f }).warn('two');
    const text = fs.readFileSync(f, 'utf8').trim().split('\n');
    assert.equal(text.length, 2, 'second run appends');
    assert.match(text[0]!, /^\d{4}-\d\d-\d\dT[\d:.]+Z INFO a: one$/);
    assert.match(text[1]!, / WARNING b: two$/);
    assert.ok(path.isAbsolute(resolveLogFile('rel.log')));
    assert.equal(resolveLogFile('~/x.log'), path.join(os.homedir(), 'x.log'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('takeLogFlag handles the shared flags only', () => {
  const into: { debug?: boolean; quiet?: boolean; logFile?: string } = {};
  assert.ok(takeLogFlag('--debug', into, () => ''));
  assert.ok(takeLogFlag('-q', into, () => ''));
  assert.ok(takeLogFlag('--log-file', into, () => 'x.log'));
  assert.ok(!takeLogFlag('--port', into, () => ''));
  assert.deepEqual([into.debug, into.quiet, path.isAbsolute(into.logFile!)], [true, true, true]);
});

test('crash handlers: log the stack, run cleanup, exit 1 (once); a rejection is fatal too', async () => {
  for (const ev of ['uncaughtException', 'unhandledRejection'] as const) {
    const proc = Object.assign(new EventEmitter(), { exit: (_c?: number) => undefined as never });
    const exits: Array<number | undefined> = [];
    proc.exit = (c) => (exits.push(c), undefined as never);
    const { lines, log } = mk();
    let cleaned = 0;
    installCrashHandlers(log, async () => void cleaned++, proc);
    proc.emit(ev, new Error('kaboom'));
    await new Promise((r) => setImmediate(r));
    assert.equal(cleaned, 1);
    assert.deepEqual(exits, [1]);
    assert.match(
      lines[0]!,
      ev === 'uncaughtException'
        ? / CRITICAL hub: uncaught exception detail=".*kaboom/
        : / ERROR hub: unhandled rejection detail=".*kaboom/,
    );
  }
});

test('nullLogger drops every level and its child', () => {
  nullLogger.child('x').error('nothing');
  nullLogger.info('nothing');
});

test('--log-file is opened on the first line, not at construction (a dry run creates no file)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-log-'));
  try {
    const f = path.join(dir, 'lazy.log');
    const log = createLogger({ name: 'a', file: f });
    assert.ok(!fs.existsSync(f));
    log.info('first');
    assert.ok(fs.existsSync(f));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  '--log-file is made owner-only: mode 0600 on POSIX, even for an existing file',
  { skip: process.platform === 'win32' },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-log-'));
    try {
      const f = path.join(dir, 'p.log');
      fs.writeFileSync(f, '', { mode: 0o644 });
      createLogger({ name: 'a', file: f }).info('x');
      assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('--log-file gets an owner-only ACL on Windows, once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-log-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  delete process.env['HUB_SKIP_ACL'];
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const calls: string[][] = [];
  setAclRunner(((_cmd: string, args: string[]) => {
    calls.push(args);
    return Buffer.alloc(0);
  }) as never);
  try {
    const f = path.join(dir, 'w.log');
    const log = createLogger({ name: 'a', file: f });
    assert.equal(calls.length, 0, 'nothing before the first line');
    log.info('one');
    log.info('two');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]![0], f);
    assert.ok(calls[0]!.includes('/inheritance:r'));
  } finally {
    Object.defineProperty(process, 'platform', platform);
    process.env['HUB_SKIP_ACL'] = '1';
    setAclRunner(execFileSync);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--log-file: a failing ACL step does not throw into the caller; output falls back to stderr', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-log-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  delete process.env['HUB_SKIP_ACL'];
  Object.defineProperty(process, 'platform', { value: 'win32' });
  setAclRunner((() => {
    throw new Error('acl tool missing');
  }) as never);
  const err = t.mock.method(process.stderr, 'write', () => true);
  try {
    const log = createLogger({ name: 'a', file: path.join(dir, 'x.log') });
    log.error('one');
    log.error('two');
    const out = err.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(out.some((l) => /owner-only/.test(l)));
    assert.ok(out.some((l) => / ERROR a: one\n$/.test(l)) && out.some((l) => / ERROR a: two\n$/.test(l)));
  } finally {
    err.mock.restore();
    Object.defineProperty(process, 'platform', platform);
    process.env['HUB_SKIP_ACL'] = '1';
    setAclRunner(execFileSync);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a throwing write never propagates; the line goes to stderr, the notice once', (t) => {
  const err = t.mock.method(process.stderr, 'write', () => true);
  const log = createLogger({
    name: 'hub',
    now: () => T,
    write: () => {
      throw new Error('disk full');
    },
  });
  try {
    log.error('one');
    log.critical('two');
    const out = err.mock.calls.map((c) => String(c.arguments[0]));
    assert.equal(out.filter((l) => /log output failed \(disk full\)/.test(l)).length, 1);
    assert.ok(out.includes('2026-12-14T10:20:30.123Z ERROR hub: one\n'));
    assert.ok(out.includes('2026-12-14T10:20:30.123Z CRITICAL hub: two\n'));
  } finally {
    err.mock.restore();
  }
});
