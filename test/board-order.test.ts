import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dropAt, moveEdge, orderSessions, showMain, visibleSessions } from '../src/web/public/order.js';

const S = (...ids: string[]) => ids.map((id) => ({ id }));
const ids = (l: { id: string }[]) => l.map((x) => x.id);

test('orderSessions follows the order; unlisted sessions go last in their given order', () => {
  assert.deepEqual(ids(orderSessions(S('a', 'b', 'c', 'd'), ['c', 'x', 'a'])), ['c', 'a', 'b', 'd']);
  assert.deepEqual(ids(orderSessions(S('a', 'b'), undefined)), ['a', 'b']);
});

test('unread filter: unread threads plus the selected one, Main only when unread or selected', () => {
  const unread = (id: string) => ({ b: 2, main: 0 })[id as 'b'] ?? 0;
  const list = S('a', 'b', 'c');
  assert.deepEqual(ids(visibleSessions(list, unread, 'c', true)), ['b', 'c']);
  assert.deepEqual(ids(visibleSessions(list, unread, 'main', true)), ['b']);
  assert.deepEqual(ids(visibleSessions(list, unread, 'c', false)), ['a', 'b', 'c']);
  assert.equal(showMain(unread, 'a', true), false);
  assert.equal(showMain(unread, 'main', true), true);
  assert.equal(
    showMain((id) => (id === 'main' ? 1 : 0), 'a', true),
    true,
  );
  assert.equal(showMain(unread, 'a', false), true);
});

test('moveEdge and dropAt', () => {
  assert.deepEqual(moveEdge(['a', 'b', 'c'], 'b', 'top'), ['b', 'a', 'c']);
  assert.deepEqual(moveEdge(['a', 'b', 'c'], 'b', 'bottom'), ['a', 'c', 'b']);
  assert.deepEqual(dropAt(['a', 'b', 'c'], 'a', 'c', true), ['b', 'c', 'a']);
  assert.deepEqual(dropAt(['a', 'b', 'c'], 'c', 'a', false), ['c', 'a', 'b']);
  assert.deepEqual(dropAt(['a', 'b', 'c'], 'a', 'b', false), ['a', 'b', 'c']);
  assert.deepEqual(dropAt(['a', 'b'], 'a', 'zz', true), ['a', 'b']);
  assert.deepEqual(dropAt(['a', 'b'], 'a', 'a', true), ['a', 'b']);
});
