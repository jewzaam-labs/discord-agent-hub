import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLogger, installCrashHandlers, logAt, resolveLogFile, takeLogFlag } from '../src/util/logger.ts';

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

test('a bare positional call logs at WARNING with the details joined', () => {
  const { lines, log } = mk();
  log('send', 'thread-1', new Error('boom').message);
  assert.equal(lines[0], '2026-12-14T10:20:30.123Z WARNING hub: send thread-1 boom\n');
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

test('logAt: level method on a logger, a bare call with the fields on a plain function', () => {
  const { lines, log } = mk();
  logAt(log, 'info', 'x up');
  assert.match(lines[0]!, / INFO hub: x up\n$/);
  const got: unknown[][] = [];
  logAt((...a) => got.push(a), 'warn', 'x down', { k: 1 });
  assert.deepEqual(got, [['x down', { k: 1 }]]);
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
