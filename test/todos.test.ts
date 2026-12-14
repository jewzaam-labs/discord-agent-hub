import test from 'node:test';
import assert from 'node:assert/strict';
import { Todos } from '../src/service/todos.ts';

function make() {
  const st = { t: 1_000_000, saves: 0, changed: [] as string[] };
  const todos = new Todos({ now: () => st.t, save: () => st.saves++, onChange: (t) => st.changed.push(t) });
  return { st, todos };
}

test('add, list oldest first per thread, has', () => {
  const { todos, st } = make();
  const a = todos.add('t1', 'one');
  const b = todos.add('t2', 'two');
  const c = todos.add('t1', 'three');
  assert.deepEqual(
    todos.list('t1').map((i) => i.id),
    [a, c],
  );
  assert.equal(todos.list().length, 3);
  assert.ok(todos.has(b));
  assert.equal(st.saves, 3);
  assert.deepEqual(st.changed, ['t1', 't2', 't1']);
});

test('complete moves to done list; double complete fails', () => {
  const { todos } = make();
  const a = todos.add('t1', 'x');
  assert.ok(todos.complete(a));
  assert.ok(!todos.complete(a));
  assert.ok(!todos.has(a));
  assert.equal(todos.list('t1').length, 0);
  assert.deepEqual(
    todos.list('t1', true).map((i) => i.id),
    [a],
  );
  assert.ok(!todos.complete(999));
});

test('recent keeps completed for an hour, then drops them from the board but not from done list', () => {
  const { todos, st } = make();
  const a = todos.add('t1', 'a');
  const b = todos.add('t1', 'b');
  todos.complete(a);
  assert.equal(todos.recent().length, 2);
  st.t += 3_599_000;
  assert.equal(todos.recent().length, 2);
  st.t += 2_000;
  assert.deepEqual(
    todos.recent().map((i) => i.id),
    [b],
  );
  assert.equal(todos.list('t1', true).length, 1);
});

test('reopen undoes completion and only works on done items', () => {
  const { todos } = make();
  const a = todos.add('t1', 'a');
  assert.ok(!todos.reopen(a));
  todos.complete(a);
  assert.ok(todos.reopen(a));
  assert.ok(todos.has(a));
  assert.equal(todos.snapshot().items[0]!.done, undefined);
  assert.ok(!todos.reopen(404));
});

test('dropThread removes only that thread; restored state continues ids', () => {
  const { todos } = make();
  todos.add('t1', 'a');
  todos.add('t2', 'b');
  todos.dropThread('t1');
  assert.deepEqual(
    todos.list().map((i) => i.threadId),
    ['t2'],
  );
  const again = new Todos({ ...todos.snapshot() });
  assert.equal(again.add('t2', 'c'), 3);
});

test('nextId defaults from the highest stored id', () => {
  const t = new Todos({ items: [{ id: 7, threadId: 'x', text: 'a', created: 1 }] });
  assert.equal(t.add('x', 'b'), 8);
});

test('done to-dos older than a month are dropped; recent done and open ones stay', () => {
  const day = 24 * 3_600_000;
  let now = 100 * day;
  const t = new Todos({ now: () => now });
  const old = t.add('main', 'old');
  const fresh = t.add('main', 'fresh');
  const open = t.add('main', 'open');
  t.complete(old);
  now += 20 * day;
  t.complete(fresh);
  now += 15 * day; // old finished 35 days ago, fresh 15
  t.add('main', 'trigger');
  assert.deepEqual(
    t.list('main', true).map((i) => i.id),
    [fresh],
  );
  assert.ok(t.has(open));
});
