import { recordingLogger } from '../testkit/recording-logger.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPr,
  PrFeed,
  ghFetch,
  toRawPr,
  newPrCache,
  ghGraphql,
  GhError,
  ghIsMerged,
  PAGE,
  MAX_PAGES,
} from '../src/service/prs.ts';
import { trustedSources } from '../src/service/prs.ts';
import type { RawPr, PrOptions } from '../src/service/prs.ts';
import type { Run } from '../src/service/review.ts';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const iso = (agoMs: number) => new Date(NOW - agoMs).toISOString();
const MIN = 60_000;
const O: PrOptions = { githubUser: 'jewzaam', agentUser: 'thelenorith' };
const SHA = 'a'.repeat(40);

function pr(over: Partial<RawPr> = {}): RawPr {
  return {
    repo: 'jewzaam-labs/hub',
    number: 7,
    url: 'https://github.com/jewzaam-labs/hub/pull/7',
    title: 't',
    author: 'thelenorith',
    isDraft: false,
    headSha: SHA,
    updatedAt: iso(10 * MIN),
    pushedAt: iso(10 * MIN),
    reviewRequestedFrom: ['jewzaam'],
    checks: [{ name: 'automated-review', status: 'completed', conclusion: 'success' }],
    agentReview: { sha: SHA, findings: 0 },
    approvals: [{ login: 'jewzaam', sha: SHA }],
    ...over,
  };
}
const ok = (name = 'test') => ({ name, status: 'completed' as const, conclusion: 'success' });

