import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PrFeed, toRawPr } from '../src/service/prs.ts';
type GqlPr = Parameters<typeof toRawPr>[0];

// Shape of jewzaam-labs/automated-review-agent#21 on 2026-12-24 (public review data, trimmed): the marker reviews are
// posted by the owner's account "on behalf of" him; the automated account's own reviews have an empty body.
const OLD = '6e607e24dc686b8ae594c188dae53b7929cc4233';
const HEAD = '18f83d55db88c037149eae452dd444584261cdd6';
const MARK = 'Automated review on behalf of @jewzaam, posted without human review, using [jewzaam-reviews](x) v0.12.21';
const pr = (reviews: object[]): GqlPr =>
  ({
    number: 21,
    url: 'https://github.com/jewzaam-labs/automated-review-agent/pull/21',
    title: 't',
    isDraft: false,
    headRefOid: HEAD,
    baseRefName: 'main',
    updatedAt: '2026-12-24T21:59:00Z',
    author: { login: 'thelenorith' },
    repository: { nameWithOwner: 'jewzaam-labs/automated-review-agent' },
    labels: { nodes: [{ name: 'automated-review/findings' }] },
    reviewRequests: { nodes: [] },
    commits: { nodes: [{ commit: { committedDate: '2026-12-24T21:50:00Z' } }] },
    reviews: { nodes: reviews },
  }) as unknown as GqlPr;
const r = (login: string, oid: string, at: string, body: string) => ({
  author: { login },
  body,
  state: 'COMMENTED',
  submittedAt: at,
  commit: { oid },
});
const findings = async (g: GqlPr) => {
  const feed = new PrFeed({ githubUser: 'jewzaam', agentUser: 'thelenorith', fetch: async () => [toRawPr(g)] });
  await feed.poll();
  return feed.findings();
};

test('real #21: stale label with the last marker review at an older head: no findings', async () => {
  const g = pr([
    r('jewzaam', OLD, '2026-12-24T21:37:46Z', `${MARK}\n#### I0: x`),
    r('thelenorith', OLD, '2026-12-24T21:47:25Z', ''),
  ]);
  assert.deepEqual(await findings(g), []);
});

test('real #21: a review at the head without the marker (human or empty body) does not satisfy the gate', async () => {
  const g = pr([
    r('jewzaam', OLD, '2026-12-24T21:37:46Z', `${MARK}\n#### I0: x`),
    r('jewzaam', HEAD, '2026-12-24T21:58:00Z', 'looks wrong to me'),
    r('thelenorith', HEAD, '2026-12-24T21:58:30Z', ''),
  ]);
  assert.deepEqual(await findings(g), []);
});

test('real #21: the marker review at the head lands: findings at that head', async () => {
  const g = pr([
    r('jewzaam', OLD, '2026-12-24T21:37:46Z', `${MARK}\n#### I0: x`),
    r('jewzaam', HEAD, '2026-12-24T21:59:16Z', `${MARK}\n#### I0: y`),
  ]);
  const out = await findings(g);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.sha, HEAD);
});

test('error status description is read as the failure reason', () => {
  const g = pr([]);
  (g as unknown as { commits: unknown }).commits = {
    nodes: [
      {
        commit: {
          committedDate: '2026-12-24T21:50:00Z',
          statusCheckRollup: {
            contexts: {
              nodes: [
                {
                  __typename: 'StatusContext',
                  context: 'automated-review/error',
                  state: 'ERROR',
                  description: 'timeout',
                },
              ],
            },
          },
        },
      },
    ],
  };
  assert.equal(toRawPr(g).reviewErrorWhy, 'timeout');
  assert.equal(toRawPr(g).reviewErrorAtHead, true);
});

test('error status with an empty description still marks the head', () => {
  const g = pr([]);
  (g as unknown as { commits: unknown }).commits = {
    nodes: [
      {
        commit: {
          committedDate: '2026-12-24T21:50:00Z',
          statusCheckRollup: {
            contexts: { nodes: [{ __typename: 'StatusContext', context: 'automated-review/error', state: 'FAILURE' }] },
          },
        },
      },
    ],
  };
  const r = toRawPr(g);
  assert.equal(r.reviewErrorAtHead, true);
  assert.equal(r.reviewErrorWhy, undefined);
});
