import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtAgo, fmtCountdown, fmtCountdownText } from '../src/util/countdown.ts';

test('two largest units, no padding', () => {
  assert.deepEqual(fmtCountdown(97445), ['1d', '3h']);
  assert.deepEqual(fmtCountdown(25272), ['7h', '1m']);
  assert.deepEqual(fmtCountdown(3542), ['59m', '2s']);
  assert.deepEqual(fmtCountdown(45), ['0m', '45s']);
});

test('boundaries and negatives', () => {
  assert.deepEqual(fmtCountdown(3600), ['1h', '0m']);
  assert.deepEqual(fmtCountdown(86400), ['1d', '0h']);
  assert.deepEqual(fmtCountdown(3599), ['59m', '59s']);
  assert.deepEqual(fmtCountdown(-5), ['0m', '0s']);
  assert.deepEqual(fmtCountdown(1.9), ['0m', '1s']);
});

test('text form', () => {
  assert.equal(fmtCountdownText(97445), '1d 3h');
  assert.equal(fmtCountdownText(45), '0m 45s');
});

test('fmtAgo uses the largest single unit, floored', () => {
  assert.equal(fmtAgo(45_000), '45s');
  assert.equal(fmtAgo(6 * 60_000 + 59_000), '6m');
  assert.equal(fmtAgo(3_600_000 * 1.9), '1h');
  assert.equal(fmtAgo(3 * 86_400_000 + 1), '3d');
  assert.equal(fmtAgo(-1), '0s');
});
