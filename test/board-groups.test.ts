import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addGroup,
  counts,
  deleteGroup,
  expandedIds,
  groupOf,
  layout,
  moveGroup,
  moveThread,
  renameGroup,
} from '../src/web/public/groups.js';

const G = (id: string, ...members: string[]) => ({ id, name: id.toUpperCase(), members });

test('layout: ungrouped threads in list order, group members in group order, unknown or duplicate members left out', () => {
  const r = layout(['a', 'b', 'c', 'd'], [G('x', 'd', 'a', 'zz'), G('y', 'a', 'c')]);
  assert.deepEqual(r.loose, ['b']);
  assert.deepEqual(
    r.groups.map((g) => g.ids),
    [['d', 'a'], ['c']],
  );
  assert.deepEqual(layout(['a'], [G('x')]).groups[0]!.ids, []);
  assert.deepEqual(layout(['a'], []).loose, ['a']);
});

test('counts: threads in the group and threads (not messages) with unread', () => {
  const unread = (id: string) => ({ a: 5, b: 0, c: 1 })[id as 'a'] ?? 0;
  assert.deepEqual(counts(['a', 'b', 'c'], unread), { total: 3, unread: 2 });
  assert.deepEqual(counts([], unread), { total: 0, unread: 0 });
});

test('moveThread: joins one group only, at the end or beside a member; null ungroups', () => {
  const gs = [G('x', 'a', 'b'), G('y', 'c')];
  assert.deepEqual(
    moveThread(gs, 'c', 'x').map((g) => g.members),
    [['a', 'b', 'c'], []],
  );
  assert.deepEqual(moveThread(gs, 'c', 'x', 'a', false)[0]!.members, ['c', 'a', 'b']);
  assert.deepEqual(moveThread(gs, 'c', 'x', 'a', true)[0]!.members, ['a', 'c', 'b']);
  assert.deepEqual(
    moveThread(gs, 'a', null).map((g) => g.members),
    [['b'], ['c']],
  );
  assert.deepEqual(moveThread(gs, 'a', 'x', 'b', true)[0]!.members, ['b', 'a']);
  assert.deepEqual(gs[0]!.members, ['a', 'b'], 'input untouched');
  assert.deepEqual(
    moveThread(gs, 'a', 'nope').map((g) => g.members),
    [['b'], ['c']],
    'unknown group ungroups',
  );
});

test('moveGroup: before or after another group; unknown ids and self change nothing', () => {
  const gs = [G('x'), G('y'), G('z')];
  const ids = (l: { id: string }[]) => l.map((g) => g.id);
  assert.deepEqual(ids(moveGroup(gs, 'z', 'x', false)), ['z', 'x', 'y']);
  assert.deepEqual(ids(moveGroup(gs, 'x', 'z', true)), ['y', 'z', 'x']);
  assert.equal(moveGroup(gs, 'x', 'x', true), gs);
  assert.equal(moveGroup(gs, 'q', 'x', true), gs);
  assert.equal(moveGroup(gs, 'x', 'q', true), gs);
});

test('add, rename, delete, groupOf', () => {
  const gs = addGroup([], 'g1', '  Printing  ');
  assert.deepEqual(gs, [{ id: 'g1', name: 'Printing', members: [] }]);
  assert.equal(addGroup(gs, 'g2', '   '), gs);
  assert.equal(addGroup(gs, 'g2', 'x'.repeat(60))[1]!.name.length, 40);
  assert.equal(renameGroup(gs, 'g1', 'Hub')[0]!.name, 'Hub');
  assert.equal(renameGroup(gs, 'g1', ' '), gs);
  const withA = moveThread(gs, 'a', 'g1');
  assert.equal(groupOf(withA, 'a')!.id, 'g1');
  assert.equal(groupOf(withA, 'b'), undefined);
  assert.deepEqual(deleteGroup(withA, 'g1'), []);
});

test('expandedIds: groups not yet collapsed; empty when nothing is left to collapse', () => {
  const gs = [G('x'), G('y'), G('z')];
  assert.deepEqual(expandedIds(gs, new Set(['y', 'gone'])), ['x', 'z']);
  assert.deepEqual(expandedIds(gs, new Set(['x', 'y', 'z'])), []);
  assert.deepEqual(expandedIds([], new Set()), []);
});
