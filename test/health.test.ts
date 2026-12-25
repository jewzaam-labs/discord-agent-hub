import assert from 'node:assert/strict';
import test from 'node:test';
import { healthNotices } from '../src/service/health.ts';
import { ghFetch, newPrCache, PrFeed, type RawPr } from '../src/service/prs.ts';
import type { Run } from '../src/service/review.ts';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const MIN = 60_000;
const H = 'a'.repeat(40);
const URL = 'https://github.com/o/r/pull/5';
const raw = (over: Partial<RawPr> = {}): RawPr => ({
  repo: 'o/r',
  number: 5,
  url: URL,
  title: 't',
  author: 'bot',
  isDraft: false,
  headSha: H,
  updatedAt: new Date(NOW - 5 * MIN).toISOString(),
  baseRef: 'main',
  baseOid: 'b'.repeat(40),
  reviewRequestedFrom: ['me'],
  checks: [],
  labels: [],
  ...over,
});
const run = (p: RawPr, tracked = true) => healthNotices(p, NOW, { githubUser: 'me' }, tracked);
const keys = (p: RawPr, tracked = true) => run(p, tracked).map((n) => n.key.split(':')[0]);
const idle = (m: number) => new Date(NOW - m * MIN).toISOString();

test('draft with no reviewer: the 15 minute note, then the 3 hour note with a user post; neither earlier', () => {
  const d = { isDraft: true, reviewRequestedFrom: [] };
  assert.deepEqual(keys(raw({ ...d, updatedAt: idle(14) })), []);
  const n = run(raw({ ...d, updatedAt: idle(15) }));
  assert.deepEqual(
    n.map((x) => x.key),
    [`draft:o/r#5@${H}`],
  );
  assert.match(n[0]!.session, /gh pr ready <pr>.*--add-reviewer me\)/);
  assert.equal(n[0]!.user, undefined);
  assert.deepEqual(keys(raw({ ...d, updatedAt: idle(179) })), ['draft']);
  const l = run(raw({ ...d, updatedAt: idle(181) }));
  assert.deepEqual(
    l.map((x) => x.key),
    [`draft3h:o/r#5@${H}`],
  );
  assert.match(l[0]!.session, /STILL a draft.*3 hours/);
  assert.match(l[0]!.user!, /still a draft with no reviewer requested, 3 hours/);
  assert.deepEqual(keys(raw({ ...d, reviewRequestedFrom: ['x'], updatedAt: idle(200) })), [], 'a reviewer is asked');
  assert.deepEqual(keys(raw({ isDraft: false, reviewRequestedFrom: [], updatedAt: idle(200) })), [], 'not a draft');
  assert.equal(keys(raw({ ...d, updatedAt: idle(200) }), false).length, 1, 'an untracked draft is still nagged');
});

test('conflict: once per head and base commit; unknown mergeable is silent; text names the base', () => {
  const a = run(raw({ mergeable: 'CONFLICTING' }));
  assert.equal(a.length, 1);
  assert.equal(
    a[0]!.session,
    `${URL} at aaaaaaa conflicts with main; it is not reviewed until that is resolved. Rebase onto main (linear, no merge commits) and push.`,
  );
  const moved = run(raw({ mergeable: 'CONFLICTING', baseOid: 'c'.repeat(40) }));
  assert.notEqual(a[0]!.key, moved[0]!.key, 'the base moved: a new key');
  assert.notEqual(a[0]!.key, run(raw({ mergeable: 'CONFLICTING', headSha: 'd'.repeat(40) }))[0]!.key);
  assert.deepEqual(keys(raw({ mergeable: 'UNKNOWN' })), []);
});

test('behind: only when the base has no merge queue (unknown = silent); a conflict wins', () => {
  const b = { mergeStateStatus: 'BEHIND' };
  assert.deepEqual(keys(raw({ ...b, mergeQueue: false })), ['behind']);
  assert.deepEqual(keys(raw({ ...b, mergeQueue: true })), []);
  assert.deepEqual(keys(raw(b)), [], 'not asked or failed lookup');
  assert.deepEqual(keys(raw({ ...b, mergeQueue: false, mergeable: 'CONFLICTING' })), ['conflict']);
});

test('ci: failing checks by name, automated-review* ignored, names sanitised and capped', () => {
  const c = (name: string, conclusion: string | null, status: 'completed' | 'in_progress' = 'completed') => ({
    name,
    status,
    conclusion,
  });
  const n = run(
    raw({
      checks: [
        c('build', 'failure'),
        c('lint', 'timed_out'),
        c('build', 'failure'),
        c('automated-review', 'failure'),
        c('automated-review/error', 'failure'),
        c('ok', 'success'),
        c('running', null, 'in_progress'),
        c('@everyone `x` <b>' + 'z'.repeat(200), 'startup_failure'),
      ],
    }),
  );
  assert.equal(n.length, 1);
  assert.match(
    n[0]!.session,
    /^CI failing on \S+ at aaaaaaa: build, lint, everyone +x +b z{40,60}\. Fix it and push\.$/,
  );
  assert.ok(!/[@`<>]/.test(n[0]!.session.replace(URL, '')));
  assert.deepEqual(keys(raw({ checks: [c('automated-review', 'failure')] })), []);
});

test("changes requested: the owner's review only, once per review id, link only when it is a GitHub link", () => {
  const cr = (id: string, login = 'me', url: string | undefined = `${URL}#pullrequestreview-1`) => ({
    login,
    id,
    sha: 'e'.repeat(40),
    ...(url ? { url } : {}),
  });
  const n = run(raw({ changesRequests: [cr('R1'), cr('R2', 'other')] }));
  assert.equal(n.length, 1);
  assert.equal(n[0]!.key, 'changes:R1');
  assert.equal(
    n[0]!.session,
    `me requested changes on ${URL} at eeeeeee: ${URL}#pullrequestreview-1\nfix the requested changes`,
  );
  assert.equal(
    run(raw({ changesRequests: [cr('R3', 'me', 'https://evil.example/x')] }))[0]!.session.includes('evil'),
    false,
  );
});

