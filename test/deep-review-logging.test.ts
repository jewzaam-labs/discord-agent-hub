import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Schedules } from '../src/service/schedules.ts';
import { normalizeState } from '../src/service/state.ts';

test('normalizeState warns about malformed threads, folders, groups and pending finals', () => {
  const warns: string[] = [];
  normalizeState(
    {
      threads: { a: 5, b: { name: 'ok' } },
      folders: { x: 1 },
      groups: [{ id: 'g' }, null],
      pendingFinals: { t: 'x', u: [{ text: 1 }] },
    },
    (m) => warns.push(m),
  );
  assert.equal(warns.length, 4, JSON.stringify(warns));
  assert.ok(warns.every((w) => /dropped \d+ malformed/.test(w)));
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
