import assert from 'node:assert/strict';
import test from 'node:test';
import { dotGeometry } from '../src/web/public/tabdot.js';
import { anyUnread } from '../src/web/public/unread.js';

test('anyUnread: none, any thread, open thread only while being read', () => {
  assert.equal(anyUnread(undefined, 'a', true), false);
  assert.equal(anyUnread({}, 'a', true), false);
  assert.equal(anyUnread({ b: 1 }, 'a', true), true);
  assert.equal(anyUnread({ b: 0 }, 'a', true), false);
  assert.equal(anyUnread({ a: 2 }, 'a', true), false);
  assert.equal(anyUnread({ a: 2 }, 'a', false), true);
  assert.equal(anyUnread({ a: 2, main: 1 }, 'a', true), true);
});

test('dotGeometry: 40% wide including the ring, touching the upper right corner', () => {
  for (const size of [16, 32, 64]) {
    const { cx, cy, r, ring } = dotGeometry(size);
    const outer = r + ring / 2;
    assert.ok(Math.abs(2 * outer - 0.4 * size) < 1e-9, `size ${size}`);
    assert.ok(Math.abs(cx + outer - size) < 1e-9 && Math.abs(cy - outer) < 1e-9);
  }
});