const cases: [string, Partial<RawPr>, Record<string, unknown> | null][] = [
  ["the agent's draft is Editing", { isDraft: true }, { state: 'editing', tag: 'draft' }],
  ["the agent's approved draft is still Editing", { isDraft: true, reviewDecision: 'APPROVED' }, { state: 'editing' }],
  ['a draft that never asked for the owner is never shown', { isDraft: true, reviewRequestedFrom: [] }, null],
  [
    'a draft he was asked about earlier (draft dropped the request) is Editing',
    { isDraft: true, reviewRequestedFrom: [], everRequestedFrom: ['jewzaam'] },
    { state: 'editing', tag: 'draft' },
  ],
  ['agent PR with no request from the owner, ever: in no list', { reviewRequestedFrom: [], agentReview: null }, null],
  ['ready: clean agent review, stable', {}, { state: 'ready', tag: 'automated-review', tone: 'g' }],
  ['not requested from the user and not by the agent: hidden', { reviewRequestedFrom: [], author: 'someone' }, null],
  ['requested, other author: still ready', { author: 'dependabot[bot]' }, { state: 'ready' }],
  ['agent PR without a request, clean review: finished, hidden', { reviewRequestedFrom: [] }, null],
  [
    'the owner own PR with no request: follows the review flow',
    { author: 'jewzaam', reviewRequestedFrom: [] },
    { state: 'ready' },
  ],
  [
    'the owner own draft: Editing',
    { author: 'JewZaam', reviewRequestedFrom: [], isDraft: true },
    { state: 'editing', tag: 'draft' },
  ],
  ['user login compared case-insensitively', { reviewRequestedFrom: ['JewZaam'] }, { state: 'ready' }],
  [
    'no review at head: pending queued',
    { agentReview: null, checks: [] },
    { state: 'pending', tag: 'queued', tone: 'b' },
  ],
  [
    'review of an older sha: pending',
    { agentReview: { sha: 'b'.repeat(40), findings: 0 } },
    { state: 'pending', tag: 'queued' },
  ],
  [
    'check queued even with review at head: pending',
    { checks: [{ name: 'automated-review', status: 'queued', conclusion: null }] },
    { state: 'pending', tag: 'queued' },
  ],
  [
    'failed check, no review: pending',
    { agentReview: null, checks: [{ name: 'automated-review', status: 'completed', conclusion: 'failure' }] },
    { state: 'pending' },
  ],
  [
    'conflict, no review: skipped',
    { agentReview: null, mergeable: 'CONFLICTING' },
    { state: 'pending', tag: 'conflict, skipped', tone: 'y' },
  ],
  [
    'dirty merge state counts as conflict',
    { agentReview: null, mergeStateStatus: 'DIRTY' },
    { state: 'pending', tag: 'conflict, skipped' },
  ],
  [
    'conflict after a clean review of the head (stacked PR whose base moved): Editing, not Ready',
    { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', baseRef: 'claude/targets-on-sky' },
    { state: 'editing', tag: 'conflict', tone: 'y' },
  ],
  [
    'conflict after a review with findings still shows the conflict',
    { agentReview: { sha: SHA, findings: 2 }, mergeable: 'CONFLICTING' },
    { state: 'editing', tag: 'conflict' },
  ],
  [
    'reviewing: check in progress',
    {
      agentReview: null,
      checks: [{ name: 'automated-review', status: 'in_progress', conclusion: null, startedAt: iso(4 * MIN + 5000) }],
    },
    { state: 'reviewing', tag: 'reviewing', tone: 'b', detail: 'in review 4m' },
  ],
  [
    'reviewing without startedAt falls back to the push time',
    {
      agentReview: null,
      pushedAt: iso(9 * MIN),
      checks: [{ name: 'automated-review', status: 'in_progress', conclusion: null }],
    },
    { state: 'reviewing', tag: 'reviewing', detail: 'in review 9m' },
  ],
  [
    'editing: findings at head',
    { agentReview: { sha: SHA, findings: 3 }, author: 'thelenorith' },
    { state: 'editing', tag: '3 important/critical', tone: 'y', detail: 'updated 10m' },
  ],
  [
    'editing: sent back detail',
    { agentReview: { sha: SHA, findings: 1 }, sentBackAt: iso(22 * MIN) },
    { state: 'editing', detail: 'sent back 22m ago' },
  ],
  [
    'approval dismissed by a new push: back to pending',
    { reviewDecision: 'REVIEW_REQUIRED', agentReview: { sha: 'c'.repeat(40), findings: 0 } },
    { state: 'pending' },
  ],
  [
    'approved, green',
    { reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', checks: [ok(), ok('lint')] },
    { state: 'approved', tag: 'ready to merge', tone: 'pu', green: true, blocking: undefined },
  ],
  [
    'approved, failing check',
    {
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'UNSTABLE',
      checks: [ok(), { name: 'lint', status: 'completed', conclusion: 'failure' }],
    },
    { state: 'approved', tag: 'checks failing', blocking: 'checks failing', green: false },
  ],
  [
    'approved, cancelled check counts as failing',
    {
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      checks: [{ name: 'x', status: 'completed', conclusion: 'cancelled' }],
    },
    { blocking: 'checks failing', green: false },
  ],
  [
    'approved, behind base',
    { reviewDecision: 'APPROVED', mergeStateStatus: 'BEHIND', checks: [ok()] },
    { blocking: 'behind base', green: false },
  ],
  [
    'approved, conflict',
    { reviewDecision: 'APPROVED', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', checks: [ok()] },
    { blocking: 'conflict', green: false },
  ],
  [
    'approved, checks pending',
    {
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'BLOCKED',
      checks: [ok(), { name: 'build', status: 'in_progress', conclusion: null }],
    },
    { blocking: 'checks pending', green: false },
  ],
  [
    'approved, no checks, clean: green',
    { reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', checks: [] },
    { green: true },
  ],
  [
    'approved, skipped check passes',
    {
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      checks: [{ name: 's', status: 'completed', conclusion: 'skipped' }],
    },
    { green: true },
  ],
  [
    'approved, clean but unknown merge state: not green',
    { reviewDecision: 'APPROVED', mergeStateStatus: 'UNKNOWN', checks: [ok()] },
    { green: false },
  ],
  [
    'approved PR is shown even without a review request',
    { reviewDecision: 'APPROVED', reviewRequestedFrom: [], author: 'x', mergeStateStatus: 'CLEAN' },
    { state: 'approved' },
  ],
];
for (const [name, over, want] of cases)
  test(`classifyPr: ${name}`, () => {
    const got = classifyPr(pr(over), NOW, O);
    if (want === null) return assert.equal(got, null);
    assert.ok(got);
    for (const [k, v] of Object.entries(want)) assert.deepEqual((got as unknown as Record<string, unknown>)[k], v, k);
  });

test('classifyPr: a clean review of the current head is Ready at once, however fresh the PR', () => {
  const fresh = { updatedAt: iso(1000), pushedAt: iso(1000) };
  assert.equal(classifyPr(pr(fresh), NOW, O)?.state, 'ready');
});

test('classifyPr: fresh PRs keep their other states', () => {
  const fresh = { updatedAt: iso(1000), pushedAt: iso(1000) };
  assert.equal(classifyPr(pr({ ...fresh, agentReview: null }), NOW, O)?.state, 'pending');
  assert.equal(classifyPr(pr({ ...fresh, agentReview: { sha: SHA, findings: 2 } }), NOW, O)?.state, 'editing');
  assert.equal(classifyPr(pr({ ...fresh, reviewDecision: 'APPROVED' }), NOW, O)?.state, 'approved');
});

test('classifyPr: requiredChecks narrows what blocks', () => {
  const base: Partial<RawPr> = {
    reviewDecision: 'APPROVED',
    mergeStateStatus: 'CLEAN',
    checks: [ok('test'), { name: 'optional', status: 'completed', conclusion: 'failure' }],
  };
  assert.equal(classifyPr(pr(base), NOW, O)?.blocking, 'checks failing');
  const c = classifyPr(pr(base), NOW, { ...O, requiredChecks: ['test'] });
  assert.equal(c?.blocking, undefined);
  assert.equal(c?.green, true);
  assert.equal(classifyPr(pr(base), NOW, { ...O, requiredChecks: ['test', 'missing'] })?.blocking, 'checks pending');
});

test('PrFeed: orders states, then updatedAt desc; hides null', async () => {
  const list = [
    pr({ number: 1, updatedAt: iso(20 * MIN), reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', checks: [ok()] }),
    pr({ number: 2, updatedAt: iso(30 * MIN) }),
    pr({ number: 3, updatedAt: iso(40 * MIN), agentReview: null }),
    pr({ number: 4, updatedAt: iso(15 * MIN) }),
    pr({ number: 5, isDraft: true, reviewRequestedFrom: [] }),
    pr({ number: 6, agentReview: { sha: SHA, findings: 1 } }),
    pr({
      number: 8,
      agentReview: null,
      checks: [{ name: 'automated-review', status: 'in_progress', conclusion: null }],
    }),
  ];
  const f = new PrFeed({ ...O, fetch: async () => list, now: () => NOW });
  await f.poll();
  assert.deepEqual(
    f.cards().map((c) => [c.number, c.state]),
    [
      [4, 'ready'],
      [2, 'ready'],
      [3, 'pending'],
      [8, 'reviewing'],
      [6, 'editing'],
      [1, 'approved'],
    ],
  );
  assert.equal(f.cards()[0]?.key, 'jewzaam-labs/hub#4');
  assert.equal(f.cards()[0]?.updatedAt, NOW - 15 * MIN);
});

test('PrFeed: a PR that leaves the open list and is merged is announced once', async () => {
  const got: string[] = [];
  let cur: RawPr[] = [pr({})];
  const f = new PrFeed({
    ...O,
    fetch: async () => cur,
    now: () => NOW,
    isMerged: async () => true,
    onMerged: (p) => got.push(p.url),
  });
  await f.poll();
  assert.deepEqual(got, [], 'still open');
  cur = [];
  await f.poll();
  await f.poll();
  assert.equal(got.length, 1);
  assert.deepEqual(f.announced(), ['merged:jewzaam-labs/hub#7']);
});

test('PrFeed: a PR whose repo got archived leaves the search, is still OPEN on lookup, and is dropped without a merged notice', async () => {
  const got: string[] = [];
  let cur: RawPr[] = [pr({})];
  const run = (async () => ({ code: 0, stdout: 'OPEN\n', stderr: '', timedOut: false })) as unknown as Parameters<
    typeof ghIsMerged
  >[1];
  const f = new PrFeed({
    ...O,
    fetch: async () => cur,
    now: () => NOW,
    isMerged: (p) => ghIsMerged(p, run),
    onMerged: (p) => got.push(p.url),
  });
  await f.poll();
  cur = [];
  await f.poll();
  await f.poll();
  assert.deepEqual(got, []);
  assert.equal(f.cards().length, 0);
  assert.deepEqual(f.announced(), []);
});

test('PrFeed: a closed (not merged) PR, a failed merge check and an already announced merge are not announced', async () => {
  const got: number[] = [];
  const logs: string[] = [];
  let merged: boolean | Error = false;
  let cur: RawPr[] = [pr({})];
  const mk = (announced?: string[]) =>
    new PrFeed({
      ...O,
      fetch: async () => cur,
      now: () => NOW,
      announced,
      isMerged: async () => {
        if (merged instanceof Error) throw merged;
        return merged;
      },
      onMerged: (p) => got.push(p.number),
      log: { info: () => {}, warn: (_m: string, f?: { detail?: string }) => void logs.push(String(f?.detail)) },
    });
  const a = mk();
  await a.poll();
  cur = [];
  await a.poll();
  assert.deepEqual(got, []);

  cur = [pr({})];
  merged = new Error('gh down');
  const b = mk();
  await b.poll();
  cur = [];
  await b.poll();
  assert.deepEqual(got, []);
  assert.match(logs.join(' '), /merge check failed.*gh down/);

  cur = [pr({})];
  merged = true;
  const c = mk(['merged:jewzaam-labs/hub#7']);
  await c.poll();
  cur = [];
  await c.poll();
  assert.deepEqual(got, [], 'announced before a restart');
});

test('PrFeed: fetch error keeps previous cards and sets lastError; recovery clears it', async () => {
  let fail = false;
  let changes = 0;
  const f = new PrFeed({
    ...O,
    now: () => NOW,
    onChange: () => changes++,
    fetch: async () => {
      if (fail) throw new Error('gh failed: rate limited');
      return [pr()];
    },
  });
  await f.poll();
  assert.equal(f.cards().length, 1);
  assert.equal(f.lastError, null);
  fail = true;
  await f.poll();
  assert.equal(f.cards().length, 1);
  assert.equal(f.lastError, 'gh failed: rate limited');
  fail = false;
  await f.poll();
  assert.equal(f.lastError, null);
  assert.equal(changes, 3);
});

// ---------- ghFetch / toRawPr ----------
function gql(over: Record<string, unknown> = {}) {
  return {
    number: 7,
    url: 'https://github.com/jewzaam-labs/hub/pull/7',
    title: 'feat: x',
    isDraft: false,
    headRefOid: SHA,
    baseRefName: 'main',
    updatedAt: '2026-12-12T11:50:00Z',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    author: { login: 'thelenorith' },
    repository: { nameWithOwner: 'jewzaam-labs/hub' },
    reviewRequests: {
      nodes: [
        { requestedReviewer: { login: 'jewzaam' } },
        { requestedReviewer: { slug: 'core' } },
        null,
        { requestedReviewer: null },
      ],
    },
    commits: {
      nodes: [
        {
          commit: {
            committedDate: '2026-12-12T11:40:00Z',
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    __typename: 'CheckRun',
                    name: 'automated-review',
                    status: 'COMPLETED',
                    conclusion: 'SUCCESS',
                    startedAt: '2026-12-12T11:41:00Z',
                  },
                  { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null, startedAt: null },
                  { __typename: 'CheckRun', name: 'q', status: 'WAITING', conclusion: null, startedAt: null },
                  { __typename: 'StatusContext', context: 'ci/old', state: 'FAILURE' },
                  { __typename: 'StatusContext', context: 'ci/ok', state: 'SUCCESS' },
                  { __typename: 'StatusContext', context: 'ci/p', state: 'PENDING' },
                  null,
                ],
              },
            },
          },
        },
      ],
    },
    reviews: {
      nodes: [
        {
          body: 'Automated review on behalf of jewzaam\n#### C0: old',
          submittedAt: '2026-12-12T10:00:00Z',
          commit: { oid: 'f'.repeat(40) },
        },
        { body: 'LGTM', submittedAt: '2026-12-12T11:59:00Z', commit: { oid: SHA } },
        {
          body: 'Review generated with jewzaam-reviews\n#### C0: a\n#### I1: b\n#### S2: nit\ntext #### I9: not a header',
          submittedAt: '2026-12-12T11:45:00Z',
          commit: { oid: SHA },
        },
      ],
    },
    reviewThreads: {
      nodes: [
        { isResolved: false, comments: { nodes: [{ body: '#### I3: inline finding' }] } },
        { isResolved: true, comments: { nodes: [{ body: '#### I4: resolved' }] } },
        { isResolved: false, comments: { nodes: [{ body: '#### S5: suggestion' }] } },
        { isResolved: false, comments: { nodes: [{ body: 'human comment' }] } },
      ],
    },
    ...over,
  };
}

test('toRawPr: maps checks, requests and the latest automated review', () => {
  const r = toRawPr(gql() as never);
  assert.deepEqual(r.reviewRequestedFrom, ['jewzaam', 'core']);
  assert.deepEqual(r.agentReview, { sha: SHA, findings: 3, at: '2026-12-12T11:45:00Z' }); // 2 body headers + 1 open inline finding
  assert.deepEqual(
    r.checks.map((c) => [c.name, c.status, c.conclusion]),
    [
      ['automated-review', 'completed', 'success'],
      ['build', 'in_progress', null],
      ['q', 'queued', null],
      ['ci/old', 'completed', 'failure'],
      ['ci/ok', 'completed', 'success'],
      ['ci/p', 'in_progress', null],
    ],
  );
  assert.equal(r.pushedAt, '2026-12-12T11:40:00Z');
  assert.equal(r.repo, 'jewzaam-labs/hub');
  assert.equal(r.baseRef, 'main');
});

test('toRawPr: no marked review gives agentReview null; empty rollup gives no checks', () => {
  const r = toRawPr(
    gql({
      reviews: { nodes: [{ body: 'hi', submittedAt: null, commit: { oid: SHA } }] },
      commits: { nodes: [] },
      author: null,
    }) as never,
  );
  assert.equal(r.agentReview, null);
  assert.deepEqual(r.checks, []);
  assert.equal(r.author, '');
});

// ---------- the lean feed: tiers, cache, retry ----------
type Fx = ReturnType<typeof gql>;
/** A fake `gh api graphql` that answers the feed's four request shapes from full PR fixtures (the old single-query shape). */
function fakeGh(
  prs: () => Fx[],
  opt: { fail?: (q: string, n: number) => Partial<Awaited<ReturnType<Run>>> | null } = {},
) {
  const calls: string[] = [];
  const run: Run = async (_c, args) => {
    const q = args.at(-1) ?? '';
    calls.push(q);
    const bad = opt.fail?.(q, calls.length);
    if (bad) return { code: 0, stdout: '', stderr: '', timedOut: false, ...bad };
    const all = prs().map((p) => ({ id: `ID${p.number}`, ...p }));
    const ids = [...q.matchAll(/"(ID\d+)"/g)].map((m) => m[1]);
    let data: unknown;
    if (q.includes('search(')) {
      const labelled = (p: Fx) =>
        JSON.stringify((p as { labels?: unknown }).labels ?? '').includes('automated-review/skipped');
      const mine = q.includes('review-requested:')
        ? all.filter((p) => p.number % 2 === 1)
        : q.includes('label:')
          ? all.filter(labelled)
          : all;
      const nodes = mine.map(({ reviews: _r, reviewThreads: _t, mergeable: _m, mergeStateStatus: _s, ...t }) => t);
      data = { s: { pageInfo: { hasNextPage: false }, nodes } };
    } else if (q.includes('mergeStateStatus'))
      data = {
        nodes: all
          .filter((p) => ids.includes(p.id))
          .map((p) => ({ id: p.id, mergeable: p.mergeable, mergeStateStatus: p.mergeStateStatus })),
      };
    else if (q.includes('reviews(last'))
      data = {
        nodes: all
          .filter((p) => ids.includes(p.id))
          .map((p) => ({
            id: p.id,
            body: (p as { body?: string }).body,
            reviews: p.reviews,
            reviewThreads: p.reviewThreads,
            timelineItems: { nodes: [{ requestedReviewer: { login: 'jewzaam' } }] },
          })),
      };
    else throw new Error(`unexpected query: ${q}`);
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '', timedOut: false };
  };
  return { run, calls };
}
const fast = { sleep: async () => {}, random: () => 0.5 };
const U = { githubUser: 'jewzaam', agentUser: 'thelenorith', owners: ['jewzaam', 'thelenorith'] };
const TB = { bumpAuthors: ['thelenorith'], bumpSourceOwners: ['o'] };

test('ghFetch: tiers, caching (detail refetched only when head or updatedAt moves), dedup, merged PRs drop out', async () => {
  let prs = [gql({ number: 7 }), gql({ number: 8, updatedAt: '2026-12-12T11:00:00Z' })];
  const gh = fakeGh(() => prs);
  const cache = newPrCache();
  const go = () => ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW });
  const first = await go();
  assert.deepEqual(first.map((p) => p.number).sort(), [7, 8]);
  assert.equal(first.errors, undefined);
  const kinds = (n: number) =>
    gh.calls
      .slice(n)
      .map((q) => (q.includes('search(') ? 'search' : q.includes('mergeStateStatus') ? 'merge' : 'detail'));
  assert.deepEqual(kinds(0), ['search', 'search', 'search', 'search', 'merge', 'detail']);
  // no search query asks for a heavy field; searches are separate requests of at most 20
  for (const q of gh.calls.filter((c) => c.includes('search(')))
    for (const heavy of ['reviews(', 'reviewThreads', 'timelineItems', 'mergeable'])
      assert.ok(!q.includes(heavy), heavy);
  assert.ok(gh.calls.filter((c) => c.includes('search(')).every((c) => c.includes(`first: ${PAGE}`)));
  assert.ok(gh.calls.filter((c) => c.includes('search(')).every((c) => c.includes('sort:updated-desc')));
  assert.ok(gh.calls.filter((c) => c.includes('search(')).every((c) => c.includes('archived:false')));
  // second poll, nothing moved: only the two searches
  gh.calls.length = 0;
  await go();
  assert.deepEqual(kinds(0), ['search', 'search', 'search', 'search']);
  // PR 8 gets a new head: only its detail and merge state are read again
  prs = [gql({ number: 7 }), gql({ number: 8, updatedAt: '2026-12-12T11:30:00Z', headRefOid: 'b'.repeat(40) })];
  gh.calls.length = 0;
  await go();
  assert.deepEqual(kinds(0), ['search', 'search', 'search', 'search', 'merge', 'detail']);
  assert.ok(gh.calls.at(-1)!.includes('"ID8"') && !gh.calls.at(-1)!.includes('"ID7"'));
  // after the detail's age limit everything is read again; a merged PR leaves the caches
  prs = [gql({ number: 7 })];
  gh.calls.length = 0;
  const out = await ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW + 16 * MIN });
  assert.deepEqual(
    out.map((p) => p.number),
    [7],
  );
  assert.deepEqual([...cache.details.keys()], ['ID7']);
  assert.ok(kinds(0).includes('detail') && kinds(0).includes('merge'));
});

