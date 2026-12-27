import assert from 'node:assert/strict';
import test from 'node:test';
import type { RawPr } from '../src/service/prs.ts';
import { makeHub } from '../testkit/fake-runner.ts';

const bump = (sources: { prs?: string[] }[], number = 9, author = 'ci[bot]'): RawPr =>
  ({
    repo: 'o/k3s',
    number,
    author,
    sources: sources.map((s) => ({ repo: 'o/r', sha: 'a'.repeat(40), ...s })),
  }) as RawPr;

const started = async (t: { after(f: () => unknown): void }) => {
  const h = makeHub({ settings: { bumpAuthors: ['CI[bot]'], autoReviewOwners: ['O'] } });
  t.after(h.cleanup);
  await h.hub.start();
  const st = (h.hub as unknown as { store: { state: import('../src/service/state.ts').PersistedState } }).store.state;
  st.prOrigin['o/r#1'] = 'T1';
  st.prOrigin['o/r#2'] = 'T2';
  return { h, st };
};

test('bump PR: the newest registered Source owns it, end=notify; a body edit moves it', async (t) => {
  const { h, st } = await started(t);
  h.hub.inferBumpOwners([bump([{ prs: ['o/r#1'] }])]);
  assert.deepEqual([st.prOrigin['o/k3s#9'], st.prEnd?.['o/k3s#9']], ['T1', 'notify']);
  h.hub.inferBumpOwners([bump([{ prs: ['o/r#1'] }, { prs: ['o/r#2'] }])]);
  assert.equal(st.prOrigin['o/k3s#9'], 'T2');
  h.hub.inferBumpOwners([bump([{ prs: ['o/r#1'] }, { prs: ['o/r#2'] }, { prs: ['o/r#99'] }])]); // newest unregistered: older line stands in
  assert.equal(st.prOrigin['o/k3s#9'], 'T2');
});

test('bump PR: no match, unknown sha or unresolved newest line leaves it alone', async (t) => {
  const { h, st } = await started(t);
  h.hub.inferBumpOwners([
    bump([{ prs: [] }]),
    bump([{ prs: ['o/r#99'] }], 10),
    bump([{ prs: ['o/r#1'] }, {}], 11),
    bump([], 12),
  ]);
  for (const n of [9, 10, 11, 12]) assert.equal(st.prOrigin[`o/k3s#${n}`], undefined);
});

test('bump PR: an explicit registration is not overridden, and ends the inference', async (t) => {
  const { h, st } = await started(t);
  st.prOrigin['o/k3s#9'] = 'T3';
  st.prEnd = { 'o/k3s#9': 'silent' };
  h.hub.inferBumpOwners([bump([{ prs: ['o/r#1'] }])]);
  assert.deepEqual([st.prOrigin['o/k3s#9'], st.prEnd['o/k3s#9']], ['T3', 'silent']);
  h.hub.inferBumpOwners([bump([{ prs: ['o/r#1'] }], 10)]);
  assert.equal(st.prOrigin['o/k3s#10'], 'T1');
  st.prOrigin['o/k3s#10'] = 'T3'; // what !pr-owner / pr-register do: they also drop the key from prInferred
  st.prInferred = st.prInferred?.filter((k) => k !== 'o/k3s#10');
  h.hub.inferBumpOwners([bump([{ prs: ['o/r#2'] }], 10)]);
  assert.equal(st.prOrigin['o/k3s#10'], 'T3');
});

test('bump PR: only listed authors (case-insensitive) and Source repos of autoReviewOwners count', async (t) => {
  const { h, st } = await started(t);
  h.hub.inferBumpOwners([bump([{ prs: ['o/r#1'] }], 20, 'mallory'), bump([{ prs: ['o/r#1'] }], 21, '')]);
  assert.equal(st.prOrigin['o/k3s#20'], undefined);
  assert.equal(st.prOrigin['o/k3s#21'], undefined);
  const foreign = bump([{ prs: ['o/r#2'] }], 22);
  foreign.sources![0]!.repo = 'evil/r';
  h.hub.inferBumpOwners([foreign]);
  assert.equal(st.prOrigin['o/k3s#22'], undefined);
  const mixed = bump([{ prs: ['o/r#1'] }, { prs: ['o/r#2'] }], 23);
  mixed.sources![1]!.repo = 'evil/r'; // ignored line: the older covered one stands
  h.hub.inferBumpOwners([mixed]);
  assert.equal(st.prOrigin['o/k3s#23'], 'T1');
});

test('bump PR: no bumpAuthors configured = inert', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const st = (h.hub as unknown as { store: { state: import('../src/service/state.ts').PersistedState } }).store.state;
  st.prOrigin['o/r#1'] = 'T1';
  h.hub.inferBumpOwners([bump([{ prs: ['o/r#1'] }])]);
  assert.equal(st.prOrigin['o/k3s#9'], undefined);
});

test('bump PR: bumpSourceOwners overrides the autoReviewOwners fallback for Source repos', async (t) => {
  const h = makeHub({ settings: { bumpAuthors: ['ci[bot]'], autoReviewOwners: ['o'], bumpSourceOwners: ['jewzaam'] } });
  t.after(h.cleanup);
  await h.hub.start();
  const st = (h.hub as unknown as { store: { state: import('../src/service/state.ts').PersistedState } }).store.state;
  st.prOrigin['jewzaam/w#1'] = 'T1';
  const jz = bump([{ prs: ['jewzaam/w#1'] }], 30);
  jz.sources![0]!.repo = 'jewzaam/w';
  const own = bump([{ prs: ['jewzaam/w#1'] }], 31); // repo o/r: not in bumpSourceOwners
  h.hub.inferBumpOwners([jz, own]);
  assert.equal(st.prOrigin['o/k3s#30'], 'T1');
  assert.equal(st.prOrigin['o/k3s#31'], undefined);
});
