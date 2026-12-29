import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fmtCountdown,
  fmtAgo,
  prsByThread,
  ofThread,
  foldApproved,
  canDismiss,
  hideQueuedReady,
  questionFirst,
  chipUrls,
  quotaBar,
  shortLabel,
  splitAnswer,
  stripIcons,
  recExt,
  fmtMb,
} from '../src/web/public/format.js';
test('fmtCountdown matches the mock', () => {
  assert.deepEqual(fmtCountdown(97445), ['1d', '3h']);
  assert.deepEqual(fmtCountdown(25272), ['7h', '1m']);
  assert.deepEqual(fmtCountdown(3542), ['59m', '2s']);
  assert.deepEqual(fmtCountdown(45), ['0m', '45s']);
  assert.deepEqual(fmtCountdown(3600), ['1h', '0m']);
  assert.deepEqual(fmtCountdown(-5), ['0m', '0s']);
  assert.deepEqual(fmtCountdown(59.9), ['0m', '59s']);
});

test('fmtAgo uses the largest single unit', () => {
  assert.equal(fmtAgo(45_000), '45s');
  assert.equal(fmtAgo(6 * 60_000 + 59_000), '6m');
  assert.equal(fmtAgo(3_700_000), '1h');
  assert.equal(fmtAgo(3 * 86_400_000 + 5), '3d');
  assert.equal(fmtAgo(-1), '0s');
});

test('stripIcons removes leading pictographs only', () => {
  assert.equal(stripIcons('⏳ rule: apply'), 'rule: apply');
  assert.equal(stripIcons('\u{1F528} ⏳  name'), 'name');
  assert.equal(stripIcons('plain ⏳ mid'), 'plain ⏳ mid');
  assert.equal(stripIcons('2026 plan'), '2026 plan');
});

test('splitAnswer takes known labels out first, so commas in a label or in the Other text survive', () => {
  const L = ['A', 'Yes, always', 'Yes'];
  assert.deepEqual(splitAnswer('A, Yes, always', L), { chosen: ['Yes, always', 'A'], other: '' });
  assert.deepEqual(splitAnswer('Yes, my own, words', L), { chosen: ['Yes'], other: 'my own, words' });
  assert.deepEqual(splitAnswer('free text, with commas', L), { chosen: [], other: 'free text, with commas' });
  assert.deepEqual(splitAnswer('', L), { chosen: [], other: '' });
  assert.deepEqual(splitAnswer('Yes', ['Yes, always', 'Yes']), { chosen: ['Yes'], other: '' });
});

test('quotaBar: elapsed time inside the window, used quota, and over when usage is ahead of the clock', () => {
  const day = 86_400_000;
  const reset = 10 * day;
  const now = reset - 1.5 * day; // 1.5 of 7 days left: 78.57% elapsed
  const a = quotaBar(27, reset, 7 * day, now);
  assert.equal(Math.round(a.elapsed!), 79);
  assert.deepEqual([a.used, a.over], [73, false]);
  assert.equal(quotaBar(10, reset, 7 * day, now).over, true, '90% used at 79% of the time');
  assert.deepEqual(quotaBar(40, null, 7 * day, now), { elapsed: null, used: 60, over: false });
  assert.deepEqual(quotaBar(40, reset, null, now), { elapsed: null, used: 60, over: false });
  assert.equal(quotaBar(100, reset, 7 * day, reset + day).elapsed, 100, 'past the reset clamps');
});

test('shortLabel: 5-hour and 7-day become 5h and 7d, anything else is kept', () => {
  assert.deepEqual(['5-hour', '7-day', 'week', '30-Day'].map(shortLabel), ['5h', '7d', 'week', '30D']);
});

test('prsByThread: editing, pending, reviewing and ready PRs per thread; no thread means Main; dismissed is left out', () => {
  const c = (key: string, state: string, threadId?: string) => ({ key, state, ...(threadId ? { threadId } : {}) });
  const r = prsByThread([
    c('a#1', 'editing', 't1'),
    c('a#2', 'ready', 't1'),
    c('a#3', 'reviewing'),
    c('a#4', 'pending', 't1'),
    c('a#5', 'dismissed', 't2'),
    c('a#6', 'editing', 't1'),
  ]);
  assert.deepEqual(Object.keys(r).sort(), ['main', 't1']);
  assert.deepEqual(
    r.t1!.editing.map((x) => x.key),
    ['a#1', 'a#6'],
  );
  assert.deepEqual([r.t1!.ready.length, r.t1!.reviewing.length, r.t1!.pending.map((x) => x.key)], [1, 0, ['a#4']]);
  assert.equal(r.t2, undefined, 'a dismissed PR makes no entry');
  assert.deepEqual(
    r.main!.reviewing.map((x) => x.key),
    ['a#3'],
  );
});