test('ghFetch: the the owner own PRs are found by an author search of their own; same login for both = one search', async () => {
  const prs = [gql({ number: 8, author: { login: 'jewzaam' } })];
  const gh = fakeGh(() => prs);
  const out = await ghFetch({ ...U, run: gh.run, ...fast, now: () => NOW });
  assert.equal(gh.calls.filter((c) => c.includes('author:jewzaam ') || c.includes('author:jewzaam sort')).length, 1);
  assert.equal(out.stats?.kinds['owner-authored'], 1);
  const same1 = fakeGh(() => prs);
  const o2 = await ghFetch({ ...U, agentUser: 'jewzaam', run: same1.run, ...fast, now: () => NOW });
  assert.equal(o2.stats?.kinds['owner-authored'], undefined);
});

test('ghFetch: a third search finds open skipped PRs of the covered owners; deduped, and its failure keeps the rest', async () => {
  // even-numbered PRs are not review-requested in the fake: 8 is found only through the skipped search
  const prs = [gql({ number: 7 }), gql({ number: 8, labels: { nodes: [{ name: 'automated-review/skipped' }] } })];
  const gh = fakeGh(() => prs);
  const cache = newPrCache();
  const out = await ghFetch({ ...U, autoReviewOwners: ['jewzaam-labs'], cache, run: gh.run, ...fast, now: () => NOW });
  const q = gh.calls.filter((c) => c.includes('label:'));
  assert.equal(q.length, 1);
  assert.ok(q[0]!.includes('label:\\"automated-review/skipped\\"') && q[0]!.includes('user:jewzaam-labs'));
  assert.ok(!q[0]!.includes('user:jewzaam ') && !q[0]!.includes('user:thelenorith'));
  assert.deepEqual(out.map((p) => p.number).sort(), [7, 8]);
  assert.equal(out.find((p) => p.number === 8)?.reviewSkipped, true);
  assert.equal(new Set(out.map((p) => p.number)).size, out.length);
  const down = fakeGh(() => prs, { fail: (x) => (x.includes('label:') ? { code: 1, stderr: 'gh: HTTP 502' } : null) });
  const part = await ghFetch({ ...U, cache, run: down.run, ...fast, now: () => NOW + MIN });
  assert.deepEqual(part.map((p) => p.number).sort(), [7, 8]);
  assert.match(part.errors?.[0] ?? '', /skipped search: gh failed/);
});

test('ghFetch: no covered owner = no skipped search; a skipped result of another owner is dropped', async () => {
  const prs = [gql({ number: 8, labels: { nodes: [{ name: 'automated-review/skipped' }] } })];
  const none = fakeGh(() => prs);
  await ghFetch({ ...U, autoReviewOwners: [], run: none.run, ...fast, now: () => NOW });
  assert.equal(none.calls.filter((c) => c.includes('label:')).length, 0);
  const other = fakeGh(() => prs);
  const out = await ghFetch({ ...U, autoReviewOwners: ['someone-else'], run: other.run, ...fast, now: () => NOW });
  assert.equal(out.stats?.kinds.skipped, 0); // the fixture's repo owner (jewzaam-labs) is not covered
});

test('classifyPr: a skipped PR is Ready without a review request; dismissed, draft and changes requested still win', () => {
  const sk = {
    labels: ['automated-review/skipped'],
    reviewSkipped: true,
    reviewRequestedFrom: [],
    everRequestedFrom: [],
  };
  assert.equal(classifyPr(pr(sk), NOW, O)?.state, 'ready');
  assert.equal(classifyPr(pr({ ...sk, labels: [...sk.labels, 'review-dismissed'] }), NOW, O)?.state, 'dismissed');
  assert.equal(classifyPr(pr({ ...sk, isDraft: true }), NOW, O)?.tag, 'draft');
  assert.equal(classifyPr(pr({ ...sk, changesRequestedBy: ['jewzaam'] }), NOW, O)?.tag, 'changes requested');
});

test('ghFetch: tiered result classifies exactly like the one-query shape (toRawPr on the full PR)', async () => {
  const variants = [
    gql(),
    gql({ number: 9, reviewDecision: null, isDraft: true }),
    gql({ number: 11, mergeStateStatus: 'BEHIND', labels: { nodes: [{ name: 'automated-review/ready' }] } }),
  ];
  const out = await ghFetch({ ...U, run: fakeGh(() => variants).run, ...fast, now: () => NOW });
  for (const v of variants) {
    const want = toRawPr({ ...v, repository: { nameWithOwner: 'jewzaam-labs/hub' } } as never);
    const got = out.find((p) => p.number === v.number)!;
    // everRequestedFrom comes from the timeline, which the fake serves apart: compare it separately
    const { everRequestedFrom: _a, ...w } = want;
    const { everRequestedFrom: _b, ...g } = got;
    assert.deepEqual(g, w);
    assert.deepEqual(classifyPr(got, NOW, O), classifyPr({ ...want, everRequestedFrom: ['jewzaam'] }, NOW, O));
  }
});

test('ghFetch: a failed part keeps the rest; both searches failing throws; logins are validated', async () => {
  const prs = [gql({ number: 7 }), gql({ number: 8 })];
  const cache = newPrCache();
  const ok = fakeGh(() => prs);
  await ghFetch({ ...U, cache, run: ok.run, ...fast, now: () => NOW });
  // the authored search and every later request fail (HTTP 502 every time): the old list stands, errors say which part
  const down = fakeGh(() => prs, { fail: (q) => (q.includes('author:') ? { code: 1, stderr: 'gh: HTTP 502' } : null) });
  const out = await ghFetch({ ...U, cache, run: down.run, ...fast, now: () => NOW + MIN });
  assert.deepEqual(out.map((p) => p.number).sort(), [7, 8]);
  assert.match(out.errors?.[0] ?? '', /authored search: gh failed: gh: HTTP 502/);
  const dead = fakeGh(() => prs, { fail: () => ({ code: 1, stderr: 'gh: HTTP 502' }) });
  await assert.rejects(ghFetch({ ...U, run: dead.run, ...fast }), /HTTP 502/);
  await assert.rejects(ghFetch({ githubUser: 'x" OR', agentUser: 'a', run: dead.run }), /invalid login/);
  // a PR whose detail never arrived is left out rather than shown half-classified
  const nodetail = fakeGh(() => prs, {
    fail: (q) => (q.includes('reviews(last') ? { code: 1, stderr: 'gh: HTTP 400' } : null),
  });
  const part = await ghFetch({ ...U, run: nodetail.run, ...fast });
  assert.equal(part.length, 0);
  assert.match(part.errors?.[0] ?? '', /review detail/);
});

