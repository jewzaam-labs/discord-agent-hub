import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_TRANSCRIBE,
  MAX_AUDIO_BYTES,
  RateLimit,
  download,
  imageSize,
  isAudio,
  quarantineDir,
  safeFileName,
  saveBytes,
  sniffAudio,
  transcribe,
} from '../src/service/media.ts';
import type { Run } from '../src/service/review.ts';
import { execFileSync } from 'node:child_process';
import { setAclRunner } from '../src/util/store.ts';

process.env['HUB_SKIP_ACL'] = '1'; // no icacls in unit tests
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const B = (...x: (number | string)[]) =>
  Uint8Array.from(x.flatMap((v) => (typeof v === 'number' ? [v] : [...v].map((c) => c.charCodeAt(0)))));

test('safeFileName', () => {
  const cases: [string, string][] = [
    ['a.txt', 'a.txt'],
    ['../../etc/passwd', 'passwd'],
    ['C:\\Windows\\evil.exe', 'evil.exe'],
    ['a<b>c:d"e|f?g*h.txt', 'a_b_c_d_e_f_g_h.txt'],
    ['x\u0000y\u001fz\u007f.md', 'x_y_z_.md'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['Com1.tar.gz', '_Com1.tar.gz'],
    ['console.txt', 'console.txt'],
    ['', 'file'],
    ['..', 'file'],
    ['...', 'file'],
    ['name. . ', 'name'],
    ['dir/', 'file'],
    ['.bashrc', '.bashrc'],
  ];
  for (const [i, o] of cases) assert.equal(safeFileName(i), o, JSON.stringify(i));
  const long = safeFileName('a'.repeat(300) + '.png');
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('.png'));
  assert.equal(safeFileName('b'.repeat(300)).length, 120);
  assert.equal(safeFileName(undefined as unknown as string), 'file');
});

test('sniffAudio: magic bytes, not mime', () => {
  assert.equal(sniffAudio(B(0x1a, 0x45, 0xdf, 0xa3, 1, 2)), 'webm');
  assert.equal(sniffAudio(B('OggS', 0, 2)), 'ogg');
  assert.equal(sniffAudio(B(0, 0, 0, 0x20, 'ftypM4A ')), 'mp4');
  assert.equal(sniffAudio(B('RIFF', 1, 2, 3, 4, 'WAVEfmt ')), 'wav');
  assert.equal(sniffAudio(B('RIFF', 1, 2, 3, 4, 'AVI LIST')), null);
  assert.equal(sniffAudio(B('ID3', 4, 0)), 'mp3');
  assert.equal(sniffAudio(B(0xff, 0xfb, 0x90)), 'mp3');
  assert.equal(sniffAudio(B(0xff, 0x1b)), null);
  assert.equal(sniffAudio(B('MZ', 0x90)), null);
  assert.equal(sniffAudio(new Uint8Array()), null);
  assert.equal(sniffAudio(B(0x1a, 0x45)), null);
});

test('isAudio', () => {
  assert.equal(isAudio({ contentType: 'audio/ogg; codecs=opus' }), true);
  assert.equal(isAudio({ name: 'voice-message.OGG' }), true);
  assert.equal(isAudio({ name: 'x.m4a', contentType: null }), true);
  assert.equal(isAudio({ name: 'x.png', contentType: 'image/png' }), false);
  assert.equal(isAudio({}), false);
  assert.equal(MAX_AUDIO_BYTES, 25 * 1024 * 1024);
});

function fakeFetch(
  body: Uint8Array | null,
  o: { status?: number; length?: string; stream?: boolean; chunk?: number } = {},
): typeof fetch {
  return (async () => {
    const headers = new Headers(o.length ? { 'content-length': o.length } : {});
    if (!body) return new Response(null, { status: o.status ?? 200, headers });
    if (o.stream === false) {
      const res = new Response(body as BodyInit, { status: o.status ?? 200, headers });
      Object.defineProperty(res, 'body', { value: null });
      return res;
    }
    const c = o.chunk ?? 4;
    return new Response(
      new ReadableStream({
        start(ctl) {
          for (let i = 0; i < body.length; i += c) ctl.enqueue(body.slice(i, i + c));
          ctl.close();
        },
      }),
      { status: o.status ?? 200, headers },
    );
  }) as typeof fetch;
}

