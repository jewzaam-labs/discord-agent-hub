import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FolderMap, folderName, sanitizeFileName } from '../src/util/folder-name.ts';

test('folderName strips emoji prefix, controls, forbidden chars', () => {
  assert.equal(folderName('⏳ Fix the bug', '1'), 'Fix the bug');
  assert.equal(folderName('\u{1F528}️ ✅ Work', '1'), 'Work');
  assert.equal(folderName('a\u0000b\u007fc', '1'), 'abc');
  assert.equal(folderName('a/b\\c:d*e?f"g<h>i|j', '1'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(folderName('  spaced  ', '1'), 'spaced');
  assert.equal(folderName('3 digits kept', '1'), '3 digits kept');
});

test('folderName normalises to NFC and caps at 80 chars', () => {
  assert.equal(folderName('é', '1'), 'é');
  assert.equal(folderName('x'.repeat(200), '1').length, 80);
  assert.equal(folderName('a'.repeat(79) + '. . .', '1'), 'a'.repeat(79));
  assert.equal(Array.from(folderName('é'.repeat(100), '1')).length, 80);
});

test('folderName falls back to the thread id', () => {
  for (const bad of ['', '...', '.', '..', ' . ', 'CON', 'nul.txt', 'com1', 'LPT9.log', '⏳']) {
    assert.equal(folderName(bad, '123'), '123', bad);
  }
  assert.equal(folderName('console', '1'), 'console');
});

test('sanitizeFileName', () => {
  assert.equal(sanitizeFileName('a/b\\c.txt'), 'a_b_c.txt');
  assert.equal(sanitizeFileName('..'), 'file');
  assert.equal(sanitizeFileName(''), 'file');
  assert.equal(sanitizeFileName('nul.txt'), '_nul.txt');
  assert.equal(sanitizeFileName('x\u0000y. '), 'xy');
  const long = sanitizeFileName('a'.repeat(300) + '.log');
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('.log'));
});

test('FolderMap assigns, keeps, and disambiguates case-insensitively', () => {
  const m = new FolderMap();
  assert.equal(m.assign('1', 'Alpha'), 'Alpha');
  assert.equal(m.assign('2', 'alpha'), 'alpha - 2');
  assert.equal(m.assign('3', 'ALPHA'), 'ALPHA - 3');
  assert.equal(m.assign('1', '⏳ Alpha'), 'Alpha'); // a status icon is not a rename
  assert.equal(m.assign('2', 'alpha'), 'alpha - 2');
  assert.equal(m.get('2'), 'alpha - 2');
  assert.equal(m.get('9'), undefined);
});

test('FolderMap NFC collision, rename, release', () => {
  const m = new FolderMap();
  m.assign('1', 'é');
  assert.equal(m.assign('2', 'é'), 'é - 2');
  assert.deepEqual(m.rename('1', 'Beta'), { from: 'é', to: 'Beta' });
  assert.equal(m.rename('1', 'Beta'), null);
  assert.deepEqual(m.rename('1', 'beta'), { from: 'Beta', to: 'beta' }); // own name does not collide
  m.release('1');
  assert.equal(m.get('1'), undefined);
  assert.equal(m.assign('3', 'Beta'), 'Beta');
  assert.equal(m.rename('77', 'Fresh'), null);
  assert.equal(m.get('77'), 'Fresh');
  assert.deepEqual(new FolderMap(m.toJSON()).toJSON(), m.toJSON());
});

test('FolderMap assign applies a changed name as a rename', () => {
  const m = new FolderMap({ '1': 'Old' });
  assert.equal(m.assign('1', 'New'), 'New');
  assert.equal(m.assign('2', 'New'), 'New - 2');
  assert.deepEqual(m.rename('2', 'Other'), { from: 'New - 2', to: 'Other' });
});

test("FolderMap reserves 'Main' for the main thread", () => {
  const m = new FolderMap();
  assert.equal(m.assign('main', 'Main'), 'Main');
  assert.equal(m.assign('11', 'Main'), 'Main - 11');
  assert.equal(m.assign('12', 'main'), 'main - 12');
  const fresh = new FolderMap();
  assert.equal(fresh.assign('13', ' MAIN'), 'MAIN - 13'); // even before the main thread is registered
  assert.equal(fresh.assign('main', 'Main'), 'Main');
});
