import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { PrFeed, type RawPr } from '../src/service/prs.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

type F = { key: string; url: string; sha: string; mine: boolean };
const URL5 = 'https://github.com/o/r/pull/5';
const f = (sha: string, n = 5, mine = true): F => ({
  key: `o/r#${n}`,
  url: `https://github.com/o/r/pull/${n}`,
  sha,
  mine,
});

// A fake feed whose findings can change between polls (the hub polls at start and every minute).
async function setup(t: { after(fn: () => unknown): void }, first: F[]) {
  let cur = first;
  const feed = {
    cards: () => [],
    lastError: null,
    updatedAt: 1,
    announced: () => [] as string[],
    findings: () => cur,
    poll: async () => {},
  };
  const h = makeHub({ hub: { prFeed: feed as never } });
  t.after(h.cleanup);
  await h.hub.start();
  await h.settle();
  const poll = async (next: F[]) => {
    cur = next;
    h.clock.advance(60_000);
    await h.settle();
  };
  return { h, poll };
}
const notices = (h: Harness) => h.chat.said.filter((s) => /automated review found issues/.test(s.text));
const owned = async (h: Harness) => {
  const id = await h.thread('author');
  await h.hub.incoming({ threadId: id, text: 'go', origin: 'discord' });
  h.runner.emit({ type: 'assistant.text', key: id, text: `Opened ${URL5}`, final: true });
  await h.settle();
  return id;
};

test('findings: fires once per (PR, head); a new head fires again; first poll sends nothing', async (t) => {
  const { h, poll } = await setup(t, [f('a'.repeat(40))]); // already there at start: recorded only
  const id = await owned(h);
  await poll([f('a'.repeat(40))]);
  assert.equal(notices(h).length, 0, 'old findings are not announced');
  await poll([]); // label gone (re-review)
  await poll([f('b'.repeat(40))]);
  const n = notices(h);
  assert.equal(n.length, 1);
  assert.equal(n[0]!.target, id);
  assert.equal(n[0]!.mention, true);
  assert.equal(n[0]!.text, `[o/r#5](${URL5}): automated review found issues at bbbbbbb.`);
  assert.match(h.runner.sent.at(-1)!.text, /^\[automated, review\] .*bbbbbbb/);
  await poll([f('b'.repeat(40))]);
  assert.equal(notices(h).length, 1, 'same head: not again');
  await poll([f('c'.repeat(40))]);
  assert.equal(notices(h).length, 2, 'new head with findings: again');
});

test('findings: a PR with no owning thread goes to main', async (t) => {
  const { h, poll } = await setup(t, []);
  await poll([f('d'.repeat(40), 9)]);
  const n = notices(h);
  assert.equal(n.length, 1);
  assert.equal(n[0]!.target, 'main');
  assert.equal(n[0]!.mention, true);
});

test('findings: record survives a restart (no repeat)', async (t) => {
  const { h, poll } = await setup(t, []);
  await poll([f('e'.repeat(40))]);
  assert.equal(notices(h).length, 1);
  await h.hub.stop();
  const saved = JSON.parse(fs.readFileSync(`${h.settings.stateDir}/hub.json`, 'utf8')) as {
    findingsNotified: string[];
  };
  assert.deepEqual(saved.findingsNotified, [`o/r#5@${'e'.repeat(40)}`]);
});

const raw = (over: Partial<RawPr>): RawPr =>
  ({
    repo: 'o/r',
    number: 5,
    url: URL5,
    title: 't',
    author: 'bot',
    headSha: 'f'.repeat(40),
    updatedAt: new Date().toISOString(),
    reviewRequestedFrom: [],
    checks: [],
    labels: [],
    ...over,
  }) as RawPr;

const rev = { sha: 'f'.repeat(40), findings: 1 }; // a review of the head

test('PrFeed.findings: label findings at the head; dismissed and other labels are left out', async () => {
  const prs = [
    raw({ reviewLabel: 'findings', agentReview: rev }),
    raw({ number: 6, reviewLabel: 'findings', labels: ['review-dismissed'], agentReview: rev }),
    raw({ number: 7, reviewLabel: 'ready' }),
  ];
  const feed = new PrFeed({ githubUser: 'me', agentUser: 'bot', fetch: async () => prs });
  await feed.poll();
  assert.deepEqual(feed.findings(), [{ key: 'o/r#5', url: URL5, sha: 'f'.repeat(40), mine: true }]);
});