test('backlog (>24 changed PRs): flagged, not an error; the feed neither fails nor backs off and the next scheduled poll finishes the catch-up', async () => {
  const prs = Array.from({ length: 25 }, (_, i) => gql({ number: 100 + i }));
  const gh = fakeGh(() => prs);
  const cache = newPrCache();
  const feed = new PrFeed({
    ...O,
    now: () => NOW,
    pollIntervalMs: MIN,
    fetch: () => ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW }),
  });
  await feed.poll(true);
  assert.equal(feed.failures, 0);
  assert.equal(feed.lastError, null);
  assert.equal(feed.failingSince, null);
  assert.equal(feed.nextTryAt, null, 'no backoff: the timer polls again at the normal interval');
  assert.equal(feed.updatedAt, NOW);
  const n = gh.calls.length;
  await feed.poll(true); // the scheduled poll is not held back
  assert.ok(gh.calls.length > n);
  assert.equal(feed.failures, 0);
  assert.equal(feed.lastError, null);
  assert.equal(feed.nextTryAt, null);
  const raw = await ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW });
  assert.equal(raw.backlog, undefined, 'caught up');
  assert.equal(raw.length, 25);
  const again = await ghFetch({ ...U, cache: newPrCache(), run: gh.run, ...fast, now: () => NOW });
  assert.equal(again.backlog, true);
  assert.equal(again.errors, undefined);
});

test('ghGraphql: retries 502/503/504, truncated JSON, resets and timeouts twice (1 s, 3 s jittered); rate limits and auth are not retried', async () => {
  const waits: number[] = [];
  const o = { sleep: async (ms: number) => void waits.push(ms), random: () => 0 };
  const seq = (...r: Partial<Awaited<ReturnType<Run>>>[]): Run => {
    let i = 0;
    return async () => ({
      code: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
      ...r[Math.min(i++, r.length - 1)],
    });
  };
  const good = { stdout: JSON.stringify({ data: { x: 1 } }) };
  for (const bad of [
    { code: 1, stderr: 'gh: HTTP 502' },
    { code: 1, stderr: 'gh: HTTP 503' },
    { code: 1, stderr: 'gh: HTTP 504' },
    { code: 1, stderr: 'read tcp: ECONNRESET' },
    { stdout: '{"data":{"s":{"nodes":[' }, // truncated
    { stdout: '' },
    { code: -1, timedOut: true },
  ]) {
    waits.length = 0;
    assert.deepEqual(await ghGraphql('q', { ...o, run: seq(bad, bad, good) }), { x: 1 });
    assert.deepEqual(waits, [750, 2250]); // 1 s and 3 s, jitter -25% at random 0
  }
  waits.length = 0;
  await assert.rejects(ghGraphql('q', { ...o, run: seq({ code: 1, stderr: 'gh: HTTP 502' }) }), /HTTP 502/);
  assert.equal(waits.length, 2); // three tries, then it gives up
  waits.length = 0;
  await assert.rejects(ghGraphql('q', { ...o, run: seq({ code: 1, stderr: 'gh: HTTP 401' }) }), /HTTP 401/);
  assert.equal(waits.length, 0);
  // rate limits: secondary (403 + retry-after) and primary (GraphQL error); never retried, they say how long to wait
  const headers =
    'HTTP/2.0 403 Forbidden\r\nRetry-After: 42\r\nContent-Type: application/json\r\n\r\n{"message":"secondary rate limit"}';
  const e1 = await ghGraphql('q', {
    ...o,
    run: seq({ code: 1, stdout: headers, stderr: 'gh: You have exceeded a secondary rate limit (HTTP 403)' }),
  }).catch((e) => e);
  assert.ok(e1 instanceof GhError);
  assert.equal(e1.retryAfterMs, 42_000);
  const limited = JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] });
  const e2 = await ghGraphql('q', {
    ...o,
    now: () => 1_000_000,
    run: seq({ stdout: `HTTP/2.0 200 OK\r\nX-Ratelimit-Reset: 1060\r\n\r\n${limited}` }),
  }).catch((e) => e);
  assert.equal(e2.retryAfterMs, 60_000);
  assert.equal(waits.length, 0);
  // headers (gh api -i) are stripped before the JSON is read
  assert.deepEqual(
    await ghGraphql('q', { ...o, run: seq({ stdout: `HTTP/2.0 200 OK\r\nX-A: b\r\n\r\n${good.stdout}` }) }),
    { x: 1 },
  );
});

test('classifyPr: only the owner approval counts, at any commit (GitHub dismisses it when a push changes the diff)', () => {
  const base = {
    reviewDecision: 'APPROVED',
    mergeStateStatus: 'CLEAN',
    mergeable: 'MERGEABLE' as const,
    checks: [ok()],
  };
  const other = classifyPr(pr({ ...base, approvals: [{ login: 'mallory', sha: SHA }] }), NOW, O);
  assert.notEqual(other?.state, 'approved');
  const older = classifyPr(pr({ ...base, approvals: [{ login: 'jewzaam', sha: 'b'.repeat(40) }] }), NOW, O);
  assert.deepEqual([older?.state, older?.tag, older?.green], ['approved', 'ready to merge', true]);
});

// jewzaam-labs/setup-k3s#208 on 2026-12-24: approved at 9db106a, rebased to b59920b (approval kept), clean automated review at b59920b,
// no review request left, not queued. It was shown in no list.
test('classifyPr: setup-k3s#208 (approval at the pre-rebase head, review request gone) is approved', () => {
  const head = 'b59920b'.padEnd(40, '0');
  const p = pr({
    repo: 'jewzaam-labs/setup-k3s',
    number: 208,
    headSha: head,
    reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewRequestedFrom: [],
    labels: ['automated-review', 'automated-review/ready'],
    reviewLabel: 'ready',
    agentReview: { sha: head, findings: 0 },
    approvals: [{ login: 'jewzaam', sha: '9db106a'.padEnd(40, '0') }],
    checks: [ok()],
  });
  const c = classifyPr(p, NOW, O);
  assert.deepEqual([c?.state, c?.tag, c?.green], ['approved', 'ready to merge', true]);
  assert.equal(classifyPr({ ...p, checks: [{ ...ok(), conclusion: 'failure' }] }, NOW, O)?.green, false);
});

test('toRawPr: approvals keep each author latest APPROVED review with its commit', () => {
  const rv = (login: string, state: string, t: string, oid = SHA) => ({
    body: '',
    state,
    author: { login },
    submittedAt: t,
    commit: { oid },
  });
  const r = toRawPr(
    gql({
      reviews: {
        nodes: [
          rv('jewzaam', 'APPROVED', '2026-12-12T10:00:00Z', 'f'.repeat(40)),
          rv('mallory', 'APPROVED', '2026-12-12T10:30:00Z'),
          rv('mallory', 'CHANGES_REQUESTED', '2026-12-12T11:00:00Z'),
          rv('jewzaam', 'COMMENTED', '2026-12-12T11:30:00Z'),
        ],
      },
    }) as never,
  );
  assert.deepEqual(r.approvals, [{ login: 'jewzaam', sha: 'f'.repeat(40) }]);
});

test('PrFeed failures: throttled warn with the repetition count, backoff 2/4/8 min up to 10, retry-after, recovery', async () => {
  const rec: unknown[][] = [];
  let t = NOW;
  let mode: 'a' | 'b' | 'ok' | 'partial' | 'limit' = 'a';
  const feed = new PrFeed({
    githubUser: 'u',
    agentUser: 'a',
    now: () => t,
    fetch: async () => {
      if (mode === 'ok') return [];
      if (mode === 'partial') return Object.assign([], { errors: ['authored search: gh failed: gh: HTTP 502'] });
      if (mode === 'limit') throw Object.assign(new Error('GitHub rate limit'), { retryAfterMs: 20 * MIN });
      throw new Error(mode === 'a' ? 'gh failed: gh: HTTP 502' : 'boom b');
    },
    log: recordingLogger(rec),
  });
  assert.equal(feed.failures, 0);
  await feed.poll();
  assert.equal(feed.failures, 1);
  assert.equal(feed.lastError, 'gh failed: gh: HTTP 502');
  assert.equal(feed.nextTryAt, NOW + 2 * MIN);
  assert.equal(feed.failingSince, NOW);
  // the timer's poll waits for the backoff; a manual one does not
  t += MIN;
  await feed.poll(true);
  assert.equal(feed.failures, 1);
  await feed.poll();
  assert.equal(feed.failures, 2);
  assert.equal(feed.nextTryAt, t + 4 * MIN);
  t += 5 * MIN;
  await feed.poll(true);
  assert.equal(feed.failures, 3);
  assert.equal(feed.nextTryAt, t + 8 * MIN);
  t += 9 * MIN;
  mode = 'b';
  await feed.poll(true);
  await feed.poll();
  assert.equal(feed.failures, 5);
  assert.equal(feed.nextTryAt, t + 10 * MIN); // capped
  // every failure over a minute apart is logged, with the run length; two within a minute are one line
  const logs = rec.map((a) => a.join(': '));
  assert.match(logs[0]!, /failed 1x in a row since \d\d:\d\d: gh failed: gh: HTTP 502; next try/);
  assert.equal(logs.length, 4); // polls 1, 2 (a minute later), 3, 4 (poll 5 is within a minute of 4)
  assert.match(logs[3]!, /failed 4x in a row .*boom b/);
  // a rate limit holds the timer off for as long as GitHub says
  mode = 'limit';
  await feed.poll();
  assert.equal(feed.nextTryAt, t + 20 * MIN);
  // a poll that got only part of the data counts as failed but keeps what it got
  mode = 'partial';
  await feed.poll();
  assert.match(feed.lastError ?? '', /authored search/);
  assert.equal(feed.updatedAt, null);
  mode = 'ok';
  await feed.poll();
  assert.equal(feed.failures, 0);
  assert.equal(feed.lastError, null);
  assert.equal(feed.nextTryAt, null);
  assert.equal(feed.failingSince, null);
  assert.equal(feed.updatedAt, t);
  assert.match(rec.map((a) => a.join(': ')).at(-1)!, /recovered after 7 failed poll/);
  const n = rec.length;
  await feed.poll(true);
  assert.equal(rec.length, n); // no further noise while fine
});

