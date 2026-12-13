import test from 'node:test';
import assert from 'node:assert/strict';
import { chunk } from '../src/util/chunk.ts';

test('empty text gives no chunks, short text one', () => {
  assert.deepEqual(chunk(''), []);
  assert.deepEqual(chunk('hi'), ['hi']);
});

test('splits on newlines within the limit', () => {
  const out = chunk('aaaa\nbbbb\ncccc', 9);
  assert.deepEqual(out, ['aaaa\nbbbb', 'cccc']);
});

test('every chunk fits and nothing is lost for a long line', () => {
  const out = chunk('x'.repeat(5000), 2000);
  assert.ok(out.every((c) => c.length <= 2000));
  assert.equal(out.join(''), 'x'.repeat(5000));
});

test('never cuts a surrogate pair', () => {
  const s = '😀'.repeat(30);
  const out = chunk(s, 7);
  assert.ok(out.every((c) => c.length <= 7));
  assert.equal(out.join(''), s);
  for (const c of out) assert.ok(!/[\ud800-\udbff]$/.test(c) && !/^[\udc00-\udfff]/.test(c));
});

test('a fence split closes in the chunk and reopens in the next', () => {
  const text = '```js\n' + 'line\n'.repeat(10) + '```';
  const out = chunk(text, 30);
  assert.ok(out.length > 1);
  assert.ok(out.every((c) => c.length <= 30));
  for (const c of out) assert.equal((c.match(/```/g) ?? []).length % 2, 0);
  assert.ok(out[1]!.startsWith('```js'));
});

test('text after a closed fence is not wrapped', () => {
  const out = chunk('```\na\n```\nplain', 12);
  assert.equal(out.at(-1), 'plain');
});
