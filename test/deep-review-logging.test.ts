import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Schedules } from '../src/service/schedules.ts';
import { normalizeState } from '../src/service/state.ts';

test('normalizeState warns about malformed threads, folders and groups', () => {
  const warns: string[] = [];
  normalizeState(
    {
      threads: { a: 5, b: { name: 'ok' } },
      folders: { x: 1 },
      groups: [{ id: 'g' }, null],
    },
    (m) => warns.push(m),
  );
  assert.equal(warns.length, 3, JSON.stringify(warns));
  assert.ok(warns.every((w) => /dropped \d+ malformed/.test(w)));
});

test('an old hub.json with pendingFinals still loads and the key is ignored', () => {
  const warns: string[] = [];
  const s = normalizeState(
    { threads: { a: { name: 'A' } }, pendingFinals: { a: [{ text: 'x', mention: true }], b: 'junk' } },
    (m) => warns.push(m),
  );
  assert.equal(s.threads['a']?.name, 'A');
  assert.ok(!('pendingFinals' in s));
  assert.deepEqual(warns, []);
});

test('a dropped schedule item is logged', async () => {
  const logs: unknown[][] = [];
  const clock = { now: () => 1000, setTimeout: (() => ({ unref() {} })) as unknown as typeof setTimeout, clearTimeout };
  const s = new Schedules({ fire: async () => 'drop', clock, log: recordingLogger(logs) });
  s.add({ kind: 'remind', threadId: 'gone', due: 1, text: 'x' });
  await s.tick();
  assert.ok(
    logs.some((l) => l[0] === 'schedule dropped'),
    JSON.stringify(logs),
  );
});