test('download: writes within the cap; refuses HTTP errors, declared and streamed overflow without writing', async () => {
  const dest = path.join(tmp, 'dl.bin');
  await download('http://x/a', dest, { fetchFn: fakeFetch(B('0123456789')), max: 10 });
  assert.equal(fs.readFileSync(dest, 'utf8'), '0123456789');
  fs.rmSync(dest);
  await assert.rejects(download('http://x/a', dest, { fetchFn: fakeFetch(B('0123456789A')), max: 10 }), /too large/);
  await assert.rejects(
    download('http://x/a', dest, { fetchFn: fakeFetch(B('1'), { length: '999' }), max: 10 }),
    /too large/,
  );
  await assert.rejects(download('http://x/a', dest, { fetchFn: fakeFetch(null, { status: 404 }) }), /HTTP 404/);
  await assert.rejects(
    download('http://x/a', dest, { fetchFn: fakeFetch(B('0123456789A'), { stream: false }), max: 10 }),
    /too large/,
  );
  assert.equal(fs.existsSync(dest), false);
  await download('http://x/a', dest, { fetchFn: fakeFetch(B('abc'), { stream: false }), max: 10 });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'abc');
});

test('quarantineDir: sanitised id, contained in root, created', () => {
  const d = quarantineDir(tmp, '123456');
  assert.equal(d, path.join(tmp, 'hub-123456'));
  assert.ok(fs.statSync(d).isDirectory());
  const evil = quarantineDir(tmp, '../../x/../..\\y');
  assert.equal(path.dirname(evil), tmp);
  assert.ok(path.basename(evil).startsWith('hub-'));
  assert.equal(path.dirname(quarantineDir(tmp, '')), tmp);
});

test('saveBytes: sanitised name inside dir, never overwrites, reports size and sha256', () => {
  const dir = quarantineDir(tmp, 'save');
  const a = saveBytes(dir, '../../evil.txt', B('hello'));
  assert.equal(a.path, path.join(dir, 'evil.txt'));
  assert.equal(a.size, 5);
  assert.equal(a.sha256, crypto.createHash('sha256').update('hello').digest('hex'));
  const b = saveBytes(dir, 'evil.txt', B('second'));
  const c = saveBytes(dir, 'evil.txt', B('third'));
  assert.notEqual(b.path, a.path);
  assert.notEqual(c.path, b.path);
  assert.equal(path.dirname(b.path), dir);
  assert.ok(b.name.startsWith('evil-') && b.name.endsWith('.txt'));
  assert.equal(fs.readFileSync(a.path, 'utf8'), 'hello');
  assert.equal(fs.readFileSync(b.path, 'utf8'), 'second');
  assert.equal(fs.readFileSync(c.path, 'utf8'), 'third');
  assert.equal(path.basename(saveBytes(dir, 'CON', B('x')).path), '_CON');
});

test('transcribe: substitutes {file}, trims output, maps failures', async () => {
  const seen: { cmd: string; args: string[]; timeoutMs?: number | undefined }[] = [];
  const mk =
    (r: Partial<Awaited<ReturnType<Run>>>): Run =>
    async (cmd, args, o) => {
      seen.push({ cmd, args, timeoutMs: o?.timeoutMs });
      return { code: 0, stdout: '', stderr: '', timedOut: false, ...r };
    };
  assert.equal(
    await transcribe('C:\\a b\\v.ogg', {
      command: ['tool', '-Path', '{file}', '--x={file}'],
      run: mk({ stdout: '  hello world \n' }),
    }),
    'hello world',
  );
  assert.deepEqual(seen[0], {
    cmd: 'tool',
    args: ['-Path', 'C:\\a b\\v.ogg', '--x=C:\\a b\\v.ogg'],
    timeoutMs: 1_900_000,
  });
  await transcribe('f', { command: ['t'], run: mk({ stdout: 'x' }), timeoutMs: 5 });
  assert.equal(seen[1]?.timeoutMs, 5);
  await assert.rejects(transcribe('f', { command: ['t'], run: mk({ timedOut: true, code: -1 }) }), /timed out/);
  await assert.rejects(
    transcribe('f', { command: ['t'], run: mk({ code: 1, stderr: 'boom\nstack' }) }),
    /transcription failed: boom$/,
  );
  await assert.rejects(transcribe('f', { command: ['t'], run: mk({ code: 3 }) }), /exit 3/);
  await assert.rejects(transcribe('f', { command: ['t'], run: mk({ stdout: ' \n' }) }), /empty/);
  await assert.rejects(transcribe('f', { command: [], run: mk({}) }), /no transcribe command/);
  assert.ok(DEFAULT_TRANSCRIBE.includes('{file}'));
});

