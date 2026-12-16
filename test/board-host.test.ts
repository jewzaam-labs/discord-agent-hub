import assert from 'node:assert/strict';
import test from 'node:test';
import { hostRows, hostUpdate, openTarget, type HostRow } from '../src/web/public/host.js';

const row = (id: string, n: number, asking = false): HostRow => ({ id, name: 'T-' + id, n, asking });

test('host update: the first report is a baseline without toasts', () => {
  const r = hostUpdate(null, [row('main', 0), row('a', 3, true)]);
  assert.deepEqual(r.msg, { type: 'update', total: 3, asking: 1, notices: [] });
});

test('host update: toasts only for increases and new questions', () => {
  const first = hostUpdate(null, [row('main', 0), row('a', 1), row('b', 0)]);
  const r = hostUpdate(first.snap, [row('main', 0), row('a', 3), row('b', 0, true), row('c', 1)]);
  assert.deepEqual(r.msg?.notices, [
    { id: 'a', title: 'T-a', body: '2 new messages' },
    { id: 'b', title: 'T-b', body: 'Needs your answer' },
    { id: 'c', title: 'T-c', body: '1 new message' },
  ]);
  assert.equal(r.msg?.total, 4);
});

test('host update: reading a thread and an unchanged question raise nothing', () => {
  const first = hostUpdate(null, [row('a', 2, true)]);
  const r = hostUpdate(first.snap, [row('a', 0, true)]);
  assert.deepEqual(r.msg?.notices, []);
  assert.equal(r.msg.total, 0);
});

test('host update: an unchanged report posts nothing, a changed count does', () => {
  const first = hostUpdate(null, [row('a', 2), row('b', 0, true)]);
  assert.equal(hostUpdate(first.snap, [row('a', 2), row('b', 0, true)]).msg, null);
  assert.equal(hostUpdate(first.snap, [row('a', 1), row('b', 0, true)]).msg?.total, 1);
  assert.equal(hostUpdate(first.snap, [row('a', 2), row('b', 0, false)]).msg?.asking, 0);
});

test('host rows: Main first, icons stripped, the open thread of a visible window is not asking', () => {
  const sessions = [
    { id: 'a', name: '⏳ A', asking: true },
    { id: 'b', name: 'B', asking: true },
  ];
  const rows = hostRows(
    sessions,
    (id) => (id === 'b' ? 2 : 0),
    'a',
    true,
    (s) => s.replace('⏳ ', ''),
  );
  assert.deepEqual(rows, [
    { id: 'main', name: 'Main', n: 0, asking: false },
    { id: 'a', name: 'A', n: 0, asking: false },
    { id: 'b', name: 'B', n: 2, asking: true },
  ]);
  assert.equal(
    hostRows(
      sessions,
      () => 0,
      'a',
      false,
      (s) => s,
    )[1]?.asking,
    true,
  );
});

test('open target: only known threads and Main, only well-formed messages', () => {
  const s = [{ id: 'a' }];
  assert.equal(openTarget({ type: 'open', id: 'a' }, s), 'a');
  assert.equal(openTarget({ type: 'open', id: 'main' }, s), 'main');
  assert.equal(openTarget({ type: 'open', id: 'zzz' }, s), null);
  assert.equal(openTarget({ type: 'open', id: 5 }, s), null);
  assert.equal(openTarget({ type: 'other', id: 'a' }, s), null);
  assert.equal(openTarget(null, s), null);
});
