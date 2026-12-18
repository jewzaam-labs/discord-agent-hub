import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CostLedger } from '../src/service/costs.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-costs-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const warns: string[] = [];
const log = { warn: (m: string) => void warns.push(m) };
let now = Date.parse('2026-12-18T12:00:00Z');
const clock = { now: () => now, setTimeout: setTimeout, clearTimeout: clearTimeout } as never;

test('cost ledger: sums the window, survives a restart, ignores bad lines, drops old ones', () => {
  const f = path.join(tmp, 'costs.jsonl');
  const old = now - 20 * 86_400_000;
  fs.writeFileSync(f, JSON.stringify([old, 99]) + '\nnot json\n' + JSON.stringify([now - 1000, 1.5]) + '\n');
  const a = new CostLedger(f, clock, log);
  assert.equal(a.sum(now - 86_400_000, now), 1.5, 'the 20-day-old row is gone');
  assert.equal(warns.length, 1);
  a.add(0.25);
  a.add(0);
  a.add(-3);
  a.add(Number.NaN);
  assert.equal(a.sum(now - 86_400_000, now), 1.75);
  assert.equal(a.sum(now + 1, now + 2), 0);
  const b = new CostLedger(f, clock, log);
  assert.equal(b.sum(now - 86_400_000, now), 1.75, 'the file has what was added');
});
