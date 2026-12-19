import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeHub } from '../testkit/fake-runner.ts';

const part = (tag: number): Uint8Array => {
  const b = new Uint8Array(32);
  b.set([0x1a, 0x45, 0xdf, 0xa3]);
  b[8] = tag;
  return b;
};
const RID = 'rec-0001';
// transcript = 'text<tag>' read back from byte 8 of the file
const byTag = (calls: number[]) => async (f: string) => {
  const tag = fs.readFileSync(f)[8]!;
  calls.push(tag);
  return `text${tag}`;
};
const bubble = (h: ReturnType<typeof makeHub>, id: string) => h.hub.history(id).filter((m) => m.role === 'voice');
const recDir = (h: ReturnType<typeof makeHub>, id: string) =>
  path.join(h.settings.quarantineRoot, `hub-voice-${id}`, RID);

test('voice parts: transcribed as they arrive, one bubble, finish joins in order and delivers once', async (t) => {
  const calls: number[] = [];
  const h = makeHub({ hub: { deps: { transcribe: byTag(calls) } } });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voicePart(id, RID, 1, part(2));
  await h.settle();
  assert.deepEqual(calls, [1, 2]);
  assert.equal(bubble(h, id).length, 1);
  assert.deepEqual([bubble(h, id)[0]!.pending, bubble(h, id)[0]!.text], [true, '🎙 recording…']);
  assert.equal(h.runner.sent.length, 0, 'nothing delivered before finish');
  await h.hub.voicePart(id, RID, 2, part(3));
  await h.hub.voiceFinish(id, RID, 3);
  await h.settle();
  const b = bubble(h, id);
  assert.equal(b.length, 1);
  assert.deepEqual([b[0]!.pending, b[0]!.text], [false, '🎙 text1 text2 text3']);
  assert.deepEqual(h.runner.sent.at(-1), { key: id, text: '[voice message transcript] text1 text2 text3' });
  await h.hub.voiceFinish(id, RID, 3); // twice
  await h.hub.voicePart(id, RID, 1, part(2)); // late retry of an accepted part
  await h.settle();
  assert.equal(h.runner.sent.filter((s) => s.text.startsWith('[voice')).length, 1);
  assert.equal(fs.existsSync(recDir(h, id)), false, 'audio deleted after delivery');
});

test('voice parts: parts are transcribed in order, one at a time, whatever the upload order', async (t) => {
  let running = 0;
  let peak = 0;
  const order: number[] = [];
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async (f) => {
          running++;
          peak = Math.max(peak, running);
          await new Promise((r) => setImmediate(r));
          running--;
          const tag = fs.readFileSync(f)[8]!;
          order.push(tag);
          return `t${tag}`;
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await Promise.all([h.hub.voicePart(id, RID, 1, part(2)), h.hub.voicePart(id, RID, 0, part(1))]);
  await h.hub.voiceFinish(id, RID, 2);
  await h.settle();
  assert.equal(peak, 1);
  assert.equal(h.runner.sent.at(-1)?.text, '[voice message transcript] t1 t2', 'joined by part number, not arrival');
});

test('voice parts: finish before the parts are in waits, shows the count, then delivers', async (t) => {
  const h = makeHub({ hub: { deps: { transcribe: byTag([]) } } });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voiceFinish(id, RID, 2);
  await h.settle();
  assert.equal(bubble(h, id)[0]!.text, '🎙 transcribing… 1 of 2');
  assert.equal(h.runner.sent.length, 0);
  await h.hub.voicePart(id, RID, 1, part(2));
  await h.settle();
  assert.equal(h.runner.sent.at(-1)?.text, '[voice message transcript] text1 text2');
});

test('voice parts: a part that fails twice blocks delivery, says which, keeps its audio', async (t) => {
  let tries = 0;
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async (f) => {
          if (fs.readFileSync(f)[8] !== 2) return 'ok';
          tries++;
          throw new Error('transcription failed: no model');
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voicePart(id, RID, 1, part(2));
  await h.hub.voiceFinish(id, RID, 2);
  await h.settle();
  assert.equal(tries, 2, 'retried once');
  const b = bubble(h, id)[0]!;
  assert.equal(b.pending, false);
  assert.match(b.text, /^🎙 ⚠ part 2 could not be transcribed: transcription failed: no model/);
  assert.equal(h.runner.sent.length, 0);
  assert.ok(fs.existsSync(path.join(recDir(h, id), '0001.webm')), 'audio kept');
});

test('voice parts: an empty transcript (silence) is not a failure', async (t) => {
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async (f) => {
          if (fs.readFileSync(f)[8] === 2) throw new Error('transcript is empty');
          return ' hello ';
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voicePart(id, RID, 1, part(2));
  await h.hub.voiceFinish(id, RID, 2);
  await h.settle();
  assert.equal(h.runner.sent.at(-1)?.text, '[voice message transcript] hello');
});

test('voice parts: a new Hub over the same folder reuses finished transcripts', async (t) => {
  const first: number[] = [];
  const h1 = makeHub({ hub: { deps: { transcribe: byTag(first) } } });
  const id = await h1.thread();
  await h1.hub.voicePart(id, RID, 0, part(1));
  await h1.settle();
  await h1.hub.stop();
  assert.deepEqual(first, [1]);
  const second: number[] = [];
  const h2 = makeHub({ dir: h1.dir, hub: { deps: { transcribe: byTag(second) } } });
  t.after(async () => {
    await h2.cleanup();
    fs.rmSync(h1.dir, { recursive: true, force: true });
  });
  await h2.hub.voicePart(id, RID, 1, part(2));
  await h2.hub.voiceFinish(id, RID, 2);
  await h2.settle();
  assert.deepEqual(second, [2], 'part 0 was not transcribed again');
  assert.equal(h2.runner.sent.at(-1)?.text, '[voice message transcript] text1 text2');
});

test('voice parts: drop deletes the recording; stale recordings are swept; limits and validation', async (t) => {
  const h = makeHub({ hub: { deps: { transcribe: byTag([]) } } });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voiceDrop(id, RID);
  assert.equal(bubble(h, id)[0]!.text, '🎙 recording discarded');
  assert.equal(fs.existsSync(recDir(h, id)), false);
  await assert.rejects(h.hub.voiceFinish(id, RID, 1), /unknown recording/);

  await h.hub.voicePart(id, 'rec-0002', 0, part(1));
  await h.settle();
  h.clock.advance(7 * 3600_000);
  (h.hub as unknown as { sweepVoice(): void }).sweepVoice();
  assert.equal(bubble(h, id)[1]!.text, '🎙 ⚠ recording abandoned');

  await assert.rejects(h.hub.voicePart(id, 'x', 0, part(1)), /invalid recording id/);
  await assert.rejects(h.hub.voicePart(id, RID, 3000, part(1)), /invalid part number/);
  await assert.rejects(h.hub.voicePart(id, RID, -1, part(1)), /invalid part number/);
  await assert.rejects(h.hub.voicePart(id, RID, 0, new Uint8Array(26 * 1024 * 1024)), /too large/);
  await assert.rejects(
    h.hub.voicePart(id, RID, 0, new TextEncoder().encode('MZ not audio at all')),
    /unsupported audio/,
  );
  await assert.rejects(h.hub.voicePart('999', RID, 0, part(1)), /unknown thread/);
  await assert.rejects(h.hub.voiceFinish(id, RID, 0), /invalid parts/);
});