test('classifyPr: a PR labelled review-dismissed is only in Dismissed, approved or not', () => {
  assert.equal(classifyPr(pr({ labels: ['review-dismissed'] }), NOW, O)?.state, 'dismissed');
  assert.equal(
    classifyPr(pr({ labels: ['review-dismissed'], reviewDecision: 'APPROVED' }), NOW, O)?.state,
    'dismissed',
  );
  assert.ok(classifyPr(pr({ labels: ['other'] }), NOW, O));
});

function withStatusFor(state: string, description?: string) {
  return toRawPr(
    gql({
      commits: {
        nodes: [
          {
            commit: {
              committedDate: '2026-12-12T11:40:00Z',
              statusCheckRollup: {
                contexts: {
                  nodes: [
                    {
                      __typename: 'StatusContext',
                      context: 'automated-review/running',
                      state,
                      description,
                      createdAt: iso(5 * MIN),
                    },
                  ],
                },
              },
            },
          },
        ],
      },
      reviewDecision: 'REVIEW_REQUIRED',
    }) as never,
  );
}

test('a pending automated-review/running status on the head means Reviewing, with its real start time', () => {
  const withStatus = (state: string, description?: string) =>
    toRawPr(
      gql({
        commits: {
          nodes: [
            {
              commit: {
                committedDate: '2026-12-12T11:40:00Z',
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: 'StatusContext',
                        context: 'automated-review/running',
                        state,
                        description,
                        createdAt: iso(5 * MIN),
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
        reviewDecision: 'REVIEW_REQUIRED',
      }) as never,
    );
  const running = withStatus('PENDING');
  assert.equal(running.reviewRunningSince, iso(5 * MIN));
  assert.equal(running.checks.length, 0, 'it is not a CI check: it must not block or fail anything');
  assert.equal(withStatus('SUCCESS').reviewRunningSince, undefined);
  const card = classifyPr({ ...running, agentReview: null, approvals: [] }, NOW, O);
  assert.deepEqual([card?.state, card?.tag], ['reviewing', 'reviewing']);
  // a crashed task's leftover (older than 2 h), or a review already posted at this head, is not "running"
  const stale = { ...running, reviewRunningSince: iso(3 * 60 * MIN), agentReview: null, approvals: [] };
  assert.equal(classifyPr(stale, NOW, O)?.state, 'pending');
  const done = { ...running, agentReview: { sha: running.headSha, findings: 0 }, approvals: [] };
  assert.notEqual(classifyPr(done, NOW, O)?.state, 'reviewing');
});

test('a failed running status shows its reason', () => {
  const at = (state: string, description: string) => withStatusFor(state, description);
  const failed = at('ERROR', 'recipe stalled (no file activity for 30 min)');
  const f = classifyPr({ ...failed, agentReview: null, approvals: [] }, NOW, O);
  assert.deepEqual([f?.state, f?.tag, f?.tone], ['pending', 'review failed', 'r']);
  assert.match(f!.detail, /recipe stalled/);
});

test('review failure vs an existing review: shown only when newer than the review at this head', () => {
  const base = withStatusFor('ERROR', 'recipe stalled');
  const rev = (min: number, sha = base.headSha) => ({ sha, findings: 0, at: iso(min * MIN) });
  const failedAt = (min: number) => ({
    ...base,
    reviewFailed: { why: 'recipe stalled', at: iso(min * MIN) },
    approvals: [],
  });
  const newer = classifyPr({ ...failedAt(5), agentReview: rev(30) }, NOW, O);
  assert.deepEqual([newer?.state, newer?.tag], ['pending', 'review failed']);
  assert.match(newer!.detail, /recipe stalled/);
  const older = classifyPr({ ...failedAt(30), agentReview: rev(5) }, NOW, O);
  assert.notEqual(older?.tag, 'review failed');
  // a new head carries no status of the old one (statuses are per commit)
  const newHead = classifyPr(
    { ...failedAt(30), reviewFailed: undefined, agentReview: rev(40, 'd'.repeat(40)) },
    NOW,
    O,
  );
  assert.deepEqual([newHead?.state, newHead?.tag], ['pending', 'queued']);
  assert.equal(classifyPr({ ...failedAt(5), agentReview: null }, NOW, O)?.tag, 'review failed');
});

const other = { repo: 'someone/hub', agentReview: null }; // an owner outside autoReviewOwners

test('classifyPr: an auto-review owner (jewzaam-labs) is always covered: no label yet = Pending queued, never manual-review', () => {
  const p = classifyPr(pr({ agentReview: null, labels: [] }), NOW, O);
  assert.deepEqual([p?.state, p?.tag], ['pending', 'queued']);
  assert.equal(
    classifyPr(pr({ agentReview: null, repo: 'JewZaam-Labs/hub' }), NOW, O)?.tag,
    'queued',
    'case-insensitive',
  );
});

test('classifyPr: any other owner without a state label (or the legacy label) = manual-review: the Manual bucket (tag no auto review), not Ready', () => {
  const manual = classifyPr(pr(other), NOW, O);
  assert.deepEqual([manual?.state, manual?.tag, manual?.tone], ['dismissed', 'no auto review', 'r']);
  assert.equal(classifyPr(pr({ ...other, reviewRequestedFrom: [], author: 'x' }), NOW, O), null, 'not for the owner');
  assert.equal(classifyPr(pr({ ...other, labels: ['automated-review'] }), NOW, O)?.state, 'pending');
  assert.equal(
    classifyPr(pr({ ...other, labels: ['automated-review/pending'], reviewLabel: 'pending' }), NOW, O)?.tag,
    'queued',
  );
});

test('classifyPr: autoReviewOwners replaces the default list', () => {
  const cfg = { ...O, autoReviewOwners: ['Someone'] };
  assert.equal(classifyPr(pr(other), NOW, cfg)?.tag, 'queued');
  assert.equal(classifyPr(pr({ agentReview: null }), NOW, cfg)?.tag, 'no auto review');
});

test('classifyPr: the owner asking for changes puts the PR in Editing even if he was never a requested reviewer', () => {
  const c = classifyPr(
    pr({ reviewRequestedFrom: [], changesRequestedBy: ['jewzaam'], reviewDecision: 'CHANGES_REQUESTED' }),
    NOW,
    O,
  );
  assert.deepEqual([c?.state, c?.tag], ['editing', 'changes requested']);
  assert.equal(
    classifyPr(pr({ reviewRequestedFrom: [], changesRequestedBy: ['someone'] }), NOW, O),
    null,
    'only the owner counts',
  );
  assert.equal(
    classifyPr(pr({ isDraft: true, reviewRequestedFrom: [], changesRequestedBy: ['jewzaam'] }), NOW, O)?.tag,
    'changes requested',
  );
});

test('classifyPr: a changes-requested review no longer holds the PR in Editing once the owner is asked to review again', () => {
  const c = classifyPr(
    pr({ reviewRequestedFrom: ['jewzaam'], changesRequestedBy: ['jewzaam'], reviewDecision: 'CHANGES_REQUESTED' }),
    NOW,
    O,
  );
  assert.notEqual(c?.state, 'editing');
  assert.equal(c?.state, 'ready');
});

test('queued to merge: toRawPr reads mergeQueueEntry and autoMergeRequest; the card keeps its state and carries queued', async () => {
  assert.equal(toRawPr(gql() as never).queued, false);
  assert.equal(toRawPr(gql({ mergeQueueEntry: { id: 'q' } }) as never).queued, true);
  assert.equal(toRawPr(gql({ autoMergeRequest: { enabledAt: '2026-12-21T00:00:00Z' } }) as never).queued, true);
  const list = [
    pr({
      number: 1,
      updatedAt: iso(20 * MIN),
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      checks: [ok()],
      queued: true,
    }),
    pr({ number: 2, updatedAt: iso(30 * MIN), queued: true }),
    pr({ number: 3, updatedAt: iso(40 * MIN) }),
  ];
  const f = new PrFeed({ ...O, fetch: async () => list, now: () => NOW });
  await f.poll();
  assert.deepEqual(
    f.cards().map((c) => [c.number, c.state, c.queued]),
    [
      [2, 'ready', true],
      [3, 'ready', undefined],
      [1, 'approved', true],
    ],
  );
});

test('refresh: concurrent callers share one poll; a second poll within 5 s is throttled; merged PRs vanish at once', async () => {
  let t = NOW;
  let calls = 0;
  let cur: RawPr[] = [pr({ number: 1 }), pr({ number: 2 })];
  let release: () => void = () => {};
  let hold: Promise<void> | null = new Promise<void>((r) => (release = r));
  const f = new PrFeed({
    ...O,
    now: () => t,
    fetch: async () => (calls++, await hold, cur),
  });
  const [a, b] = [f.refresh(), f.refresh()];
  assert.equal(a, b, 'one refresh in flight');
  release();
  const r = await a;
  assert.equal(calls, 1);
  assert.deepEqual([r.throttled, r.updatedAt, r.error], [false, NOW, null]);
  assert.equal(f.cards().length, 2);

  t += 4000;
  cur = [pr({ number: 1 })]; // #2 merged
  hold = null;
  assert.equal((await f.refresh()).throttled, true);
  assert.equal(calls, 1, 'no poll within the gap');
  assert.equal(f.cards().length, 2);

  t += 1000;
  const r2 = await f.refresh();
  assert.equal(r2.throttled, false);
  assert.equal(calls, 2);
  assert.deepEqual(
    f.cards().map((c) => c.number),
    [1],
    'the merged PR left the chips on the very next poll',
  );
  assert.equal(r2.updatedAt, t);
});

test('refresh during a running timer poll waits for it instead of starting another', async () => {
  let calls = 0;
  let release: () => void = () => {};
  const f = new PrFeed({
    ...O,
    now: () => NOW,
    fetch: async () => (calls++, await new Promise<void>((r) => (release = r)), [pr({})]),
  });
  const timer = f.poll();
  const r = f.refresh();
  release();
  await timer;
  assert.equal((await r).throttled, true);
  assert.equal(calls, 1);
});

test('a failed poll keeps the last good cards and updatedAt, and reports the error', async () => {
  let fail = false;
  let t = NOW;
  const f = new PrFeed({
    ...O,
    now: () => t,
    fetch: async () => {
      if (fail) throw new Error('gh failed: rate limited');
      return [pr({})];
    },
  });
  await f.poll();
  fail = true;
  t += 60_000;
  const r = await f.refresh();
  assert.equal(f.cards().length, 1);
  assert.deepEqual([r.updatedAt, r.error], [NOW, 'gh failed: rate limited']);
});

// ---------- k3s orchestrator state labels (docs/operations.md) ----------
const LBL = ['pending', 'reviewing', 'ready', 'findings', 'error'] as const;
const OLD = 'b'.repeat(40);
const atHead = { agentReview: { sha: SHA, findings: 0 } };
const atHead2 = { agentReview: { sha: SHA, findings: 2 } };
const noRev = { agentReview: null, checks: [] };
const newHead = { agentReview: { sha: OLD, findings: 0 }, checks: [] };
const lab = (reviewLabel: (typeof LBL)[number], over: Partial<RawPr> = {}) =>
  classifyPr(pr({ reviewLabel, ...over }), NOW, O);

test('state label with a review at the head: the review wins, the label is ignored', () => {
  for (const l of LBL) {
    assert.deepEqual(lab(l, atHead), classifyPr(pr(atHead), NOW, O), l);
    assert.deepEqual(lab(l, atHead2), classifyPr(pr(atHead2), NOW, O), l);
  }
  assert.equal(lab('ready', atHead)?.state, 'ready');
  assert.equal(lab('error', atHead2)?.tag, '2 important/critical');
});

test('state label without a review at the head, or after a push', () => {
  for (const base of [noRev, newHead]) {
    for (const l of ['pending', 'ready', 'findings'] as const) {
      const c = lab(l, base);
      assert.deepEqual([c?.state, c?.tag], ['pending', 'queued'], `${l} is stale`);
    }
    assert.deepEqual([lab('reviewing', base)?.state, lab('reviewing', base)?.tag], ['reviewing', 'reviewing']);
    const e = lab('error', base);
    assert.deepEqual([e?.state, e?.tag, e?.tone], ['editing', 'review error', 'r']);
    assert.match(e!.detail, /remove the automated-review\/error label to retry/);
  }
});

test('state labels leave the running status alone: it beats the label', () => {
  const running = { ...noRev, reviewRunningSince: iso(4 * MIN) };
  assert.equal(lab('error', running)?.detail, 'in review 4m');
  assert.equal(lab('pending', running)?.state, 'reviewing');
});

test('state label precedence: draft, dismissed, approved, changes requested, conflict', () => {
  assert.equal(lab('ready', { ...noRev, isDraft: true })?.tag, 'draft');
  assert.equal(lab('error', { ...noRev, isDraft: true })?.tag, 'draft');
  assert.equal(lab('error', { ...noRev, labels: ['review-dismissed'] })?.state, 'dismissed');
  const appr = { reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN' };
  assert.equal(lab('error', { ...noRev, ...appr })?.state, 'approved');
  const cr = { reviewRequestedFrom: [], changesRequestedBy: ['jewzaam'] };
  assert.equal(lab('reviewing', { ...noRev, ...cr })?.tag, 'changes requested');
  assert.equal(lab('ready', { ...atHead, mergeable: 'CONFLICTING' })?.tag, 'conflict');
});

test('approved + automated-review/reviewing or pending carries inFlight so the board does not show it as Ready', () => {
  const appr = { ...atHead, reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN' };
  assert.equal(lab('reviewing', appr)?.inFlight, 'reviewing');
  assert.equal(lab('pending', appr)?.inFlight, 'pending');
  assert.equal(lab('ready', appr)?.inFlight, undefined);
});

test('a state label opts a PR in to the review lists like the automated-review label', () => {
  const plain = { ...noRev, repo: 'someone/hub' };
  assert.equal(classifyPr(pr(plain), NOW, O)?.tag, 'no auto review');
  assert.equal(lab('reviewing', plain)?.state, 'reviewing');
});

// ---------- agent state labels (agent/working, agent/done, agent/question) ----------
const ag = (labels: string[], over: Partial<RawPr> = {}) => classifyPr(pr({ labels, ...over }), NOW, O);
const st = (c: ReturnType<typeof classifyPr>) => [c?.state, c?.tag, c?.tone];

test('agent/question: ready with tag question, draft or not; dismissed and owner changes still win', () => {
  for (const isDraft of [true, false])
    assert.deepEqual(st(ag(['agent/question'], { isDraft, ...noRev })), ['ready', 'question', 'r']);
  assert.equal(ag(['agent/question'], noRev)?.detail, 'agent asks, see PR comments');
  assert.equal(ag(['agent/question', 'review-dismissed'], noRev)?.state, 'dismissed');
  const cr = { reviewRequestedFrom: [], changesRequestedBy: ['jewzaam'] };
  assert.equal(ag(['agent/question'], { ...noRev, ...cr })?.tag, 'changes requested');
});

test('agent/working: editing, draft or not, whatever the review says', () => {
  for (const isDraft of [true, false])
    for (const r of [noRev, atHead, atHead2])
      assert.deepEqual(st(ag(['agent/working', 'automated-review/ready'], { isDraft, ...r })), [
        'editing',
        'agent working',
        'y',
      ]);
});

test('agent/done: a draft follows the review labels like a non-draft PR', () => {
  const d = (review: string, over: Partial<RawPr> = {}) =>
    ag(['agent/done', `automated-review/${review}`], {
      isDraft: true,
      reviewLabel: review as RawPr['reviewLabel'],
      ...over,
    });
  // owner example: jewzaam-labs/discord-agent-hub#158
  assert.deepEqual(st(d('reviewing', noRev)), ['reviewing', 'reviewing', 'b']);
  assert.deepEqual(st(d('pending', noRev)), ['pending', 'queued', 'b']);
  assert.equal(d('findings', atHead2)?.tag, '2 important/critical');
  assert.deepEqual(st(d('error', noRev)), ['editing', 'review error', 'r']);
  assert.equal(ag(['agent/done'], { isDraft: false, ...atHead })?.state, 'ready');
});

test('agent/done: a draft with a clean review waits for the bot to mark it ready (pending, marking ready)', () => {
  assert.deepEqual(st(ag(['agent/done', 'automated-review/ready'], { isDraft: true, ...atHead })), [
    'pending',
    'marking ready',
    'b',
  ]);
  // clean review at an older head: stale, not marking ready
  assert.deepEqual(st(ag(['agent/done', 'automated-review/ready'], { isDraft: true, ...newHead })), [
    'pending',
    'queued',
    'b',
  ]);
  // just labelled, no automated-review label yet
  assert.deepEqual(st(ag(['agent/done'], { isDraft: true, ...noRev })), ['pending', 'queued', 'b']);
  // converting to draft dropped the owner's review request
  const dropped = { isDraft: true, reviewRequestedFrom: [], everRequestedFrom: ['jewzaam'], ...atHead };
  assert.equal(ag(['agent/done'], dropped)?.tag, 'marking ready');
});

test('no agent label: a draft stays editing / draft; several agent labels count as working and log once', async () => {
  assert.deepEqual(st(ag(['automated-review/reviewing'], { isDraft: true, ...noRev })), ['editing', 'draft', 'y']);
  assert.deepEqual(st(ag(['agent/done', 'agent/question'], { ...noRev })), ['editing', 'agent working', 'y']);
  assert.deepEqual(st(ag(['agent/foo'], { ...noRev })), ['editing', 'agent working', 'y']);
  const entries: unknown[][] = [];
  const f = new PrFeed({
    ...O,
    now: () => NOW,
    log: recordingLogger(entries),
    fetch: async () => [pr({ ...noRev, labels: ['agent/done', 'agent/foo'] })],
  });
  await f.poll();
  await f.poll();
  assert.equal(f.cards()[0]?.tag, 'agent working');
  assert.equal(JSON.stringify(entries).split('several agent/').length - 1, 1);
});

test('toRawPr: parses one state label; several conflict and are ignored once-logged in the feed', async () => {
  const g = (names: string[]) => ({
    number: 1,
    url: 'u',
    title: 't',
    isDraft: false,
    headRefOid: SHA,
    baseRefName: 'main',
    updatedAt: iso(MIN),
    mergeable: 'MERGEABLE' as const,
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    labels: { nodes: names.map((name) => ({ name })) },
    author: null,
    repository: { nameWithOwner: 'o/r' },
    reviewRequests: { nodes: [] },
    commits: { nodes: [] },
    reviews: { nodes: [] },
    reviewThreads: { nodes: [] },
  });
  assert.equal(toRawPr(g(['automated-review', 'automated-review/error'])).reviewLabel, 'error');
  assert.equal(toRawPr(g(['automated-review'])).reviewLabel, undefined);
  const two = toRawPr(g(['automated-review/ready', 'automated-review/error']));
  assert.deepEqual([two.reviewLabel, two.reviewLabelConflict], [undefined, true]);
  const sk = (...n: string[]) => {
    const r = toRawPr(g(n));
    return [r.reviewSkipped, r.reviewLabel, r.reviewLabelConflict];
  };
  assert.deepEqual(sk('automated-review/skipped'), [true, undefined, undefined]);
  assert.deepEqual(sk('automated-review/skipped', 'automated-review/ready'), [true, undefined, undefined]);
  assert.deepEqual(sk('automated-review/skipped', 'automated-review/error'), [undefined, undefined, true]);
  assert.deepEqual(sk('automated-review/skipped', 'automated-review/ready', 'automated-review/findings'), [
    undefined,
    undefined,
    true,
  ]);
  const entries: unknown[][] = [];
  const log = recordingLogger(entries);
  const f = new PrFeed({ ...O, now: () => NOW, log, fetch: async () => [pr({ ...noRev, reviewLabelConflict: true })] });
  await f.poll();
  await f.poll();
  assert.equal(f.cards()[0]?.tag, 'queued');
  assert.equal(JSON.stringify(entries).split('several automated-review/').length - 1, 1);
});

test('PrFeed.findings: the findings label counts only with a review at the current head', async () => {
  const OLD = 'b'.repeat(40);
  let cur = pr({ reviewLabel: 'findings', agentReview: { sha: OLD, findings: 2 } }); // pushed: label from the old head's review
  const f = new PrFeed({ ...O, now: () => NOW, fetch: async () => [cur] });
  await f.poll();
  assert.deepEqual(f.findings(), [], 'stale label, no review at the head');
  cur = pr({ reviewLabel: 'findings', agentReview: { sha: SHA, findings: 2 } });
  await f.poll();
  assert.deepEqual(f.findings(), [{ key: 'jewzaam-labs/hub#7', url: cur.url, sha: SHA, mine: true }]);
});

// ---------- paging: no cap on the open PRs ----------
/** fakeGh with real search paging: PAGE a page, cursor `c<offset>`; `fail` can break a request. */
function pagedGh(n: number, fail?: (q: string, offset: number) => boolean) {
  const prs = Array.from({ length: n }, (_, i) => gql({ number: 1000 + 2 * i })); // even: review-requested stub skips none of them in 'authored'
  const base = fakeGh(() => prs);
  const run: Run = async (c, args) => {
    const q = args.at(-1) ?? '';
    if (!q.includes('search(') || q.includes('review-requested:')) return base.run(c, args);
    const off = Number(/after: "c(\d+)"/.exec(q)?.[1] ?? 0);
    if (fail?.(q, off)) return { code: 1, stdout: '', stderr: 'gh: HTTP 502', timedOut: false };
    const nodes = prs.slice(off, off + PAGE).map((p) => ({ id: `ID${p.number}`, ...p }));
    const next = off + PAGE;
    const data = { s: { pageInfo: { hasNextPage: next < n, endCursor: `c${next}` }, nodes } };
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '', timedOut: false };
  };
  return { run, prs };
}

test('ghFetch: 3 pages of open PRs are all listed (no cap); the cold start converges over several polls without errors', async () => {
  const gh = pagedGh(120);
  const cache = newPrCache();
  let out = await ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW });
  assert.equal(cache.searches.get('authored')?.length, 120);
  assert.equal(out.backlog, true);
  assert.equal(out.truncated, undefined);
  for (let i = 0; i < 6 && out.length < 120; i++) {
    assert.equal(out.errors, undefined);
    out = await ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW });
  }
  assert.equal(out.length, 120);
  assert.equal(out.backlog, undefined);
  assert.equal(out.errors, undefined);
});

test('ghFetch: a failure on page 2 keeps the previous full list, reports an error, and detectMerged does not fire', async () => {
  let down = false;
  const gh = pagedGh(120, (_q, off) => down && off === PAGE);
  const cache = newPrCache();
  const merged: number[] = [];
  const feed = new PrFeed({
    ...O,
    now: () => NOW,
    pollIntervalMs: MIN,
    fetch: () => ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW }),
    isMerged: async () => true,
    onMerged: (p) => merged.push(p.number),
  });
  for (let i = 0; i < 6; i++) await feed.poll(true);
  assert.equal(feed.cards().length, 120);
  down = true;
  await feed.poll(true);
  assert.equal(cache.searches.get('authored')?.length, 120, 'the last good list stands');
  assert.equal(feed.cards().length, 120);
  assert.match(feed.lastError ?? '', /authored search/);
  assert.deepEqual(merged, []);
});

