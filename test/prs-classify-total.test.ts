// classifyPr over the cross product of every input (testkit/classify-table.ts): total, label-safe, and as documented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, allConfigs, outcome, prove } from '../testkit/classify-table.ts';
import type { Cfg } from '../testkit/classify-table.ts';

// Exhaustive for the canonical gate combo (owner requested); sampled elsewhere (see allConfigs). scripts/classify-table.mjs proves all of it.
const STRIDE = 61;
const configs = allConfigs(STRIDE);
const real: string[] = [];
configs.forEach((c, i) => (real[i] = outcome(c))); // each combination is classified once for all tests
const STATES = new Set(['ready', 'pending', 'reviewing', 'editing', 'approved', 'dismissed']);
const without = new Map<string, string>(); // outcome of the same PR with no state label
const keys = configs.map((c) => [...Object.values(c)].filter((_, k) => k !== 8).join()); // dimension 8 is the label
configs.forEach((c, i) => {
  if (c.label === 'none') without.set(keys[i] ?? '', real[i] ?? '');
});

test('every combination matches the documented first-match rules, and every rule is reachable', () => {
  const { mismatches, used } = prove(configs, real);
  assert.deepEqual(mismatches.slice(0, 3), []);
  for (let n = 1; n <= RULES.length; n++) assert.ok(used.get(n), `rule ${n} never matched`);
});

test('totality: a PR is in a chip, or in the legitimate NONE set only', () => {
  configs.forEach((c, i) => {
    const r = real[i] ?? '';
    if (r === 'NONE') {
      const known = c.requested === '1' || c.changesReq === '1' || c.everReq === '1';
      const asked = c.requested === '1';
      const legit =
        (!known && c.approvedHead === '0') || // never his
        (known &&
          c.dismissed === '0' &&
          c.draft === '0' &&
          c.approvedHead === '0' &&
          !asked &&
          ((c.autoOwner === '0' && c.autoLabel === '0' && c.label === 'none') ||
            c.review === 'clean' ||
            c.label.startsWith('skipped')));
      assert.ok(legit, JSON.stringify(c));
    } else assert.ok(STATES.has(r.split('|')[0] ?? ''), r);
  });
});

test('a state label never makes a PR vanish', () => {
  configs.forEach((c, i) => {
    if (
      c.label !== 'none' &&
      !(c.label.startsWith('skipped') && c.requested === '0') &&
      without.get(keys[i] ?? '') !== undefined &&
      without.get(keys[i] ?? '') !== 'NONE'
    )
      assert.notEqual(real[i], 'NONE', JSON.stringify(c));
  });
});

test('a label with a review at the head changes nothing; without one only error / reviewing speak', () => {
  configs.forEach((c, i) => {
    const base = without.get(keys[i] ?? '');
    if (c.label === 'none' || base === undefined || base === 'NONE') return;
    const optedIn = c.autoOwner === '1' || c.autoLabel === '1';
    const speaks = (c.review === 'none' && ['error', 'reviewing'].includes(c.label)) || c.label.startsWith('skipped');
    if (optedIn && !speaks) assert.equal(real[i], base, JSON.stringify(c));
  });
});

test('precedence: dismissed > changes requested > draft > approved > not covered > conflict > review', () => {
  const all: Cfg = Object.fromEntries(
    ['dismissed', 'changesReq', 'draft', 'approvedHead', 'conflict'].map((k) => [k, '1']),
  ) as unknown as Cfg;
  const base: Cfg = {
    ...all,
    requested: '0',
    everReq: '1',
    autoOwner: '1',
    autoLabel: '0',
    label: 'ready',
    review: 'clean',
    running: 'none',
    rc: 'none',
    failed: 'none',
  };
  assert.equal(outcome(base), 'dismissed|dismissed');
  assert.equal(outcome({ ...base, dismissed: '0' }), 'editing|changes requested');
  assert.equal(outcome({ ...base, dismissed: '0', changesReq: '0' }), 'editing|draft');
  assert.equal(outcome({ ...base, dismissed: '0', changesReq: '0', draft: '0' }), 'approved|*');
  assert.equal(
    outcome({ ...base, dismissed: '0', changesReq: '0', draft: '0', approvedHead: '0' }),
    'editing|conflict',
  );
  // changes requested only stands while he is not re-requested
  assert.equal(
    outcome({ ...base, dismissed: '0', requested: '1', draft: '0', approvedHead: '0', conflict: '0' }),
    'ready|automated-review',
  );
});

test('owner question: reviewing label with a review at the head', () => {
  const c: Cfg = {
    dismissed: '0',
    changesReq: '0',
    draft: '0',
    approvedHead: '0',
    requested: '1',
    everReq: '1',
    autoOwner: '1',
    autoLabel: '0',
    label: 'reviewing',
    review: 'clean',
    conflict: '0',
    running: 'none',
    rc: 'none',
    failed: 'none',
  };
  assert.equal(outcome(c), 'ready|automated-review');
  assert.equal(outcome({ ...c, review: 'findings' }), 'editing|N important/critical');
  assert.equal(outcome({ ...c, review: 'none' }), 'reviewing|reviewing');
});

test('skipped: Ready without a review, with ready too; dismissed, draft, changes requested and conflict win or apply as before', () => {
  const c: Cfg = {
    dismissed: '0',
    changesReq: '0',
    draft: '0',
    approvedHead: '0',
    requested: '1',
    everReq: '1',
    autoOwner: '0',
    autoLabel: '0',
    label: 'skipped',
    review: 'none',
    conflict: '0',
    running: 'none',
    rc: 'none',
    failed: 'none',
  };
  assert.equal(outcome(c), 'ready|automated-review');
  assert.equal(outcome({ ...c, label: 'skipped+ready' }), 'ready|automated-review');
  assert.equal(outcome({ ...c, review: 'findings', running: 'fresh' }), 'ready|automated-review');
  assert.equal(outcome({ ...c, requested: '0' }), 'NONE');
  assert.equal(outcome({ ...c, conflict: '1' }), 'editing|conflict');
  assert.equal(outcome({ ...c, dismissed: '1' }), 'dismissed|dismissed');
  assert.equal(outcome({ ...c, draft: '1' }), 'editing|draft');
  assert.equal(outcome({ ...c, requested: '0', changesReq: '1' }), 'editing|changes requested');
});
