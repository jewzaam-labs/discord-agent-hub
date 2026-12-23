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

// ---------- the owner's download of a pending or failed recording ----------
type Call = { cmd: string; args: string[] };
const fakeJoin = (calls: Call[]) => async (cmd: string, args: string[]) => {
  calls.push({ cmd, args });
  fs.writeFileSync(cmd === 'tar' ? args[args.indexOf('-f') + 1]! : args.at(-1)!, 'joined'); // the output file: after -f for tar, else the last argument
  return { code: 0, stdout: '', stderr: '', timedOut: false };
};

test('voice download: same container is joined losslessly with ffmpeg concat copy, cached, rebuilt when parts arrive', async (t) => {
  const calls: Call[] = [];
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async () => {
          throw new Error('boom');
        },
        ffmpeg: 'FF',
        joinRun: fakeJoin(calls),
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  assert.equal(bubble(h, id)[0]!.rid, RID, 'the bubble carries the recording id while the audio exists');
  const one = await h.hub.voiceAudio(id, RID);
  assert.deepEqual(one, { path: path.join(recDir(h, id), '0000.webm'), name: `voice-${RID}.webm`, type: 'audio/webm' });
  assert.equal(calls.length, 0, 'one part: served as is');
  await h.hub.voicePart(id, RID, 1, part(2));
  const j = (await h.hub.voiceAudio(id, RID)) as { path: string; name: string; type: string };
  assert.equal(j.type, 'audio/webm');
  assert.equal(j.name, `voice-${RID}.webm`);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.cmd, 'FF');
  assert.deepEqual(calls[0]!.args.slice(0, 2), ['-y', '-loglevel']);
  assert.ok(calls[0]!.args.join(' ').includes('-f concat -safe 0'));
  assert.ok(calls[0]!.args.join(' ').includes('-c copy'), 'no re-encode');
  assert.equal(fs.readFileSync(j.path, 'utf8'), 'joined');
  await h.hub.voiceAudio(id, RID);
  assert.equal(calls.length, 1, 'cached');
  await h.hub.voicePart(id, RID, 2, part(3));
  const j2 = (await h.hub.voiceAudio(id, RID)) as { path: string };
  assert.equal(calls.length, 2, 'a growing recording is joined again');
  assert.notEqual(j2.path, j.path);
  assert.equal(fs.existsSync(j.path), false, 'the stale build is removed');
  assert.equal(dirTags(recDir(h, id)).length, 3, 'the joined file is not mistaken for a part');
  // failed transcription: still downloadable, bubble keeps the link
  await h.hub.voiceFinish(id, RID, 3);
  await h.settle();
  assert.equal(bubble(h, id)[0]!.pending, false);
  assert.match(bubble(h, id)[0]!.text, /⚠/);
  assert.equal(bubble(h, id)[0]!.rid, RID);
});

test('voice download: mixed containers become a zip of the parts', async (t) => {
  const calls: Call[] = [];
  const h = makeHub({ hub: { deps: { joinRun: fakeJoin(calls) } } });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  const ogg = new Uint8Array(32);
  ogg.set([0x4f, 0x67, 0x67, 0x53]);
  await h.hub.voicePart(id, RID, 1, ogg);
  const z = (await h.hub.voiceAudio(id, RID)) as { type: string; name: string };
  assert.deepEqual([z.type, z.name], ['application/zip', `voice-${RID}.zip`]);
  assert.equal(calls[0]!.cmd, 'tar');
  assert.deepEqual(calls[0]!.args.slice(-2), ['0000.webm', '0001.ogg']);
});

test('voice download: refusals say why; delivery and discard remove the link', async (t) => {
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async () => 'hi',
        joinRun: async () => ({ code: 1, stdout: '', stderr: 'bad input\n', timedOut: false }),
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  assert.match(((await h.hub.voiceAudio(id, RID)) as { error: string }).error, /no longer exists/);
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voicePart(id, RID, 1, part(2));
  const bad = (await h.hub.voiceAudio(id, RID)) as { error: string; status: number };
  assert.equal(bad.status, 500);
  assert.match(bad.error, /could not join the audio: bad input/);
  assert.ok(
    h.logs.some(
      (l) => l[0] === 'voice' && String(l[1]).includes(`audio join ${id}/${RID}`) && /bad input/.test(String(l[1])),
    ),
    'the failed join is logged with thread, rid and the reason',
  );
  await h.hub.voiceFinish(id, RID, 2);
  await h.settle();
  assert.equal(bubble(h, id)[0]!.rid, undefined, 'delivered: no link');
  assert.match(((await h.hub.voiceAudio(id, RID)) as { error: string }).error, /no longer exists/);
  const R2 = 'rec-0002';
  await h.hub.voicePart(id, R2, 0, part(1));
  await h.hub.voiceDrop(id, R2);
  assert.equal(bubble(h, id).find((m) => m.text.includes('discarded'))!.rid, undefined);
  await assert.rejects(() => h.hub.voiceAudio(id, 'a/b'), /invalid recording id/);
});

