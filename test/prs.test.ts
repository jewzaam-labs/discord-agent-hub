import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyPr, PrFeed, ghFetch, toRawPr } from '../src/service/prs.ts';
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
    { state: 'reviewing', tag: 'running 4m', tone: 'b', detail: 'sha aaaaaaa' },
  ],
  [
    'reviewing without startedAt falls back to the push time',
    {
      agentReview: null,
      pushedAt: iso(9 * MIN),
      checks: [{ name: 'automated-review', status: 'in_progress', conclusion: null }],
    },
    { state: 'reviewing', tag: 'running 9m' },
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

test('ghFetch: one gh api graphql call, dedups, validates logins, surfaces errors', async () => {
  const calls: { cmd: string; args: string[] }[] = [];
  const dup = gql();
  const other = gql({ number: 9, repository: { nameWithOwner: 'thelenorith/x' } });
  const run: Run = async (cmd, args) => {
    calls.push({ cmd, args });
    return {
      code: 0,
      stdout: JSON.stringify({ data: { r0: { nodes: [dup, null, {}] }, a0: { nodes: [dup, other] } } }),
      stderr: '',
      timedOut: false,
    };
  };
  const out = await ghFetch({
    githubUser: 'jewzaam',
    agentUser: 'thelenorith',
    owners: ['jewzaam', 'jewzaam-labs', 'thelenorith'],
    run,
  });
  assert.deepEqual(out.map((p) => `${p.repo}#${p.number}`).sort(), ['jewzaam-labs/hub#7', 'thelenorith/x#9']);
  assert.equal(calls.length, 1);
  // without owners only the two identities are searched
  calls.length = 0;
  await ghFetch({ githubUser: 'u', agentUser: 'a', run });
  assert.ok(!(calls[0]?.args.at(-1) ?? '').includes('user:jewzaam'));
  assert.ok((calls[0]?.args.at(-1) ?? '').includes('user:u ') && (calls[0]?.args.at(-1) ?? '').includes('user:a '));
  calls.length = 0;
  await ghFetch({
    githubUser: 'jewzaam',
    agentUser: 'thelenorith',
    owners: ['jewzaam', 'jewzaam-labs', 'thelenorith'],
    run,
  });
  assert.equal(calls[0]?.cmd, 'gh');
  const q = calls[0]?.args.at(-1) ?? '';
  assert.deepEqual(calls[0]?.args.slice(0, 3), ['api', 'graphql', '-f']);
  // GraphQL cost: two searches whatever the number of owners, all owners OR'ed in each
  assert.equal(q.split('search(').length - 1, 2);
  assert.ok(q.includes('is:pr is:open user:jewzaam user:jewzaam-labs user:thelenorith review-requested:jewzaam'));
  for (const frag of [
    'review-requested:jewzaam',
    'author:thelenorith',
    'user:jewzaam-labs',
    'reviewDecision',
    'mergeStateStatus',
    'statusCheckRollup',
    'headRefOid',
    'reviewRequests',
    'committedDate',
  ])
    assert.ok(q.includes(frag), frag);

  await assert.rejects(ghFetch({ githubUser: 'x" OR', agentUser: 'a', run }), /invalid login/);
  const bad =
    (over: Partial<Awaited<ReturnType<Run>>>): Run =>
    async () => ({ code: 0, stdout: '', stderr: '', timedOut: false, ...over });
  await assert.rejects(
    ghFetch({ githubUser: 'a', agentUser: 'b', run: bad({ code: 1, stderr: 'auth required\nmore' }) }),
    /gh failed: auth required/,
  );
  await assert.rejects(
    ghFetch({ githubUser: 'a', agentUser: 'b', run: bad({ timedOut: true, code: -1 }) }),
    /timed out/,
  );
  await assert.rejects(ghFetch({ githubUser: 'a', agentUser: 'b', run: bad({ stdout: 'not json' }) }), /unreadable/);
  await assert.rejects(
    ghFetch({ githubUser: 'a', agentUser: 'b', run: bad({ stdout: '{"data":null,"errors":[]}' }) }),
    /no data/,
  );
});

test('classifyPr: approval by another user, or by the owner on an older commit, is not approved', () => {
  const base = { reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', checks: [ok()] };
  const other = classifyPr(pr({ ...base, approvals: [{ login: 'mallory', sha: SHA }] }), NOW, O);
  assert.notEqual(other?.state, 'approved');
  const stale = classifyPr(pr({ ...base, approvals: [{ login: 'jewzaam', sha: 'b'.repeat(40) }] }), NOW, O);
  assert.notEqual(stale?.state, 'approved');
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

test('PrFeed logs when the error changes and when it recovers', async () => {
  const rec: unknown[][] = [];
  let mode: 'a' | 'b' | 'ok' = 'a';
  const feed = new PrFeed({
    githubUser: 'u',
    agentUser: 'a',
    fetch: async () => {
      if (mode === 'ok') return [];
      throw new Error(mode === 'a' ? 'boom a' : 'boom b');
    },
    log: recordingLogger(rec),
  });
  await feed.poll();
  await feed.poll(); // same error: not logged again
  mode = 'b';
  await feed.poll();
  mode = 'ok';
  await feed.poll();
  await feed.poll();
  const logs = rec.map((a) => a.join(': '));
  assert.equal(logs.length, 3);
  assert.match(logs[0]!, /boom a/);
  assert.match(logs[1]!, /boom b/);
  assert.match(logs[2]!, /recovered/);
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
  assert.deepEqual([card?.state, card?.tag], ['reviewing', 'running 5m']);
  // a crashed task's leftover (older than 2 h), or a review already posted at this head, is not "running"
  const stale = { ...running, reviewRunningSince: iso(3 * 60 * MIN), agentReview: null, approvals: [] };
  assert.equal(classifyPr(stale, NOW, O)?.state, 'pending');
  const done = { ...running, agentReview: { sha: running.headSha, findings: 0 }, approvals: [] };
  assert.notEqual(classifyPr(done, NOW, O)?.state, 'reviewing');
});

test('forced review (owner Queue / Start now): queued by you, a forced re-review shows running, a failure shows its reason', () => {
  const at = (state: string, description: string) => withStatusFor(state, description);
  const queued = at('PENDING', 'queued by owner, review starting');
  assert.equal(queued.reviewRunningSince, undefined);
  const c = classifyPr({ ...queued, agentReview: null, approvals: [] }, NOW, O);
  assert.deepEqual([c?.state, c?.tag], ['pending', 'queued by you']);
  const lost = classifyPr({ ...queued, reviewQueuedSince: iso(40 * MIN), agentReview: null, approvals: [] }, NOW, O);
  assert.equal(lost?.tag, 'queued', 'a forced request that never started falls back to the plain queue');
  const forced = at('PENDING', 'forced review running');
  const reviewed = { agentReview: { sha: forced.headSha, findings: 0 }, approvals: [] };
  assert.equal(
    classifyPr({ ...forced, ...reviewed }, NOW, O)?.state,
    'reviewing',
    'forced re-review of a reviewed head',
  );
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
  const queued = { ...base, reviewFailed: undefined, reviewQueuedSince: iso(2 * MIN), approvals: [] };
  assert.equal(classifyPr({ ...queued, agentReview: rev(30) }, NOW, O)?.tag, 'queued by you');
  assert.notEqual(classifyPr({ ...queued, agentReview: rev(1) }, NOW, O)?.tag, 'queued by you');
});

test('classifyPr: no workflow and no label = manual-review, in Ready for the owner; the label or the workflow makes it automatic', () => {
  const manual = classifyPr(pr({ autoReview: false, agentReview: null }), NOW, O);
  assert.deepEqual([manual?.state, manual?.tag, manual?.tone], ['ready', 'manual-review', 'r']);
  assert.equal(
    classifyPr(pr({ autoReview: false, agentReview: null, reviewRequestedFrom: [], author: 'x' }), NOW, O),
    null,
    'not for the owner',
  );
  assert.equal(
    classifyPr(pr({ autoReview: false, labels: ['automated-review'], agentReview: null }), NOW, O)?.state,
    'pending',
  );
  assert.equal(classifyPr(pr({ autoReview: true, agentReview: null }), NOW, O)?.state, 'pending');
  assert.equal(classifyPr(pr({ agentReview: null }), NOW, O)?.state, 'pending', 'unknown counts as automatic');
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

test('state labels leave the legacy signals alone: running status and forced queue beat the label', () => {
  const running = { ...noRev, reviewRunningSince: iso(4 * MIN) };
  assert.equal(lab('error', running)?.tag, 'running 4m');
  assert.equal(lab('pending', running)?.state, 'reviewing');
  assert.equal(lab('error', { ...noRev, reviewQueuedSince: iso(MIN) })?.tag, 'queued by you');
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

test('a state label opts a PR in to the review lists like the automated-review label', () => {
  const plain = { ...noRev, autoReview: false };
  assert.equal(classifyPr(pr(plain), NOW, O)?.tag, 'manual-review');
  assert.equal(lab('reviewing', plain)?.state, 'reviewing');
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
  const entries: unknown[][] = [];
  const log = recordingLogger(entries);
  const f = new PrFeed({ ...O, now: () => NOW, log, fetch: async () => [pr({ ...noRev, reviewLabelConflict: true })] });
  await f.poll();
  await f.poll();
  assert.equal(f.cards()[0]?.tag, 'queued');
  assert.equal(JSON.stringify(entries).split('several automated-review/').length - 1, 1);
});