test('ghFetch: the page bound sets `truncated` (not an error) and the feed flags the list incomplete', async () => {
  const gh = pagedGh(PAGE * (MAX_PAGES + 1) + 1);
  const cache = newPrCache();
  const warns: string[] = [];
  const feed = new PrFeed({
    ...O,
    now: () => NOW,
    pollIntervalMs: MIN,
    fetch: () => ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW }),
    log: { info: () => {}, warn: (_m: string, f?: { detail?: string }) => void warns.push(String(f?.detail)) },
  });
  await feed.poll(true);
  assert.equal(cache.searches.get('authored')?.length, PAGE * MAX_PAGES);
  assert.equal(feed.incomplete, true);
  assert.equal(feed.lastError, null);
  assert.equal(feed.failures, 0);
  assert.ok(warns.some((w) => /incomplete/.test(w)));
});

test('ghFetch: `truncated` stays with the cached list when that search fails, and clears when it completes under the bound', async () => {
  const big = pagedGh(PAGE * (MAX_PAGES + 1) + 1);
  const small = pagedGh(10);
  const down = pagedGh(10, () => true);
  const cache = newPrCache();
  const poll = (gh: { run: Run }) => ghFetch({ ...U, cache, run: gh.run, ...fast, now: () => NOW });
  assert.equal((await poll(big)).truncated, true);
  const out2 = await poll(down);
  assert.equal(cache.searches.get('authored')?.length, PAGE * MAX_PAGES, 'the capped list is reused');
  assert.equal(out2.truncated, true, 'still flagged');
  assert.match(out2.errors?.join(';') ?? '', /authored search/);
  assert.equal((await poll(small)).truncated, undefined);
});