test('transcribe: the default runner really runs a child', async () => {
  const out = await transcribe('hi', {
    command: [process.execPath, '-e', 'console.log(process.argv[1])', '{file}'],
    timeoutMs: 20_000,
  });
  assert.equal(out, 'hi');
  await assert.rejects(
    transcribe('f', { command: ['definitely-not-a-real-command-xyz'], timeoutMs: 20_000 }),
    /transcription failed/,
  );
});

test('RateLimit: sliding window per key', () => {
  let t = 1000;
  const r = new RateLimit(2, 1000, () => t);
  assert.ok(r.take('a'));
  t += 400;
  assert.ok(r.take('a'));
  assert.equal(r.take('a'), false);
  assert.ok(r.take('b'), 'other key unaffected');
  t += 600; // the first hit (t=1000) is exactly a window old
  assert.ok(r.take('a'));
  assert.equal(r.take('a'), false);
  t += 10_000;
  assert.ok(r.take('a'));
  const d = new RateLimit(1, 50);
  assert.ok(d.take('k'));
  assert.equal(d.take('k'), false);
});

test('RateLimit: expired keys are dropped, the map does not grow', () => {
  let t = 0;
  const rl = new RateLimit(2, 1000, () => t);
  for (let i = 0; i < 50; i++) rl.take(`k${i}`);
  assert.equal(rl.size, 50);
  t = 5000;
  assert.equal(rl.take('fresh'), true);
  assert.equal(rl.size, 1);
});

test('RateLimit.refund gives back the most recent hit', () => {
  const r = new RateLimit(1, 1000, () => 0);
  assert.ok(r.take('a'));
  assert.equal(r.take('a'), false);
  r.refund('a');
  assert.ok(r.take('a'));
});

test('quarantineDir: the ACL step runs once for the root, not once per message dir', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'acl-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const skip = process.env['HUB_SKIP_ACL'];
  delete process.env['HUB_SKIP_ACL'];
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const dirs: string[] = [];
  setAclRunner(((_cmd: string, args: string[]) => {
    dirs.push(args[0]!);
    return Buffer.alloc(0);
  }) as never);
  try {
    for (const id of ['1', '2', '3']) quarantineDir(root, id);
    assert.deepEqual(dirs, [root]);
    assert.ok(fs.statSync(path.join(root, 'hub-3')).isDirectory());
  } finally {
    Object.defineProperty(process, 'platform', platform);
    process.env['HUB_SKIP_ACL'] = skip;
    setAclRunner(execFileSync);
  }
});

test('imageSize reads PNG, GIF, WebP (all three kinds) and JPEG headers, null for anything else', () => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(png);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  assert.deepEqual(imageSize(png), { w: 640, h: 480 });
  const gif = Buffer.alloc(10);
  gif.write('GIF89a');
  gif.writeUInt16LE(30, 6);
  gif.writeUInt16LE(20, 8);
  assert.deepEqual(imageSize(gif), { w: 30, h: 20 });
  const riff = (kind: string) => {
    const b = Buffer.alloc(32);
    b.write('RIFF');
    b.write('WEBP', 8);
    b.write(kind, 12);
    return b;
  };
  const x = riff('VP8X');
  x.writeUIntLE(799, 24, 3);
  x.writeUIntLE(599, 27, 3);
  assert.deepEqual(imageSize(x), { w: 800, h: 600 });
  const l = riff('VP8L');
  l.writeUInt32LE(99 | (49 << 14), 21);
  assert.deepEqual(imageSize(l), { w: 100, h: 50 });
  const v = riff('VP8 ');
  v.writeUInt16LE(321, 26);
  v.writeUInt16LE(123, 28);
  assert.deepEqual(imageSize(v), { w: 321, h: 123 });
  // JPEG: skips an APP0 segment, then reads the SOF0 height and width
  const jpg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0, 6, 0, 0, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x01, 0x2c, 0x02, 0x58, 3, 0, 0,
  ]);
  assert.deepEqual(imageSize(jpg), { w: 600, h: 300 });
  assert.equal(imageSize(Buffer.from('not an image at all, just text')), null);
  assert.equal(imageSize(Buffer.alloc(0)), null);
});
