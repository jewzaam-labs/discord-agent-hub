import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CUT,
  RETRY_MS,
  makeCutter,
  retryable,
  voiceUrl,
  planLive,
  voiceChipLabel,
  rowState,
} from '../src/web/public/voice.js';

// feeds the cutter one reading per 100 ms: [level, ms] runs; returns the time of the first cut (or -1)
function firstCut(runs: [number, number][]): number {
  const c = makeCutter();
  let t = 0;
  for (const [level, ms] of runs)
    for (let i = 0; i < ms / 100; i++) {
      t += 100;
      if (c.step(level, t, 1_000_000 + t)) return t;
    }
  return -1;
}

test('cutter: 1 s of silence cuts only once the segment holds 10 s of audio', () => {
  assert.equal(
    firstCut([
      [0.3, 3000],
      [0, 5000],
    ]),
    -1,
    'under 10 s: no cut however quiet',
  );
  assert.equal(
    firstCut([
      [0.3, 9000],
      [0.01, 2000],
    ]),
    10100,
    'cut when the segment reaches 10 s inside the silence',
  );
  assert.equal(
    firstCut([
      [0.3, 12000],
      [0.01, 1100],
    ]),
    13100,
  );
  assert.equal(
    firstCut([
      [0.3, 12000],
      [0.01, 900],
      [0.3, 100],
      [0.01, 900],
    ]),
    -1,
    'speech resets the silence',
  );
  assert.equal(firstCut([[0.3, 20000]]), -1, 'no silence, no cut');
  assert.equal(
    firstCut([
      [0.3, 12000],
      [CUT.level, 3000],
    ]),
    -1,
    'the threshold itself counts as sound',
  );
});

test('cutter: a long monologue is cut at 120 s without silence; reset forgets the silence', () => {
  assert.equal(firstCut([[0.5, 200000]]), 120000);
  const c = makeCutter();
  assert.equal(c.step(0, 15000, 0), false);
  c.reset();
  assert.equal(c.step(0, 15500, 600), false);
  assert.equal(c.step(0, 16100, 1700), true);
});

test('retry rules and urls', () => {
  assert.deepEqual(RETRY_MS, [1000, 3000, 10000]);
  assert.deepEqual([0, 408, 429, 500, 502].map(retryable), [true, true, true, true, true]);
  assert.deepEqual([400, 401, 403, 404, 413, 415].map(retryable), [false, false, false, false, false, false]);
  assert.equal(
    voiceUrl('part', 't 1', 'abcd-1', { n: '2', mime: 'audio/webm;codecs=opus' }),
    '/api/voice/part?threadId=t+1&rid=abcd-1&n=2&mime=audio%2Fwebm%3Bcodecs%3Dopus',
  );
  assert.equal(voiceUrl('finish', 't1', 'abcd', { parts: '3' }), '/api/voice/finish?threadId=t1&rid=abcd&parts=3');
});

test('planLive numbers orphan segments after the stored parts, chunks in index order', () => {
  const rows = [
    { seg: 3, idx: 1 },
    { seg: 2, idx: 0 },
    { seg: 3, idx: 0 },
    { seg: 2, idx: 1 },
  ];
  const plan = planLive(rows, 5);
  assert.deepEqual(
    plan.map((p) => [p.n, p.seg, p.rows.map((r) => r.idx)]),
    [
      [5, 2, [0, 1]],
      [6, 3, [0, 1]],
    ],
  );
  assert.deepEqual(planLive([], 5), []);
});

test('voice chip: label and row dot', () => {
  assert.equal(voiceChipLabel(1, 0), '1 voice message transcribing');
  assert.equal(voiceChipLabel(3, 1), '2 voice messages transcribing, 1 recording now');
  assert.equal(voiceChipLabel(1, 1), '1 recording now');
  assert.equal(voiceChipLabel(0, 0), '');
  assert.equal(voiceUrl('start', 't1', 'abcd'), '/api/voice/start?threadId=t1&rid=abcd');
  assert.equal(rowState('idle', 1), 'running');
  assert.equal(rowState('stopped', 2), 'running');
  assert.equal(rowState('pending', 1), 'pending');
  assert.equal(rowState('idle', 0), 'idle');
});
