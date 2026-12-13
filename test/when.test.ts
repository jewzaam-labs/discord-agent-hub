import test from 'node:test';
import assert from 'node:assert/strict';
import { etInstant, fmtDue, parseWhen } from '../src/util/when.ts';

const NOW = Date.UTC(2026, 11, 11, 18, 0); // Fri 2026-12-11 1:00 PM EST

test('etInstant winter and summer offsets', () => {
  assert.equal(etInstant(2026, 12, 11, 15, 30), Date.UTC(2026, 11, 11, 20, 30));
  assert.equal(etInstant(2026, 7, 4, 9, 0), Date.UTC(2026, 6, 4, 13, 0));
});

test('etInstant spring-forward gap gives the first valid minute after it', () => {
  assert.equal(etInstant(2026, 3, 8, 2, 30), Date.UTC(2026, 2, 8, 7, 0)); // 3:00 EDT
  assert.equal(etInstant(2026, 3, 8, 3, 0), Date.UTC(2026, 2, 8, 7, 0));
});

test('etInstant fall-back ambiguity gives the first instant', () => {
  assert.equal(etInstant(2026, 11, 1, 1, 30), Date.UTC(2026, 10, 1, 5, 30)); // EDT, not EST (06:30Z)
});

test('fmtDue', () => {
  assert.equal(fmtDue(Date.UTC(2026, 11, 11, 20, 30)), 'Fri 2026-12-11 3:30 PM ET');
  assert.equal(fmtDue(etInstant(2026, 12, 12, 0, 5)), 'Sat 2026-12-12 12:05 AM ET');
  assert.equal(fmtDue(etInstant(2026, 12, 12, 12, 0)), 'Sat 2026-12-12 12:00 PM ET');
});

test('durations for in and remind', () => {
  assert.deepEqual(parseWhen('in', '1h30m check build', NOW), { due: NOW + 5_400_000, text: 'check build' });
  assert.deepEqual(parseWhen('remind', '10m call', NOW), { due: NOW + 600_000, text: 'call' });
  assert.deepEqual(parseWhen('in', '30s go', NOW), { due: NOW + 30_000, text: 'go' });
});

test('in errors', () => {
  assert.match((parseWhen('in', '3pm x', NOW) as { error: string }).error, /duration/);
  assert.match((parseWhen('in', '10m', NOW) as { error: string }).error, /message/);
  assert.match((parseWhen('in', '', NOW) as { error: string }).error, /time and a message/);
  assert.match((parseWhen('in', '10m   ', NOW) as { error: string }).error, /message/);
});

test('at: clock times, noon, midnight, rolls to tomorrow when passed', () => {
  assert.deepEqual(parseWhen('at', '3:30pm standup', NOW), { due: etInstant(2026, 12, 11, 15, 30), text: 'standup' });
  assert.deepEqual(parseWhen('at', '10am standup', NOW), { due: etInstant(2026, 12, 12, 10, 0), text: 'standup' });
  assert.deepEqual(parseWhen('at', 'noon lunch', NOW), {
    due: etInstant(2026, 12, 11, 12, 0) + 86_400_000,
    text: 'lunch',
  });
  assert.deepEqual(parseWhen('at', 'midnight x', NOW), { due: etInstant(2026, 12, 12, 0, 0), text: 'x' });
  assert.deepEqual(parseWhen('at', '12am x', NOW), { due: etInstant(2026, 12, 12, 0, 0), text: 'x' });
  assert.deepEqual(parseWhen('at', '12pm x', NOW), { due: etInstant(2026, 12, 12, 12, 0), text: 'x' });
});

test('at: am/pm is required', () => {
  assert.match((parseWhen('at', '10 x', NOW) as { error: string }).error, /needs am\/pm, e\.g\. 10am/);
  assert.match((parseWhen('at', '10:30 x', NOW) as { error: string }).error, /e\.g\. 10:30am/);
  assert.match((parseWhen('at', '2026-12-20 10 x', NOW) as { error: string }).error, /needs am\/pm/);
});

test('at: invalid clock values and unknown tokens', () => {
  assert.match((parseWhen('at', '13pm x', NOW) as { error: string }).error, /not a valid time/);
  assert.match((parseWhen('at', '0am x', NOW) as { error: string }).error, /not a valid time/);
  assert.match((parseWhen('at', '10:75am x', NOW) as { error: string }).error, /not a valid time/);
  assert.match((parseWhen('at', 'tomorrow x', NOW) as { error: string }).error, /takes a time like/);
  assert.match((parseWhen('remind', 'later x', NOW) as { error: string }).error, /a duration \(10m\) or/);
});

test('at: a time with no message', () => {
  assert.match((parseWhen('at', '3pm', NOW) as { error: string }).error, /message after the time/);
});

test('dates: with time, date only defaults to 8am and keeps the first word in the text', () => {
  assert.deepEqual(parseWhen('at', '2026-12-20 10am go', NOW), { due: etInstant(2026, 12, 20, 10, 0), text: 'go' });
  assert.deepEqual(parseWhen('at', '2026-12-20 write report', NOW), {
    due: etInstant(2026, 12, 20, 8, 0),
    text: 'write report',
  });
  assert.match((parseWhen('at', '2026-12-20', NOW) as { error: string }).error, /message after the time/);
});

test('dates: past and invalid are errors', () => {
  assert.match((parseWhen('at', '2026-12-10 9am x', NOW) as { error: string }).error, /is already past/);
  assert.match((parseWhen('at', '2026-02-30 9am x', NOW) as { error: string }).error, /not a valid date/);
  assert.match((parseWhen('remind', '2026-13-01 9am x', NOW) as { error: string }).error, /not a valid date/);
});

test('at on a DST day lands on the right instant', () => {
  const now = Date.UTC(2026, 2, 7, 17, 0); // Sat 2026-03-07 noon EST
  assert.deepEqual(parseWhen('at', '2026-03-08 2:30am x', now), { due: Date.UTC(2026, 2, 8, 7, 0), text: 'x' });
  assert.deepEqual(parseWhen('at', '2026-03-08 8am x', now), { due: Date.UTC(2026, 2, 8, 12, 0), text: 'x' }); // EDT
});

test('durations above 366 days are rejected', () => {
  assert.match((parseWhen('in', '99999999h x', NOW) as { error: string }).error, /at most 366 days/);
  assert.match((parseWhen('remind', '8784h1m x', NOW) as { error: string }).error, /at most 366 days/);
  assert.deepEqual(parseWhen('in', '8784h x', NOW), { due: NOW + 8784 * 3_600_000, text: 'x' });
});