test('PrFeed: a vanished PR GitHub reports CLOSED is announced as closed once; merged still says merged; failure retries; open says nothing', async () => {
  const merged: number[] = [];
  const closed: number[] = [];
  let answer: boolean | 'closed' | Error = 'closed';
  let cur: RawPr[] = [pr({})];
  const f = new PrFeed({
    ...O,
    fetch: async () => cur,
    now: () => NOW,
    isMerged: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
    onMerged: (p) => merged.push(p.number),
    onClosed: (p) => closed.push(p.number),
    log: { info: () => {}, warn: () => {} },
  });
  const vanish = async () => {
    cur = [pr({})];
    await f.poll();
    cur = [];
    await f.poll();
  };
  answer = new Error('gh down');
  await vanish();
  assert.deepEqual([merged, closed, f.announced()], [[], [], []], 'lookup failure tells nothing and is not remembered');
  answer = false;
  await vanish();
  assert.deepEqual([merged, closed], [[], []], 'still open (the list was only incomplete)');
  answer = 'closed';
  await vanish();
  await f.poll();
  assert.deepEqual([merged, closed], [[], [7]]);
  assert.deepEqual(f.announced(), ['closed:jewzaam-labs/hub#7']);
  await vanish();
  assert.deepEqual(closed, [7], 'once');
  const g = new PrFeed({
    ...O,
    fetch: async () => cur,
    now: () => NOW,
    isMerged: async () => true,
    onMerged: (p) => merged.push(p.number),
    onClosed: (p) => closed.push(p.number),
  });
  cur = [pr({})];
  await g.poll();
  cur = [];
  await g.poll();
  assert.deepEqual([merged, closed], [[7], [7]]);
});

test('classifyPr: Manual bucket holds review-dismissed (tag dismissed, restorable) and manual-review (tag no auto review), neither in Ready', () => {
  const man = classifyPr(pr({ repo: 'someone/hub', agentReview: null }), NOW, O);
  const dis = classifyPr(pr({ labels: ['review-dismissed'] }), NOW, O);
  assert.deepEqual([man?.state, man?.tag], ['dismissed', 'no auto review']);
  assert.deepEqual([dis?.state, dis?.tag], ['dismissed', 'dismissed']);
});

test('ghFetch: bump PR Source lines resolve to source PRs, one REST lookup per commit, malformed lines ignored', async () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const body = [
    'bump',
    `Source: o/r@${A}`,
    `Source: o/r@${B}
`,
    `Source: o/r@${'C'.repeat(40)}`,
    `Source: o/r@${'d'.repeat(39)}`,
    `  Source: o/r@${'e'.repeat(40)}`,
    `Source: o/r@${'f'.repeat(40)} extra`,
  ].join('\n');
  const gh = fakeGh(() => [gql({ number: 7, body })]);
  const rest: string[] = [];
  const run: Run = async (c, args, opt) => {
    if (args[1]?.startsWith('repos/')) {
      rest.push(args[1]);
      return { code: 0, stdout: args[1].includes(A) ? '["o/r#3"]' : '[]', stderr: '', timedOut: false };
    }
    return gh.run(c, args, opt);
  };
  const cache = newPrCache();
  const go = (now = NOW) => ghFetch({ ...U, ...TB, cache, run, ...fast, now: () => now });
  const out = await go();
  assert.deepEqual(out[0]!.sources, [
    { repo: 'o/r', sha: A, prs: ['o/r#3'] },
    { repo: 'o/r', sha: B, prs: [] },
  ]);
  assert.deepEqual(rest, [`repos/o/r/commits/${A}/pulls`, `repos/o/r/commits/${B}/pulls`]);
  await go(NOW + MIN); // cached: no new lookups
  assert.equal(rest.length, 2);
  await go(NOW + 16 * MIN); // an empty answer is asked again after the detail TTL, a hit never
  assert.deepEqual(rest.slice(2), [`repos/o/r/commits/${B}/pulls`]);
});