test('voice download: an exception while joining is logged and still rejects', async (t) => {
  const h = makeHub({
    hub: {
      deps: {
        joinRun: async () => {
          throw new Error('spawn exploded');
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voicePart(id, RID, 1, part(2));
  const bad = (await h.hub.voiceAudio(id, RID)) as { error: string; status: number };
  assert.equal(bad.status, 500);
  assert.equal(bad.error, 'could not join the audio', 'the response carries no exception text');
  assert.ok(h.logs.some((l) => l[0] === 'voice' && /spawn exploded/.test(String(l[1]))));
});

test('voice download: a failing join is logged once a minute and not rerun while the parts are unchanged', async (t) => {
  let runs = 0;
  const h = makeHub({
    hub: {
      deps: {
        joinRun: async () => {
          runs++;
          return { code: 1, stdout: '', stderr: 'bad input\n', timedOut: false };
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voicePart(id, RID, 1, part(2));
  const joinLogs = () => h.logs.filter((l) => l[0] === 'voice' && String(l[1]).includes(`audio join ${id}/${RID}`));
  const first = (await h.hub.voiceAudio(id, RID)) as { error: string; status: number };
  for (let i = 0; i < 3; i++) assert.deepEqual(await h.hub.voiceAudio(id, RID), first);
  assert.equal(runs, 1, 'repeated requests do not rerun the join');
  assert.equal(joinLogs().length, 1, 'one log record in the window');
  await h.hub.voicePart(id, RID, 2, part(3));
  await h.hub.voiceAudio(id, RID);
  assert.equal(runs, 2, 'a new part reruns the join');
  h.clock.advance(61_000);
  await h.hub.voiceAudio(id, RID);
  assert.equal(runs, 3, 'the negative cache expires');
  assert.equal(joinLogs().length, 2, 'logged again after the window');
  await h.hub.voiceDrop(id, RID);
  assert.match(((await h.hub.voiceAudio(id, RID)) as { error: string }).error, /no longer exists/);
});

const voiceOf = (h: ReturnType<typeof makeHub>, id: string) => {
  const s = h.hub.snapshot();
  const x = id === 'main' ? s.main : s.sessions.find((v) => v.id === id)!;
  return [x.voice, x.voiceRecording];
};

test('voice chip count: start, heartbeat, finish, deliver; main thread too', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = makeHub({ hub: { deps: { transcribe: async () => (await gate, 'ok') } } });
  t.after(h.cleanup);
  const id = await h.thread();
  assert.deepEqual(voiceOf(h, id), [0, 0]);
  await h.hub.voiceStart(id, RID);
  assert.deepEqual(voiceOf(h, id), [1, 1], 'counted from the moment recording starts');
  await h.hub.voiceStart(id, RID); // heartbeat
  await h.hub.voicePart(id, RID, 0, part(1));
  assert.deepEqual(voiceOf(h, id), [1, 1], 'a part of the same recording is not a second one');
  await h.hub.voiceStart(id, 'rec-0002');
  assert.deepEqual(voiceOf(h, id), [2, 2]);
  await h.hub.voiceFinish(id, RID, 1);
  assert.deepEqual(voiceOf(h, id), [2, 1], 'one transcribing, one recording');
  await h.hub.voiceStart(id, RID); // late heartbeat after finish
  assert.deepEqual(voiceOf(h, id), [2, 1]);
  await h.hub.voiceStart('main', 'rec-0003');
  assert.deepEqual(voiceOf(h, 'main'), [1, 1]);
  await h.hub.voiceStop('main', 'rec-0003');
  assert.deepEqual(voiceOf(h, 'main'), [0, 0]);
  release();
  await h.settle();
  assert.deepEqual(voiceOf(h, id), [1, 1], 'delivered: only the second recording is left');
  await h.hub.voiceDrop(id, 'rec-0002');
  assert.deepEqual(voiceOf(h, id), [0, 0]);
});

test('voice chip count: TTL without a ping drops a recording, published to the board', async (t) => {
  const h = makeHub({ hub: { deps: { transcribe: forDir([]) } } });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voiceStart(id, RID);
  h.clock.advance(30_000);
  await h.hub.voiceStart(id, RID);
  h.clock.advance(89_000);
  assert.deepEqual(voiceOf(h, id), [1, 1]);
  h.clock.advance(30_000);
  assert.deepEqual(voiceOf(h, id), [0, 0]);
});

test('voice chip count: a failed recording kept for retry is not counted; retry counts again', async (t) => {
  let fail = true;
  const h = makeHub({
    hub: {
      deps: {
        transcribe: async () => {
          if (fail) throw new Error('boom');
          return 'fine';
        },
      },
    },
  });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voiceFinish(id, RID, 1);
  await h.settle();
  assert.deepEqual(voiceOf(h, id), [0, 0]);
  assert.equal(bubble(h, id)[0]!.rid, RID, 'the audio link stays');
  fail = false;
  await h.hub.voiceFinish(id, RID, 1);
  await h.settle();
  assert.deepEqual(voiceOf(h, id), [0, 0]);
});

test('voice chip count: the 6 h sweep and the legacy one-shot upload', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = makeHub({ hub: { deps: { transcribe: async () => (await gate, 'x') } } });
  t.after(h.cleanup);
  const id = await h.thread();
  await h.hub.voicePart(id, RID, 0, part(1));
  await h.hub.voiceFinish(id, RID, 1);
  assert.deepEqual(voiceOf(h, id), [1, 0]);
  await h.hub.voice(id, part(9));
  assert.deepEqual(voiceOf(h, id), [2, 0]);
  release();
  await h.settle();
  assert.deepEqual(voiceOf(h, id), [0, 0]);
  const h2 = makeHub({ hub: { deps: { transcribe: forDir([]) } } });
  t.after(h2.cleanup);
  const id2 = await h2.thread();
  await h2.hub.voicePart(id2, RID, 0, part(1));
  await h2.hub.voiceFinish(id2, RID, 2); // part 1 never comes
  assert.deepEqual(voiceOf(h2, id2), [1, 0]);
  h2.clock.advance(7 * 3600_000);
  (h2.hub as unknown as { sweepVoice(): void }).sweepVoice();
  assert.deepEqual(voiceOf(h2, id2), [0, 0]);
});
