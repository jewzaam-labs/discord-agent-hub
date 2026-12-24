import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Auth } from '../src/web/auth.ts';
import { parseSettings, validateSettings } from '../src/web/public/settings.js';

const notifier = {
  postRequest: async (r: { id: string }) => r.id,
  deleteRequest: async () => {},
  notify: async () => {},
};
const NOW = 1_000_000;
const sha = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

function withStore(content: string | null, fn: (file: string, dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  try {
    const file = path.join(dir, 'sessions.json');
    if (content !== null) fs.writeFileSync(file, content);
    fn(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('session store: valid records are recovered, invalid ones skipped and logged', () => {
  const good = { h: sha('a'), c: NOW - 10, l: NOW - 5 };
  const raw = JSON.stringify({ sessions: [good, null, { h: 1, c: 1, l: 1 }, { h: 'x', c: 'y', l: 1 }, 7] });
  withStore(raw, (file, dir) => {
    const logs: unknown[][] = [];
    const auth = new Auth({ notifier, now: () => NOW, store: file, log: recordingLogger(logs) });
    assert.ok(auth.validate('a'));
    const l = logs.find((x) => /invalid records skipped/.test(String(x[0])))!;
    assert.ok(l, JSON.stringify(logs));
    assert.ok(l.includes(4) && l.includes('#1,#2,#3,#4'), JSON.stringify(l));
    assert.deepEqual(fs.readdirSync(dir), ['sessions.json']); // no copy beside the store
  });
});

test('session store: a file that cannot be parsed fails the start and is left untouched', () => {
  withStore('{"sessions": [ {oops', (file, dir) => {
    assert.throws(
      () => new Auth({ notifier, store: file }),
      (e: Error) => e.message.includes(file) && /discard-corrupt-sessions/.test(e.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), '{"sessions": [ {oops');
    assert.deepEqual(fs.readdirSync(dir), ['sessions.json']);
  });
});

test('session store: a directory in place of the file fails the start', () => {
  withStore(null, (_file, dir) => assert.throws(() => new Auth({ notifier, store: dir }), /cannot be read/));
});

test('session store: opt-in starts empty and keeps the file until the first save', async () => {
  withStore('garbage', (file, dir) => {
    const logs: unknown[][] = [];
    const auth = new Auth({
      notifier,
      now: () => NOW,
      store: file,
      startEmptyOnUnreadableStore: true,
      log: recordingLogger(logs),
    });
    assert.equal(auth.validate('x'), null);
    assert.ok(logs.some((l) => /starting with no sessions/.test(String(l[0]))));
    assert.equal(fs.readFileSync(file, 'utf8'), 'garbage'); // not touched by the start
    assert.deepEqual(fs.readdirSync(dir), ['sessions.json']);
  });
});

test('settings: a non-string width is refused', () => {
  assert.equal(validateSettings({ width: ['narrow'] }), null);
  assert.equal(typeof parseSettings(JSON.stringify({ width: ['narrow'] })).width, 'string');
});
