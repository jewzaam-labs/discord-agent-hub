import assert from 'node:assert/strict';
import test from 'node:test';
import { hostUpdate, type HostRow } from '../src/web/public/host.js';

const row = (id: string, n: number, asking = false): HostRow => ({ id, name: 'T-' + id, n, asking });

test('host update: the first report is a baseline without toasts', () => {
  const r = hostUpdate(null, [row('main', 0), row('a', 3, true)]);
  assert.deepEqual(r.msg, { type: 'update', total: 3, asking: 1, notices: [] });
});

test('host update: toasts only for increases and new questions', () => {
  const first = hostUpdate(null, [row('main', 0), row('a', 1), row('b', 0)]);
  const r = hostUpdate(first.snap, [row('main', 0), row('a', 3), row('b', 0, true), row('c', 1)]);
  assert.deepEqual(r.msg.notices, [
    { id: 'a', title: 'T-a', body: '2 new messages' },
    { id: 'b', title: 'T-b', body: 'Needs your answer' },
    { id: 'c', title: 'T-c', body: '1 new message' },
  ]);
  assert.equal(r.msg.total, 4);
});

test('host update: reading a thread and an unchanged question raise nothing', () => {
  const first = hostUpdate(null, [row('a', 2, true)]);
  const r = hostUpdate(first.snap, [row('a', 0, true)]);
  assert.deepEqual(r.msg.notices, []);
  assert.equal(r.msg.total, 0);
});