test('ghFetch: source lookups are bounded per poll and a failed one is retried later', async () => {
  const shas = Array.from({ length: 8 }, (_, i) => String(i).repeat(40));
  const gh = fakeGh(() => [gql({ number: 7, body: shas.map((s) => `Source: o/r@${s}`).join('\n') })]);
  let n = 0;
  let fail = true;
  const run: Run = async (c, args, opt) => {
    if (!args[1]?.startsWith('repos/')) return gh.run(c, args, opt);
    n++;
    return fail
      ? { code: 1, stdout: '', stderr: 'HTTP 500', timedOut: false }
      : { code: 0, stdout: '[]', stderr: '', timedOut: false };
  };
  const cache = newPrCache();
  const out = await ghFetch({ ...U, ...TB, cache, run, ...fast, now: () => NOW });
  assert.equal(n, 6);
  assert.equal(out.errors, undefined, 'a failed lookup is not a poll error');
  assert.ok(out[0]!.sources!.every((s) => s.prs === undefined));
  fail = false;
  const again = await ghFetch({ ...U, ...TB, cache, run, ...fast, now: () => NOW + MIN });
  assert.equal(n, 12);
  assert.equal(again[0]!.sources!.filter((s) => s.prs).length, 6);
});

test('ghFetch: Source lookups only for a listed author and a covered repo owner', async () => {
  const body = `Source: o/r@${'a'.repeat(40)}\nSource: evil/r@${'b'.repeat(40)}`;
  const lookups = async (author: string, opt: { bumpAuthors?: string[] }) => {
    const gh = fakeGh(() => [gql({ number: 7, body, author: { login: author } })]);
    const seen: string[] = [];
    const run: Run = async (c, args, o) => {
      if (!args[1]?.startsWith('repos/')) return gh.run(c, args, o);
      seen.push(args[1]);
      return { code: 0, stdout: '[]', stderr: '', timedOut: false };
    };
    await ghFetch({ ...U, ...opt, bumpSourceOwners: ['O'], run, ...fast, now: () => NOW });
    return seen;
  };
  assert.deepEqual(await lookups('ci[bot]', {}), [], 'no bumpAuthors: never');
  assert.deepEqual(await lookups('ci[bot]', { bumpAuthors: [] }), []);
  assert.deepEqual(await lookups('mallory', { bumpAuthors: ['CI[bot]'] }), []);
  assert.deepEqual(await lookups('ci[bot]', { bumpAuthors: ['CI[bot]'] }), [
    `repos/o/r/commits/${'a'.repeat(40)}/pulls`,
  ]);
});

test('trustedSources: the Source repo owner list is separate; unlisted owners are dropped', () => {
  const p = {
    author: 'ci[bot]',
    sources: [
      { repo: 'jewzaam/w', sha: 'a'.repeat(40) },
      { repo: 'jewzaam-labs/x', sha: 'b'.repeat(40) },
    ],
  } as RawPr;
  assert.deepEqual(
    trustedSources(p, ['ci[bot]'], ['Jewzaam']).map((s) => s.repo),
    ['jewzaam/w'],
  );
  assert.deepEqual(
    trustedSources(p, ['ci[bot]'], ['jewzaam-labs']).map((s) => s.repo),
    ['jewzaam-labs/x'],
  );
  assert.deepEqual(trustedSources(p, ['ci[bot]'], []), []);
});

// ---------- partial polls never shrink the list; restart serves the saved list; poll logging ----------
test('ghFetch: a later page failing keeps the earlier list of that kind and says so', async () => {
  const prs = [gql({ number: 7 }), gql({ number: 8 })];
  const cache = newPrCache();
  const ok = fakeGh(() => prs);
  await ghFetch({ ...U, cache, run: ok.run, ...fast, now: () => NOW });
  // the authored search now answers page 1 (only PR 8, more to come) and then fails on page 2
  let authored = 0;
  const inner = fakeGh(() => prs);
  const run: Run = async (c, args) => {
    const q = args.at(-1) ?? '';
    if (!q.includes('author:thelenorith')) return inner.run(c, args, {} as never);
    if (authored++ === 0) {
      const r = await inner.run(c, args, {} as never);
      const d = JSON.parse(r.stdout);
      d.data.s.nodes = d.data.s.nodes.filter((n: { number: number }) => n.number === 8);
      d.data.s.pageInfo = { hasNextPage: true, endCursor: 'abc' };
      return { ...r, stdout: JSON.stringify(d) };
    }
    return { code: 1, stdout: '', stderr: 'gh: HTTP 400', timedOut: false };
  };
  const sink: unknown[][] = [];
  const out = await ghFetch({ ...U, cache, run, ...fast, now: () => NOW + MIN, log: recordingLogger(sink) });
  assert.deepEqual(out.map((p) => p.number).sort(), [7, 8]);
  assert.deepEqual(out.stats?.kept, ['authored']);
  assert.match(String(sink[0]?.[1]), /authored search failed on page 2 .*kept 1 earlier PR\(s\), 1 refreshed/);
});

const card = (n: number) => ({ ...pr({ number: n }), reviewRequestedFrom: ['jewzaam'] });
const feedOf = (fetch: () => Promise<RawPr[]>, extra: object = {}) =>
  new PrFeed({ ...O, fetch, now: () => NOW, ...extra });

test('PrFeed: a partial poll keeps the cards of the part that failed, marked stale', async () => {
  let res: RawPr[] = [card(1), card(2), card(3)];
  const f = feedOf(async () => res);
  await f.poll();
  assert.equal(f.cards().length, 3);
  res = Object.assign([card(1)], { errors: ['authored search: gh failed: HTTP 502'] });
  await f.poll();
  assert.deepEqual(
    f.cards().map((c) => [c.number, !!c.stale]),
    [
      [1, false],
      [2, true],
      [3, true],
    ],
  );
  // a complete poll drops what is really gone
  res = [card(1)];
  await f.poll();
  assert.deepEqual(
    f.cards().map((c) => c.number),
    [1],
  );
  // a PR whose detail is not read yet keeps its card without any error
  res = Object.assign([card(1)], { missing: ['jewzaam-labs/hub#2'] });
  await f.poll();
  assert.deepEqual(
    f.cards().map((c) => c.number),
    [1],
  ); // 2 was not in the list: nothing to keep
});

test('PrFeed: the saved list is served (stale) after a restart until the first poll succeeds', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'prs-'));
  const cardsFile = path.join(dir, 'pr-cards.json');
  const a = feedOf(async () => [card(1), card(2)], { cardsFile });
  await a.poll();
  assert.equal(
    a.cards().every((c) => !c.stale),
    true,
  );
  const b = feedOf(async () => [card(1)], { cardsFile });
  assert.deepEqual(
    b.cards().map((c) => [c.number, c.stale]),
    [
      [1, true],
      [2, true],
    ],
  );
  assert.equal(b.updatedAt, null);
  assert.equal(b.asOf, NOW);
  // the first poll fails: the saved list stays; a missing detail keeps its card too
  const c = feedOf(async () => Object.assign([], { missing: ['jewzaam-labs/hub#2'] }) as RawPr[], { cardsFile });
  await c.poll();
  assert.deepEqual(
    c.cards().map((x) => x.number),
    [2],
  );
  const d = feedOf(async () => Promise.reject(new Error('boom')), { cardsFile });
  await d.poll();
  assert.equal(d.cards().length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('PrFeed: one INFO line per poll when the counts change, none when unchanged, a warning on failure', async () => {
  const sink: unknown[][] = [];
  const log = recordingLogger(sink);
  let res: RawPr[] = Object.assign([card(1), card(2)], { stats: { kinds: { authored: 2 }, pages: 1, kept: [] } });
  const f = feedOf(async () => res, { log });
  await f.poll();
  await f.poll();
  assert.equal(sink.length, 1);
  assert.match(String(sink[0]?.[1]), /poll: 2 cards \(ready 2\); searched authored 2; 1 page\(s\), 0 ms/);
  res = Object.assign([card(1)], { stats: { kinds: { authored: 1 }, pages: 1, kept: [] } });
  await f.poll();
  assert.equal(sink.length, 2);
  res = Object.assign([card(1)], { errors: ['authored search: x'] });
  await f.poll();
  assert.equal(sink.length, 3);
  assert.match(String(sink[2]?.[1]), /failed 1x in a row/);
});

test('PrFeed: a partial poll does not revive a PR that is in the fresh data but classified out', async () => {
  let res: RawPr[] = [card(1), card(2), card(3)];
  const f = feedOf(async () => res);
  await f.poll();
  // 2 is still listed but no longer asks for the owner (classified out); 3 is truly absent from the partial data
  res = Object.assign([card(1), { ...card(2), reviewRequestedFrom: [], everRequestedFrom: [] }], {
    errors: ['authored search: x'],
  });
  await f.poll();
  assert.deepEqual(
    f.cards().map((c) => [c.number, !!c.stale]),
    [
      [1, false],
      [3, true],
    ],
  );
});