test('foldApproved: an approved PR is a Ready card labelled approved, with the blocker after it; other cards are untouched', () => {
  const c = (key: string, state: string, tag: string, tone = 'g') => ({ key, state, tag, tone });
  const out = foldApproved([
    c('a#1', 'approved', 'ready to merge', 'pu'),
    c('a#2', 'approved', 'checks failing', 'pu'),
    c('a#3', 'ready', 'automated-review'),
  ]);
  assert.deepEqual(
    out.map((x) => [x.key, x.state, x.tag, x.tone]),
    [
      ['a#1', 'ready', 'approved', 'pu'],
      ['a#2', 'ready', 'approved · checks failing', 'pu'],
      ['a#3', 'ready', 'automated-review', 'g'],
    ],
  );
});

test('foldApproved: approved with a review still pending / reviewing is grouped by that label, not Ready', () => {
  const c = (key: string, inFlight: string) => ({
    key,
    state: 'approved',
    tag: 'ready to merge',
    tone: 'pu',
    inFlight,
  });
  assert.deepEqual(
    foldApproved([c('a#1', 'reviewing'), c('a#2', 'pending')]).map((x) => [x.state, x.tag]),
    [
      ['reviewing', 'approved · reviewing'],
      ['pending', 'approved · pending'],
    ],
  );
});

test('foldApproved: an in-flight approved card keeps the merge-blocking reason', () => {
  const [x] = foldApproved([{ key: 'a#1', state: 'approved', tag: 'merge conflict', tone: 'pu', inFlight: 'pending' }]);
  assert.equal(x?.tag, 'approved · pending · merge conflict');
});

test('voice recording helpers', () => {
  assert.equal(recExt('audio/mp4;codecs=mp4a.40.2'), '.m4a');
  assert.equal(recExt('audio/ogg;codecs=opus'), '.ogg');
  assert.equal(recExt('audio/webm;codecs=opus'), '.webm');
  assert.equal(recExt(''), '.webm');
  assert.equal(fmtMb(1572864), '1.5 MB');
});

test('ofThread: one thread, no id = all, missing thread = main', () => {
  const items = [{ threadId: 'a' }, { threadId: 'b' }, {}, { threadId: 'a' }];
  assert.equal(ofThread(items, 'a').length, 2);
  assert.equal(ofThread(items, 'main').length, 1);
  assert.equal(ofThread(items, 'zzz').length, 0);
  assert.equal(ofThread(items), items);
  assert.equal(ofThread(items, new Set(['a', 'main'])).length, 3);
  assert.equal(ofThread(items, new Set()).length, 0);
});

test('hideQueuedReady: a queued Ready PR is dropped, other states and unqueued Ready PRs stay', () => {
  const out = hideQueuedReady([
    { key: 'a#1', state: 'ready', queued: true },
    { key: 'a#2', state: 'ready' },
    { key: 'a#3', state: 'editing', queued: true },
  ]);
  assert.deepEqual(
    out.map((x) => x.key),
    ['a#2', 'a#3'],
  );
});

test('canDismiss: editing, pending, reviewing (the only way to stop a review) yes; ready, approved, dismissed, no-auto-review no', () => {
  const y = (state: string, tag = '') => canDismiss({ state, tag });
  assert.deepEqual([y('editing'), y('pending'), y('reviewing')], [true, true, true]);
  assert.deepEqual(
    [y('ready', 'ready to merge'), y('approved'), y('dismissed', 'dismissed'), y('dismissed', 'no auto review')],
    [false, false, false, false],
  );
});

test('chipUrls keeps only https GitHub PR urls', () => {
  const ok = 'https://github.com/acme/widgets/pull/7';
  assert.deepEqual(
    chipUrls([
      { url: ok },
      { url: 'javascript:alert(1)' },
      { url: 'http://github.com/acme/widgets/pull/8' },
      { url: 'https://evil.example/acme/widgets/pull/9' },
      { url: 'https://github.com/acme/widgets/issues/1' },
      {},
    ]),
    [ok],
  );
});

test('questionFirst: Ready question PRs move to the top, everything else keeps its order', () => {
  const out = questionFirst([
    { n: 1, state: 'ready', tag: 'review' },
    { n: 2, state: 'editing', tag: 'question' },
    { n: 3, state: 'ready', tag: 'question' },
    { n: 4, state: 'ready' },
    { n: 5, state: 'ready', tag: 'question' },
  ]);
  assert.deepEqual(
    out.map((c) => c.n),
    [3, 5, 1, 2, 4],
  );
});
