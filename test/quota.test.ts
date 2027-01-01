import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pollQuotaPrometheus, quotaFromPrometheus, readQuota } from '../src/service/quota.ts';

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

const T = NOW / 1000;
const series = (name: string, value: number, window?: string) => ({
  metric: { __name__: name, ...(window ? { window } : {}), job: 'automated-review-quota' },
  value: [T, String(value)],
});
const prom = (collected = T - 60, drop = '') => ({
  status: 'success',
  data: {
    resultType: 'vector',
    result: [
      series('claude_quota_utilization_ratio', 0.25, 'five_hour'),
      series('claude_quota_utilization_ratio', 0.95, 'seven_day'),
      series('claude_quota_resets_timestamp_seconds', T + 3600, 'five_hour'),
      series('claude_quota_resets_timestamp_seconds', T + 86400, 'seven_day'),
      series('claude_quota_last_collection_timestamp_seconds', collected),
    ].filter((r) => !(drop && `${r.metric.__name__}|${r.metric.window ?? ''}` === drop)),
  },
});

test('quotaFromPrometheus: both windows', () => {
  const q = quotaFromPrometheus(prom(), NOW);
  assert.ok(q && q.fiveHour);
  const { percentLeft: p7, fiveHour: f, ...rest } = q;
  const { percentLeft: p5, ...frest } = f;
  assert.ok(Math.abs(p7 - 5) < 1e-9 && Math.abs(p5 - 75) < 1e-9);
  assert.deepEqual(rest, { resetsAt: NOW + 86_400_000, label: '7-day', windowMs: 168 * 3_600_000 });
  assert.deepEqual(frest, { resetsAt: NOW + 3_600_000, label: '5-hour', windowMs: 5 * 3_600_000 });
});
test('quotaFromPrometheus: no five_hour, stale collection, missing seven_day, garbage', () => {
  assert.equal(quotaFromPrometheus(prom(T - 60, 'claude_quota_utilization_ratio|five_hour'), NOW)?.fiveHour, undefined);
  assert.equal(quotaFromPrometheus(prom(T - 16 * 60), NOW), null);
  assert.equal(quotaFromPrometheus(prom(T - 60, 'claude_quota_utilization_ratio|seven_day'), NOW), null);
  assert.equal(quotaFromPrometheus(prom(T - 60, 'claude_quota_last_collection_timestamp_seconds|'), NOW), null);
  assert.equal(quotaFromPrometheus({ status: 'error' }, NOW), null);
  assert.equal(quotaFromPrometheus(null, NOW), null);
});
test('pollQuotaPrometheus: queries the API, keeps the last good value until it is stale', async () => {
  let t = NOW;
  let ok = true;
  const urls: string[] = [];
  const fetchImpl = (async (u: string) => {
    urls.push(u);
    return ok ? Response.json(prom(t / 1000 - 10)) : new Response('', { status: 500 });
  }) as unknown as typeof fetch;
  const warns: string[] = [];
  const p = pollQuotaPrometheus(
    'http://prom:9090/',
    { warn: (m) => void warns.push(m) },
    { fetchImpl, now: () => t, intervalMs: 3_600_000 },
  );
  await p.refresh();
  assert.ok(urls[0]?.startsWith('http://prom:9090/api/v1/query?query=%7B__name__%3D~'));
  assert.equal(p.get()?.label, '7-day');
  ok = false;
  await p.refresh();
  assert.match(warns.at(-1) ?? '', /HTTP 500/);
  assert.equal(p.get()?.label, '7-day');
  t += 16 * 60_000;
  assert.equal(p.get(), null);
  p.stop();
});

test('quotaFromPrometheus: each silent-null case warns once', () => {
  const warnsFor = (body: unknown) => {
    const w: string[] = [];
    assert.equal(quotaFromPrometheus(body, NOW, { warn: (m) => void w.push(m) }), null);
    return w;
  };
  assert.match(warnsFor({ status: 'error' }).join(), /not a successful query result/);
  assert.match(warnsFor({ status: 'success', data: { result: 'x' } }).join(), /not a successful query result/);
  assert.match(warnsFor(null).join(), /not a successful query result/);
  assert.match(
    warnsFor(prom(T - 60, 'claude_quota_last_collection_timestamp_seconds|')).join(),
    /no claude_quota_last_collection/,
  );
  assert.match(warnsFor(prom(T - 16 * 60)).join(), /older than 15 minutes/);
  assert.match(
    warnsFor(prom(T - 60, 'claude_quota_utilization_ratio|seven_day')).join(),
    /no claude_quota_utilization_ratio/,
  );
});
test('quotaFromPrometheus: duplicate series take the newest sample and warn', () => {
  const b = prom();
  const old = series('claude_quota_utilization_ratio', 0.5, 'seven_day');
  old.value = [T - 100, '0.5'];
  b.data.result.unshift(old);
  b.data.result.push({ ...series('claude_quota_utilization_ratio', 0.1, 'seven_day'), value: [T - 200, '0.1'] });
  const w: string[] = [];
  const q = quotaFromPrometheus(b, NOW, { warn: (m) => void w.push(m) });
  assert.ok(q && Math.abs(q.percentLeft - 5) < 1e-9); // 0.95 has the newest timestamp
  assert.match(w.join(), /duplicate/);
});
test('pollQuotaPrometheus: a non-JSON 200 body warns', async () => {
  const w: string[] = [];
  const p = pollQuotaPrometheus(
    'http://prom:9090',
    { warn: (m) => void w.push(m) },
    { fetchImpl: (async () => new Response('<html>')) as unknown as typeof fetch, intervalMs: 3_600_000 },
  );
  await p.refresh();
  assert.match(w.join(), /not a successful query result/);
  assert.equal(p.get(), null);
  p.stop();
});