test('findings: a stale label (no review at the new head) is not announced or recorded; the review landing announces once', async (t) => {
  const OLD = 'a'.repeat(40);
  const NEW = 'f'.repeat(40);
  let review = OLD; // sha of the latest review
  let head = OLD;
  const feedPr = (): RawPr => ({
    repo: 'o/r',
    number: 5,
    url: URL5,
    title: 't',
    author: 'x',
    isDraft: false,
    headSha: head,
    updatedAt: new Date(0).toISOString(),
    checks: [],
    reviewRequestedFrom: [],
    reviewLabel: 'findings',
    agentReview: { sha: review, findings: 1 },
  });
  const feed = new PrFeed({ githubUser: 'u', agentUser: 'a', fetch: async () => [feedPr()] });
  const h = makeHub({ hub: { prFeed: feed } });
  t.after(h.cleanup);
  await h.hub.start();
  await h.settle();
  await owned(h);
  const poll = async () => {
    h.clock.advance(60_000);
    await h.settle();
  };
  head = NEW; // push: label still findings, review still of the old head
  await poll();
  assert.equal(notices(h).length, 0, 'no review at the new head: nothing announced');
  const saved = JSON.parse(fs.readFileSync(`${h.settings.stateDir}/hub.json`, 'utf8')) as {
    findingsNotified?: string[];
  };
  assert.ok(!(saved.findingsNotified ?? []).some((k) => k.endsWith(`@${NEW}`)), 'and nothing recorded');
  review = NEW; // the review of the new head lands with findings
  await poll();
  assert.equal(notices(h).length, 1);
  await poll();
  assert.equal(notices(h).length, 1, 'same head: not again');
});

test('findings: a failed send is not recorded; the next poll retries and records once', async (t) => {
  const { h, poll } = await setup(t, []);
  h.chat.failSay = new Error('discord down');
  await poll([f('9'.repeat(40))]);
  assert.equal(notices(h).length, 0);
  const rec = () =>
    (JSON.parse(fs.readFileSync(`${h.settings.stateDir}/hub.json`, 'utf8')) as { findingsNotified: string[] })
      .findingsNotified;
  await poll([f('9'.repeat(40))]);
  assert.equal(notices(h).length, 1, 'retried');
  await poll([f('9'.repeat(40))]);
  assert.equal(notices(h).length, 1, 'then once');
  await h.hub.stop();
  assert.deepEqual(rec(), [`o/r#5@${'9'.repeat(40)}`]);
});

test('findings: a PR by another author gets the owner post but no session message', async (t) => {
  const { h, poll } = await setup(t, []);
  const id = await owned(h);
  const before = h.runner.sent.length;
  await poll([f('b'.repeat(40), 5, false)]);
  assert.equal(notices(h).length, 1, 'the owner is told');
  assert.equal(h.runner.sent.length, before, 'the session is not');
  assert.equal(id.length > 0, true);
});

test('PrFeed.readyDrafts: only an agent-flow draft with label ready and a review at the head', async () => {
  const prs = [
    raw({
      isDraft: true,
      labels: ['agent/done'],
      reviewLabel: 'ready',
      agentReview: { sha: 'f'.repeat(40), findings: 0 },
    }),
    raw({ number: 9, isDraft: true, reviewLabel: 'ready', agentReview: { sha: 'f'.repeat(40), findings: 0 } }),
    raw({ number: 6, isDraft: false, reviewLabel: 'ready', agentReview: { sha: 'f'.repeat(40), findings: 0 } }),
    raw({ number: 7, isDraft: true, reviewLabel: 'ready' }),
    raw({ number: 8, isDraft: true, reviewLabel: 'findings', agentReview: rev }),
  ];
  const feed = new PrFeed({ githubUser: 'me', agentUser: 'bot', fetch: async () => prs });
  await feed.poll();
  assert.deepEqual(feed.readyDrafts(), [{ key: 'o/r#5', url: URL5, sha: 'f'.repeat(40), mine: true }]);
});
