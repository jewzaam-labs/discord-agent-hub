import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readQuota } from '../src/service/quota.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const NOW = Date.parse('2026-12-12T12:00:00Z');

function file(content: string, ageMs = 0, name = 'q.json') {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, content);
  fs.utimesSync(f, new Date(NOW - ageMs), new Date(NOW - ageMs));
  return f;
}

test('quota: valid file', () => {
  const f = file(JSON.stringify({ percentLeft: 42, resetsAt: '2026-12-15T00:00:00Z', label: '7-day' }));
  assert.deepEqual(readQuota(f, NOW), {
    percentLeft: 42,
    resetsAt: Date.parse('2026-12-15T00:00:00Z'),
    label: '7-day',
  });
});
test('quota: defaults, clamping, BOM, numeric resets (seconds and ms)', () => {
  assert.deepEqual(readQuota(file('﻿{"percentLeft":150}'), NOW), { percentLeft: 100, resetsAt: null, label: '7-day' });
  assert.equal(readQuota(file('{"percentLeft":-5}'), NOW)?.percentLeft, 0);
  assert.equal(readQuota(file('{"percentLeft":5,"resetsAt":1800000000}'), NOW)?.resetsAt, 1_800_000_000_000);
  assert.equal(readQuota(file('{"percentLeft":5,"resetsAt":1800000000000}'), NOW)?.resetsAt, 1_800_000_000_000);
  assert.equal(readQuota(file('{"percentLeft":5,"resetsAt":"garbage","label":"  "}'), NOW)?.resetsAt, null);
  assert.equal(readQuota(file('{"percentLeft":5,"label":"5-hour"}'), NOW)?.label, '5-hour');
});
test('quota: null for missing, stale, invalid, unreadable', () => {
  assert.equal(readQuota(undefined, NOW), null);
  assert.equal(readQuota(path.join(tmp, 'nope.json'), NOW), null);
  assert.equal(readQuota(file('{"percentLeft":"5"}'), NOW), null);
  assert.equal(readQuota(file('{"percentLeft":null}'), NOW), null);
  assert.equal(readQuota(file('null'), NOW), null);
  assert.equal(readQuota(file('{oops'), NOW), null);
  assert.equal(readQuota(tmp, NOW), null);
});
test('quota: a stale file keeps the last known value, marked with asOf, until its window has reset', () => {
  const old = 15 * 60_000 + 1000;
  const live = readQuota(file('{"percentLeft":5}', 14 * 60_000), NOW);
  assert.equal(live?.asOf, undefined);
  const stale = readQuota(file('{"percentLeft":5,"resetsAt":"2026-12-15T00:00:00Z"}', old), NOW);
  assert.equal(stale?.percentLeft, 5);
  assert.equal(stale?.asOf, NOW - old);
  assert.equal(readQuota(file('{"percentLeft":5}', 3 * 86_400_000), NOW)?.asOf, NOW - 3 * 86_400_000);
  assert.equal(readQuota(file('{"percentLeft":5,"resetsAt":"2026-12-12T11:00:00Z"}', old), NOW), null);
  assert.notEqual(readQuota(file('{"percentLeft":5,"resetsAt":"2026-12-12T11:00:00Z"}', 0), NOW), null);
});
test('quota: read and parse failures are logged, stale files are not', () => {
  const rec: unknown[][] = [];
  const log = recordingLogger(rec);
  readQuota(path.join(tmp, 'missing.json'), NOW, log);
  readQuota(file('{not json', 0, 'bad.json'), NOW, log);
  readQuota(file('{"percentLeft":"5"}', 0, 'str.json'), NOW, log);
  readQuota(file('{"percentLeft":5}', 15 * 60_000 + 1000, 'old.json'), NOW, log);
  readQuota(file('{"percentLeft":5}', 0, 'ok.json'), NOW, log);
  const logs = rec.map((a) => String(a[0]));
  assert.equal(logs.length, 3);
  assert.match(logs[0]!, /missing\.json: ENOENT/);
  assert.match(logs[1]!, /bad\.json: /);
  assert.match(logs[2]!, /str\.json: percentLeft must be a finite number/);
});

test('quota: windowHours becomes windowMs; a missing or invalid one is left out', () => {
  const ok = readQuota(
    file(JSON.stringify({ percentLeft: 42, resetsAt: '2026-12-15T00:00:00Z', windowHours: 168 })),
    NOW,
  );
  assert.equal(ok?.windowMs, 168 * 3_600_000);
  assert.equal(readQuota(file(JSON.stringify({ percentLeft: 42, windowHours: -1 })), NOW)?.windowMs, undefined);
  assert.equal(readQuota(file(JSON.stringify({ percentLeft: 42, windowHours: 'x' })), NOW)?.windowMs, undefined);
});

test('quota: optional fiveHour window, same validation; invalid or reset-while-stale is left out, the main window stays', () => {
  const five = { percentLeft: 38, resetsAt: '2026-12-12T14:10:00Z', label: '5-hour', windowHours: 5 };
  const base = { percentLeft: 81, resetsAt: '2026-12-15T00:00:00Z', windowHours: 168 };
  const q = readQuota(file(JSON.stringify({ ...base, fiveHour: five })), NOW);
  assert.deepEqual(q?.fiveHour, {
    percentLeft: 38,
    resetsAt: Date.parse('2026-12-12T14:10:00Z'),
    label: '5-hour',
    windowMs: 5 * 3_600_000,
  });
  assert.equal(readQuota(file(JSON.stringify(base)), NOW)?.fiveHour, undefined, 'absent stays absent');
  assert.equal(readQuota(file(JSON.stringify({ ...base, fiveHour: null })), NOW)?.fiveHour, undefined);
  assert.equal(readQuota(file(JSON.stringify({ ...base, fiveHour: { percentLeft: 'x' } })), NOW)?.fiveHour, undefined);
  assert.equal(
    readQuota(file(JSON.stringify({ ...base, fiveHour: { percentLeft: 150 } })), NOW)?.fiveHour?.percentLeft,
    100,
  );
  assert.equal(
    readQuota(file(JSON.stringify({ ...base, fiveHour: { percentLeft: 5 } })), NOW)?.fiveHour?.label,
    '5-hour',
  );
  const old = 15 * 60_000 + 1000;
  const reset = { ...five, resetsAt: '2026-12-12T11:00:00Z' };
  const stale = readQuota(file(JSON.stringify({ ...base, fiveHour: reset }), old), NOW);
  assert.equal(stale?.fiveHour, undefined, 'a stale 5-hour window that has reset is dropped');
  assert.equal(stale?.percentLeft, 81, 'the 7-day window is kept');
  assert.notEqual(readQuota(file(JSON.stringify({ ...base, fiveHour: five }), old), NOW)?.fiveHour, undefined);
});
