import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { store } from '../src/service/rules.ts';
import { execFileSync } from 'node:child_process';
import { ensureOwnerOnlyDir, readJson, setAclRunner, setStoreWarn, writeJsonAtomic } from '../src/util/store.ts';

process.env['HUB_SKIP_ACL'] = '1';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
}

test('ensureOwnerOnlyDir creates nested dirs and is idempotent', () => {
  const d = tmp();
  try {
    const sub = path.join(d, 'a', 'b');
    ensureOwnerOnlyDir(sub);
    ensureOwnerOnlyDir(sub);
    assert.ok(fs.statSync(sub).isDirectory());
    if (process.platform !== 'win32') assert.equal(fs.statSync(sub).mode & 0o777, 0o700);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('write then read round-trips and leaves no temp file', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'x.json');
    writeJsonAtomic(f, { a: 1 });
    writeJsonAtomic(f, { a: 2, b: [1] });
    assert.deepEqual(readJson(f), { a: 2, b: [1] });
    assert.deepEqual(fs.readdirSync(d), ['x.json']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('writeJsonAtomic cleans its temp file when the rename fails', () => {
  const d = tmp();
  try {
    const target = path.join(d, 'dir');
    fs.mkdirSync(target);
    assert.throws(() => writeJsonAtomic(target, { a: 1 }));
    assert.deepEqual(fs.readdirSync(d), ['dir']);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('readJson: missing is undefined, BOM tolerated', () => {
  const d = tmp();
  try {
    assert.equal(readJson(path.join(d, 'none.json')), undefined);
    const f = path.join(d, 'bom.json');
    fs.writeFileSync(f, '﻿{"ok":true}');
    assert.deepEqual(readJson(f), { ok: true });
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('readJson: corrupt file is renamed aside and undefined returned', () => {
  const d = tmp();
  try {
    const f = path.join(d, 'bad.json');
    fs.writeFileSync(f, '{nope');
    assert.equal(readJson(f), undefined);
    const files = fs.readdirSync(d);
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^bad\.json\.corrupt-\d+$/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('readJson rethrows other read errors (path is a directory)', () => {
  const d = tmp();
  try {
    assert.throws(() => readJson(d));
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test(
  'ensureOwnerOnlyDir fails closed on Windows when icacls cannot run',
  { skip: process.platform !== 'win32' },
  () => {
    const d = tmp();
    const skip = process.env['HUB_SKIP_ACL'];
    const search = process.env['PATH'];
    delete process.env['HUB_SKIP_ACL'];
    process.env['PATH'] = ''; // icacls cannot be found
    try {
      assert.throws(() => ensureOwnerOnlyDir(path.join(d, 'x')), /owner-only/);
    } finally {
      process.env['PATH'] = search;
      process.env['HUB_SKIP_ACL'] = skip;
      fs.rmSync(d, { recursive: true, force: true });
    }
  },
);

test('rules snapshots are stored under the state dir', () => {
  const d = tmp();
  try {
    store(d, { hash: 'abcdef123456', map: { f: 'x' } } as never);
    assert.ok(fs.existsSync(path.join(d, 'rules', 'abcdef123456.json')));
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('ensureOwnerOnlyDir runs the ACL step once per dir and retries after a failure', () => {
  const d = tmp();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const skip = process.env['HUB_SKIP_ACL'];
  delete process.env['HUB_SKIP_ACL'];
  Object.defineProperty(process, 'platform', { value: 'win32' });
  let calls = 0;
  let fail = true;
  setAclRunner((() => {
    calls++;
    if (fail) throw new Error('boom');
    return Buffer.alloc(0);
  }) as never);
  try {
    assert.throws(() => ensureOwnerOnlyDir(d), /owner-only/);
    fail = false;
    ensureOwnerOnlyDir(d);
    ensureOwnerOnlyDir(d);
    assert.equal(calls, 2);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    process.env['HUB_SKIP_ACL'] = skip;
    setAclRunner(execFileSync);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('readJson: logs path and error class when setting a corrupt file aside, never its content', () => {
  const d = tmp();
  const logs: string[] = [];
  setStoreWarn((m, f) => logs.push(`${m} ${Object.values(f ?? {}).join(' ')}`));
  try {
    const f = path.join(d, 'bad.json');
    fs.writeFileSync(f, '{"secret-token-xyz": nope');
    readJson(f);
    assert.ok(logs.some((l) => l.startsWith('store corrupt, set aside') && l.includes(f) && l.includes('SyntaxError')));
    assert.ok(!logs.join('\n').includes('secret-token-xyz'));
  } finally {
    setStoreWarn(console.error);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test(
  'ensureOwnerOnlyDir: a failing chmod throws on POSIX (fail closed)',
  { skip: process.platform === 'win32' },
  () => {
    const d = tmp();
    const orig = fs.chmodSync;
    try {
      (fs as { chmodSync: unknown }).chmodSync = () => {
        throw new Error('EPERM');
      };
      assert.throws(() => ensureOwnerOnlyDir(path.join(d, 'z')), /cannot make .* owner-only: EPERM/);
    } finally {
      (fs as { chmodSync: unknown }).chmodSync = orig;
      fs.rmSync(d, { recursive: true, force: true });
    }
  },
);