test('dismissed and untracked PRs get no notices (except the draft note for an untracked draft)', () => {
  const bad = {
    mergeable: 'CONFLICTING' as const,
    checks: [{ name: 'b', status: 'completed' as const, conclusion: 'failure' }],
  };
  assert.deepEqual(keys(raw({ ...bad, labels: ['review-dismissed'] })), []);
  assert.deepEqual(keys(raw(bad), false), []);
  assert.deepEqual(
    keys(raw({ ...bad, isDraft: true, reviewRequestedFrom: [], labels: ['review-dismissed'], updatedAt: idle(300) })),
    [],
  );
});

test('PrFeed.health: tracked PRs only (the owner follows them), as of the last poll', async () => {
  const mine = raw({ mergeable: 'CONFLICTING' });
  const other = raw({ number: 6, mergeable: 'CONFLICTING', reviewRequestedFrom: [] }); // never asked for the owner: in no list
  const feed = new PrFeed({ githubUser: 'me', agentUser: 'bot', now: () => NOW, fetch: async () => [mine, other] });
  await feed.poll();
  assert.deepEqual(
    feed.health().map((n) => n.pr),
    ['o/r#5'],
  );
});

// ---------- ghFetch: the new fields and the merge-queue lookup ----------
function gh(opts: { queue: boolean; failQueue?: boolean; state?: string }) {
  const calls: string[] = [];
  const pr = {
    id: 'ID5',
    number: 5,
    url: URL,
    title: 't',
    isDraft: false,
    headRefOid: H,
    baseRefName: 'main',
    updatedAt: '2026-12-20T11:55:00Z',
    reviewDecision: null,
    author: { login: 'bot' },
    repository: { nameWithOwner: 'o/r' },
    reviewRequests: { nodes: [{ requestedReviewer: { login: 'me' } }] },
    commits: { nodes: [] },
  };
  const run: Run = async (_c, args) => {
    const q = args.at(-1) ?? '';
    calls.push(q);
    let data: unknown;
    if (q.includes('search(')) data = { s: { pageInfo: { hasNextPage: false }, nodes: [pr] } };
    else if (q.includes('mergeQueue(')) {
      if (opts.failQueue) return { code: 1, stdout: '', stderr: 'boom', timedOut: false };
      data = { repository: { mergeQueue: opts.queue ? { id: 'Q' } : null } };
    } else if (q.includes('mergeStateStatus'))
      data = {
        nodes: [
          { id: 'ID5', mergeable: 'MERGEABLE', mergeStateStatus: opts.state ?? 'BEHIND', baseRefOid: 'c'.repeat(40) },
        ],
      };
    else if (q.includes('reviews(last'))
      data = {
        nodes: [
          {
            id: 'ID5',
            reviews: {
              nodes: [
                {
                  id: 'R9',
                  url: `${URL}#pullrequestreview-9`,
                  body: 'x',
                  submittedAt: '2026-12-20T11:00:00Z',
                  state: 'CHANGES_REQUESTED',
                  author: { login: 'me' },
                  commit: { oid: H },
                },
              ],
            },
            reviewThreads: { nodes: [] },
            timelineItems: { nodes: [] },
          },
        ],
      };
    else data = { w0: { object: null } };
    return { code: 0, stdout: JSON.stringify({ data }), stderr: '', timedOut: false };
  };
  return { run, calls };
}
const U = { githubUser: 'me', agentUser: 'bot', owners: ['me', 'bot'] };
const fast = { sleep: async () => {}, random: () => 0.5, now: () => NOW };

test('ghFetch: base commit, owner review id and url, merge queue looked up only for a behind PR and cached', async () => {
  const g = gh({ queue: false });
  const cache = newPrCache();
  const [p] = await ghFetch({ ...U, cache, run: g.run, ...fast });
  assert.equal(p!.baseOid, 'c'.repeat(40));
  assert.equal(p!.mergeQueue, false);
  assert.deepEqual(p!.changesRequests, [{ login: 'me', id: 'R9', url: `${URL}#pullrequestreview-9`, sha: H }]);
  const q = g.calls.filter((c) => c.includes('mergeQueue('));
  assert.equal(q.length, 1);
  assert.ok(q[0]!.includes('mergeQueue(branch: "main")'));
  await ghFetch({ ...U, cache, run: g.run, ...fast });
  assert.equal(g.calls.filter((c) => c.includes('mergeQueue(')).length, 1, 'cached');
  const [q2] = await ghFetch({ ...U, run: gh({ queue: true }).run, ...fast });
  assert.equal(q2!.mergeQueue, true);
});

test('ghFetch: no merge-queue lookup when not behind; a failed lookup leaves it unknown without failing the poll', async () => {
  const clean = gh({ queue: false, state: 'CLEAN' });
  const [a] = await ghFetch({ ...U, run: clean.run, ...fast });
  assert.equal(a!.mergeQueue, undefined);
  assert.equal(clean.calls.filter((c) => c.includes('mergeQueue(')).length, 0);
  const bad = gh({ queue: false, failQueue: true });
  const out = await ghFetch({ ...U, run: bad.run, ...fast });
  assert.equal(out[0]!.mergeQueue, undefined);
  assert.equal(out.errors, undefined);
});
