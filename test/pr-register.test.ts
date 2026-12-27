import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parseArgs, plan, render } from '../scripts/pr-register.mjs';
import { makeHub } from '../testkit/fake-runner.ts';

const U5 = 'https://github.com/o/r/pull/5';
const U6 = 'https://github.com/o/r/pull/6';
const state = { prOrigin: { 'o/r#5': 'T1' }, prEnd: { 'o/r#5': 'silent' } };

test('pr-register args: several urls, --end required', () => {
  assert.deepEqual(parseArgs(['--end', 'silent', '--thread', '9', '--', U5, U6]), {
    end: 'silent',
    thread: '9',
    urls: [U5, U6],
  });
  assert.match(parseArgs(['--', U5]).error ?? '', /--end/);
  assert.match(parseArgs(['--end', 'notify']).error ?? '', /urls/);
  assert.match(parseArgs(['--x', '--end', 'notify', '--', U5]).error ?? '', /unknown option/);
});

test('pr-register plan: keeps owner, refuses unregistered without --thread, before/after table', () => {
  const rows = plan({ end: 'notify', urls: [U5, U6, 'nope'] }, state);
  assert.equal(rows[0]!.ownerAfter, 'T1');
  assert.equal(rows[0]!.endBefore, 'silent');
  assert.match(rows[1]!.skip!, /not registered/);
  assert.equal(rows[1]!.endBefore, 'notify (default)');
  assert.ok(rows[2]!.skip);
  assert.equal(plan({ end: 'silent', thread: 'T2', urls: [U6] }, state)[0]!.ownerAfter, 'T2');
  const out = render(rows).split('\n');
  assert.match(out[0]!, /^PR\s+\| owner before\s+\| end before\s+\| owner after\s+\| end after$/);
  assert.match(out[1]!, /^o\/r#5\s+\| T1\s+\| silent\s+\| T1\s+\| notify$/);
  assert.match(out[2]!, /REFUSED/);
});

test('hub pr-register without threadId keeps the owner, refuses when there is none', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const a = await h.thread('first');
  h.runner.emit({ type: 'assistant.text', key: a, text: `Opened ${U5}`, final: true });
  await h.settle();
  const dir = path.join(h.settings.stateDir, 'inject');
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ op: 'pr-register', key: 'o/r#5', end: 'silent' }));
  fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ op: 'pr-register', key: 'o/r#6', end: 'silent' }));
  h.clock.advance(31_000);
  await h.settle();
  assert.deepEqual(fs.readdirSync(dir), []);
  h.hub.onMerged({ repo: 'o/r', number: 5, url: U5 });
  await h.settle();
  assert.equal(h.runner.sent.filter((s) => s.text.includes('was merged')).length, 0, 'owner kept, now silent');
  await h.hub.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(h.settings.stateDir, 'hub.json'), 'utf8'));
  assert.equal(saved.prOrigin['o/r#5'], a);
  assert.equal(saved.prOrigin['o/r#6'], undefined);
  assert.equal(saved.prEnd['o/r#6'], undefined);
});
