import assert from 'node:assert/strict';
import { VOICE_PART_EXTS } from '../src/service/media.ts';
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
// The fake transcriber receives the recording folder; the transcript lists the part tags in name order.
const dirTags = (d: string): number[] =>
  fs
    .readdirSync(d)
    .filter((f) => /^\d{4}\.webm$/.test(f))
    .sort()
    .map((f) => fs.readFileSync(path.join(d, f))[8]!);
const forDir = (calls: string[]) => async (d: string) => {
  calls.push(d);
  return `heard ${dirTags(d).join('+')}`;
};
const bubble = (h: ReturnType<typeof makeHub>, id: string) => h.hub.history(id).filter((m) => m.role === 'voice');
const recDir = (h: ReturnType<typeof makeHub>, id: string) =>
  path.join(h.settings.quarantineRoot, `hub-voice-${id}`, RID);

test('voice parts: one transcription over the folder at finish, one bubble, delivered once', async (t) => {
  const calls: string[] = [];
  const h = makeHub({ hub: { deps: { transcribe: forDir(calls) } } });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voicePart(id, RID, 2, part(3));
  await h.settle();
  assert.deepEqual(calls, [], 'no per-part transcription');
  assert.equal(bubble(h, id).length, 1);
  assert.deepEqual([bubble(h, id)[0]!.pending, bubble(h, id)[0]!.text], [true, '🎙 recording… 2 parts received']);
  assert.equal(h.runner.sent.length, 0, 'nothing delivered before finish');
  await h.hub.voiceFinish(id, RID, 3);
  await h.settle();
  assert.equal(bubble(h, id)[0]!.text, '🎙 recording… 2 parts received', 'part 1 still missing: waits');
  assert.deepEqual(calls, []);
  await h.hub.voicePart(id, RID, 1, part(2));
  await h.settle();
  assert.deepEqual(calls, [recDir(h, id)], 'one call, with the recording folder');
  const b = bubble(h, id);
  assert.equal(b.length, 1);
  assert.deepEqual([b[0]!.pending, b[0]!.text], [false, '🎙 heard 1+2+3']);
  assert.deepEqual(h.runner.sent.at(-1), { key: id, text: '[voice message transcript] heard 1+2+3' });
  await h.hub.voiceFinish(id, RID, 3); // twice
  await h.hub.voicePart(id, RID, 1, part(2)); // late retry of an accepted part
  await h.settle();
  assert.equal(calls.length, 1);
  assert.equal(h.runner.sent.filter((s) => s.text.startsWith('[voice')).length, 1);
  assert.equal(fs.existsSync(recDir(h, id)), false, 'audio deleted after delivery');
});

test('voice parts: finishing twice while it runs transcribes and delivers once', async (t) => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async () => {
          calls++;
          await gate;
          return 'once';
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voiceFinish(id, RID, 1);
  await h.hub.voiceFinish(id, RID, 1);
  assert.equal(bubble(h, id)[0]!.text, '🎙 transcribing…');
  release();
  await h.settle();
  assert.equal(calls, 1);
  assert.equal(h.runner.sent.filter((s) => s.text.startsWith('[voice')).length, 1);
});

test('voice parts: a failure keeps the audio, says why, and finish again retries', async (t) => {
  let n = 0;
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async () => {
          if (++n === 1) throw new Error('transcription failed: no model');
          return 'second try';
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voiceFinish(id, RID, 1);
  await h.settle();
  const b = bubble(h, id)[0]!;
  assert.deepEqual([b.pending, b.text], [false, '🎙 ⚠ transcription failed: no model']);
  assert.equal(h.runner.sent.length, 0);
  assert.ok(fs.existsSync(path.join(recDir(h, id), '0000.webm')), 'audio kept');
  await h.hub.voiceFinish(id, RID, 1);
  await h.settle();
  assert.equal(n, 2);
  assert.equal(bubble(h, id)[0]!.text, '🎙 second try');
  assert.equal(h.runner.sent.at(-1)?.text, '[voice message transcript] second try');
  assert.equal(fs.existsSync(recDir(h, id)), false);
});

test('voice parts: silence is reported, not retried', async (t) => {
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async () => {
          throw new Error('transcript is empty');
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voiceFinish(id, RID, 1);
  await h.settle();
  assert.equal(bubble(h, id)[0]!.text, '🎙 ⚠ no speech recognised');
  assert.equal(h.runner.sent.length, 0);
});

test('voice parts: after a restart nothing runs by itself; the next finish resumes from the folder', async (t) => {
  const h1 = makeHub({ hub: { deps: { transcribe: forDir([]) } } });
  const id = await h1.thread();
  await h1.hub.stop();
  // an interrupted recording: parts and a recorded finish, no delivery
  const dir = path.join(h1.settings.quarantineRoot, `hub-voice-${id}`, 'rec-0002');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '0000.webm'), part(7));
  fs.writeFileSync(path.join(dir, '0001.webm'), part(8));
  fs.writeFileSync(path.join(dir, 'finish.json'), '{"parts":2}');
  const second: string[] = [];
  const h2 = makeHub({ dir: h1.dir, hub: { deps: { transcribe: forDir(second) } } });
  t.after(async () => {
    await h2.cleanup();
    fs.rmSync(h1.dir, { recursive: true, force: true });
  });
  await h2.settle();
  assert.deepEqual(second, [], 'no transcription at startup');
  await h2.hub.voiceFinish(id, 'rec-0002', 2);
  await h2.settle();
  assert.deepEqual(second, [dir]);
  assert.equal(h2.runner.sent.at(-1)?.text, '[voice message transcript] heard 7+8');
});

test('voice parts: drop deletes the recording; stale recordings are swept; limits and validation', async (t) => {
  const h = makeHub({ hub: { deps: { transcribe: forDir([]) } } });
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

test('scripts/transcribe.ps1 accepts every part extension the hub can store', () => {
  const ps = fs.readFileSync(new URL('../scripts/transcribe.ps1', import.meta.url), 'utf8');
  const line = ps.split('\n').find((l) => l.includes('Get-ChildItem -LiteralPath $Path -File')) ?? '';
  for (const ext of VOICE_PART_EXTS)
    assert.match(line, new RegExp(`[(|]${ext}[|)]`), `the script ignores .${ext} parts`);
});
