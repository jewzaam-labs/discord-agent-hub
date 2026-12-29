import assert from 'node:assert/strict';
import test from 'node:test';
import { outdated, reloadTitle } from '../src/web/public/version.js';
import { readVersion } from '../src/util/version.ts';
import { makeHub } from '../testkit/fake-runner.ts';

const v = (id: string) => ({ id, short: id.slice(0, 7), subject: 'feat: x' });

test('outdated: only a remembered version that differs from the current one', () => {
  assert.equal(outdated(null, v('aaaaaaa1')), false); // first load: nothing remembered
  assert.equal(outdated(v('aaaaaaa1'), v('aaaaaaa1')), false); // unchanged
  assert.equal(outdated(v('aaaaaaa1'), undefined), false); // hub without a version
  assert.equal(outdated(v('aaaaaaa1'), v('bbbbbbb2')), true);
});

test('reloadTitle names the short sha and the subject', () => {
  assert.equal(reloadTitle(v('3f9a1c2deadbeef')), 'New board version 3f9a1c2: feat: x');
  assert.equal(reloadTitle({ id: '0.1.0@1', short: '0.1.0', subject: '' }), 'New board version 0.1.0');
});

test('readVersion falls back to package version plus start time outside a git checkout', () => {
  const r = readVersion('C:/nonexistent-dir-for-test', 42);
  assert.equal(r.id, 'unknown@42');
});

test('readVersion reads this checkout', () => {
  const r = readVersion(process.cwd());
  assert.match(r.id, /^[0-9a-f]{40}$|@\d+$/);
});

test('snapshot carries the version only when the hub has one', () => {
  assert.equal(makeHub().hub.snapshot().version, undefined);
  const ver = v('cccccccc3');
  assert.deepEqual(makeHub({ hub: { version: ver } }).hub.snapshot().version, ver);
});
