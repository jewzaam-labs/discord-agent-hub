import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { messageCost, windowCost } from '../src/service/window-cost.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-wcost-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('messageCost: tokens at list price per model; cache writes split 5m/1h; unknown models are not priced', () => {
  // sonnet 5.5: input 2, output 10, 5m write 2.5, 1h write 4, read 0.1 per million
  const u = {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 2_000_000,
    cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 1_000_000 },
  };
  assert.equal(messageCost('claude-sonnet-5-5', u), 2 + 10 + 0.1 + 2.5 + 4);
  assert.equal(messageCost('claude-fable-5-2', { input_tokens: 1_000_000 }), 8);
  assert.equal(messageCost('claude-opus-5-5', { output_tokens: 1_000_000 }), 20);
  assert.equal(messageCost('claude-opus-4-8', { output_tokens: 1_000_000 }), 25);
  assert.equal(messageCost('claude-opus-4-1', { output_tokens: 1_000_000 }), 75);
  // dated ids are the same model
  assert.equal(messageCost('claude-opus-4-20250514', { output_tokens: 1_000_000 }), 75);
  assert.equal(messageCost('claude-opus-4-1-20250805', { output_tokens: 1_000_000 }), 75);
  assert.equal(messageCost('claude-opus-4-5-20251101', { output_tokens: 1_000_000 }), 25);
  assert.equal(messageCost('claude-sonnet-5-20260101', { output_tokens: 1_000_000 }), 10);
  assert.equal(messageCost('claude-fable-5-20260101', { output_tokens: 1_000_000 }), 50);
  assert.equal(messageCost('claude-sonnet-4-5-20250929', { input_tokens: 1_000_000 }), 3);
  assert.equal(messageCost('claude-sonnet-4-6', { input_tokens: 1_000_000 }), 3);
  // cache creation without the split counts as 5-minute writes
  assert.equal(messageCost('claude-sonnet-5-5', { cache_creation_input_tokens: 1_000_000 }), 2.5);
  // haiku 5.5 pays the higher prices when the whole prompt is over 100k tokens
  assert.equal(messageCost('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1_000_000 }), 0.005 + 0.5);
  assert.equal(messageCost('claude-haiku-5-5', { input_tokens: 150_000 }), 0.075);
  assert.equal(messageCost('<synthetic>', { input_tokens: 5 }), null);
  assert.equal(messageCost('some-other-model', { input_tokens: 5 }), null);
});

const line = (ts: number, id: string, model: string, usage: object) =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(ts).toISOString(), message: { id, model, usage } }) + '\n';

test('windowCost: sums every transcript (sub-agents too) inside the window, counts a streamed message once, reads only what was appended', () => {
  const root = path.join(tmp, 'projects');
  fs.mkdirSync(path.join(root, 'proj', 'sess', 'subagents'), { recursive: true });
  const cache = path.join(tmp, 'cache.json');
  const now = Date.now();
  const hour = 3_600_000;
  const main = path.join(root, 'proj', 'sess.jsonl');
  const sub = path.join(root, 'proj', 'sess', 'subagents', 'agent-1.jsonl');
  fs.writeFileSync(
    main,
    line(now - 100 * hour, 'old', 'claude-sonnet-5-5', { output_tokens: 1_000_000 }) + // outside the window
      line(now - hour, 'a', 'claude-sonnet-5-5', { output_tokens: 10 }) + // streamed copy, shorter
      line(now - hour, 'a', 'claude-sonnet-5-5', { output_tokens: 1_000_000 }) + // final: $10
      'not json\n' +
      line(now - hour, 'x', '<synthetic>', { output_tokens: 1_000_000 }),
  );
  fs.writeFileSync(sub, line(now - 2 * hour, 's', 'claude-opus-5-5', { output_tokens: 1_000_000 })); // $20, a sub-agent
  const r1 = windowCost(root, cache, now - 24 * hour);
  assert.equal(Math.round(r1.costUsd * 100) / 100, 30);
  assert.equal(r1.files, 2);

  // appended lines are read on the next run; nothing is counted twice
  fs.appendFileSync(main, line(now - 1000, 'a', 'claude-sonnet-5-5', { output_tokens: 1_000_000 })); // the same final copy streamed again right after the last read
  fs.appendFileSync(main, line(now - 1000, 'b', 'claude-fable-5-2', { output_tokens: 1_000_000 })); // $40
  const r2 = windowCost(root, cache, now - 24 * hour);
  assert.equal(Math.round(r2.costUsd * 100) / 100, 70);

  // an unfinished last line is left for the next run
  fs.appendFileSync(main, '{"type":"assistant","timestamp":"');
  assert.equal(Math.round(windowCost(root, cache, now - 24 * hour).costUsd * 100) / 100, 70);

  // a narrower window drops the older message
  assert.equal(Math.round(windowCost(root, cache, now - 90 * 60_000).costUsd * 100) / 100, 50);
});

test('windowCost: a missing projects folder is a window with no cost, not an error', () => {
  const r = windowCost(path.join(tmp, 'nope'), path.join(tmp, 'c2.json'), Date.now() - 1000);
  assert.deepEqual([r.costUsd, r.files], [0, 0]);
});
