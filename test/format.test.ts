import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtCountdown, fmtAgo, splitAnswer, stripIcons } from '../src/web/public/format.js';
test('fmtCountdown matches the mock', () => {
  assert.deepEqual(fmtCountdown(97445), ['1d', '3h']);
  assert.deepEqual(fmtCountdown(25272), ['7h', '1m']);
  assert.deepEqual(fmtCountdown(3542), ['59m', '2s']);
  assert.deepEqual(fmtCountdown(45), ['0m', '45s']);
  assert.deepEqual(fmtCountdown(3600), ['1h', '0m']);
  assert.deepEqual(fmtCountdown(-5), ['0m', '0s']);
  assert.deepEqual(fmtCountdown(59.9), ['0m', '59s']);
});

test('fmtAgo uses the largest single unit', () => {
  assert.equal(fmtAgo(45_000), '45s');
  assert.equal(fmtAgo(6 * 60_000 + 59_000), '6m');
  assert.equal(fmtAgo(3_700_000), '1h');
  assert.equal(fmtAgo(3 * 86_400_000 + 5), '3d');
  assert.equal(fmtAgo(-1), '0s');
});

test('stripIcons removes leading pictographs only', () => {
  assert.equal(stripIcons('⏳ rule: apply'), 'rule: apply');
  assert.equal(stripIcons('\u{1F528} ⏳  name'), 'name');
  assert.equal(stripIcons('plain ⏳ mid'), 'plain ⏳ mid');
  assert.equal(stripIcons('2026 plan'), '2026 plan');
});

test('splitAnswer takes known labels out first, so commas in a label or in the Other text survive', () => {
  const L = ['A', 'Yes, always', 'Yes'];
  assert.deepEqual(splitAnswer('A, Yes, always', L), { chosen: ['Yes, always', 'A'], other: '' });
  assert.deepEqual(splitAnswer('Yes, my own, words', L), { chosen: ['Yes'], other: 'my own, words' });
  assert.deepEqual(splitAnswer('free text, with commas', L), { chosen: [], other: 'free text, with commas' });
  assert.deepEqual(splitAnswer('', L), { chosen: [], other: '' });
  assert.deepEqual(splitAnswer('Yes', ['Yes, always', 'Yes']), { chosen: ['Yes'], other: '' });
});
