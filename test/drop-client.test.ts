import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import zlib from 'node:zlib';
import { gzipFile, issueDropToken, putToDrop } from '../src/drop/client.ts';
import { parseConfig } from '../src/drop/config.ts';
import { createDropServer } from '../src/drop/server.ts';
import { verifyToken } from '../src/drop/tokens.ts';

const secret = 'c'.repeat(40);
let tmp: string;
let server: http.Server;
let url: string;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  for (const d of ['in', 'out', 'src']) fs.mkdirSync(path.join(tmp, d));
  server = createDropServer({
    config: parseConfig({ root: tmp, secretFile: 's', devInsecureLoopback: true, allowedOrigins: ['https://b'] }),
    secret,
    statfs: async () => ({ bsize: 1, blocks: 100_000_000, bavail: 100_000_000 }),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('issueDropToken signs claims with ttl, size and hash', () => {
  const file = { name: 'a', size: 3, sha256: 'ab' };
  const r = issueDropToken({
    secret,
    url: 'http://x',
    op: 'upload',
    thread: '1',
    folder: 'F',
    file,
    origin: 'https://b',
    now: 1000,
  });
  assert.equal(r.folder, 'F');
  assert.equal(r.url, 'http://x');
  const c = verifyToken(r.token, secret, 1001);
  assert.equal(c?.exp, 1000 + 300_000);
  assert.equal(c?.size, 3);
  assert.equal(c?.origin, 'https://b');
  const r2 = issueDropToken({ secret, url: 'u', op: 'read', thread: '1', folder: 'F', ttlMs: 10, now: 5 });
  assert.equal(verifyToken(r2.token, secret, 6)?.exp, 15);
  assert.equal(verifyToken(r2.token, secret, 6)?.size, undefined);
  assert.throws(() => issueDropToken({ secret, url: 'u', op: 'put', thread: '1', folder: 'F' }), /needs file/);
});

test('putToDrop streams a file into out/<folder>', async () => {
  const data = crypto.randomBytes(3_000_000);
  const p = path.join(tmp, 'src', 'big.bin');
  fs.writeFileSync(p, data);
  const r = await putToDrop({
    url: url + '/',
    secret,
    thread: '9',
    folder: 'Thread Nine',
    file: { name: 'big.bin', path: p },
  });
  assert.equal(r.size, data.length);
  assert.equal(r.sha256, crypto.createHash('sha256').update(data).digest('hex'));
  assert.ok(fs.readFileSync(path.join(tmp, 'out', 'Thread Nine', 'big.bin')).equals(data));
});

test('putToDrop throws on refusal; uses an injected fetch', async () => {
  const p = path.join(tmp, 'src', 'a.txt');
  fs.writeFileSync(p, 'a');
  await assert.rejects(putToDrop({ url, secret, thread: '9', folder: '..', file: { name: 'a', path: p } }), /401/);
  let seen: string | undefined;
  const fetchFn = (async (u: string) => (
    (seen = u),
    new Response('{"path":"p","size":1,"sha256":"h"}')
  )) as unknown as typeof fetch;
  const r = await putToDrop({
    url: 'http://h',
    secret,
    thread: '9',
    folder: 'F',
    file: { name: 'a', path: p },
    fetchFn,
  });
  assert.equal(seen, 'http://h/put');
  assert.equal(r.path, 'p');
});

test('gzipFile round trips', async () => {
  const src = path.join(tmp, 'src', 'l.log');
  fs.writeFileSync(src, 'line\n'.repeat(10_000));
  await gzipFile(src, src + '.gz');
  const gz = fs.readFileSync(src + '.gz');
  assert.ok(gz.length < 1000);
  assert.equal(zlib.gunzipSync(gz).toString(), 'line\n'.repeat(10_000));
});

test('putToDrop gives up on a stalled drop and rejects an unreadable reply', async () => {
  const f = path.join(tmp, 'src', 'a.txt');
  fs.writeFileSync(f, 'abc');
  const base = { url: 'http://drop.invalid', secret, thread: '1', folder: 'F', file: { name: 'a.txt', path: f } };
  const hang = ((_u: unknown, init: RequestInit) =>
    new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as typeof fetch;
  await assert.rejects(putToDrop({ ...base, fetchFn: hang, timeoutMs: 20 }), /timed? ?out|TimeoutError|aborted/i);
  const junk = (async () => new Response('<html>not json')) as unknown as typeof fetch;
  await assert.rejects(putToDrop({ ...base, fetchFn: junk }), /unreadable reply/);
});
