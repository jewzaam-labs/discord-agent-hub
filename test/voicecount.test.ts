import assert from 'node:assert/strict';
import test from 'node:test';
import { ActiveRecs, countVoice, VOICE_ACTIVE_TTL_MS } from '../src/service/voicecount.ts';

test('ActiveRecs: ping registers, refreshes and expires after the TTL', () => {
  const a = new ActiveRecs();
  assert.equal(a.beat('t', 'r1', 0), true);
  assert.equal(a.beat('t', 'r1', 30_000), false, 'a heartbeat is not a change');
  assert.equal(a.list(30_000 + VOICE_ACTIVE_TTL_MS - 1).length, 1);
  assert.equal(a.list(30_000 + VOICE_ACTIVE_TTL_MS).length, 0);
  assert.equal(a.prune(30_000 + VOICE_ACTIVE_TTL_MS), true);
  assert.equal(a.prune(30_000 + VOICE_ACTIVE_TTL_MS), false);
});

test('ActiveRecs: end is immediate and a late ping cannot revive it; the tombstone expires', () => {
  const a = new ActiveRecs();
  a.beat('t', 'r1', 0);
  assert.equal(a.end('t', 'r1', 10), true);
  assert.equal(a.end('t', 'r1', 11), false);
  assert.equal(a.beat('t', 'r1', 12), false);
  assert.equal(a.list(12).length, 0);
  a.prune(11 + VOICE_ACTIVE_TTL_MS);
  assert.equal(a.beat('t', 'r1', 11 + VOICE_ACTIVE_TTL_MS), true, 'forgotten after the TTL');
});

test('countVoice: per thread, a recording that moved to transcribing counts once, legacy uploads add', () => {
  const c = countVoice(
    [{ threadId: 'a', rid: 'r1' }],
    [
      { threadId: 'a', rid: 'r1' }, // same rid: already transcribing
      { threadId: 'a', rid: 'r2' },
      { threadId: 'b', rid: 'r3' },
    ],
    [['a', 2]],
  );
  assert.deepEqual(c.get('a'), { transcribing: 3, recording: 1 });
  assert.deepEqual(c.get('b'), { transcribing: 0, recording: 1 });
  assert.equal(c.get('c'), undefined);
});
