// RunnerClient: features, upload and fetchFile (streamed bodies) against a loopback server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { RunnerClient } from '../src/runner/client.ts';
import { RunnerError } from '../src/service/types.ts';

const TOKEN = 'tok-' + 'y'.repeat(39);
let server: http.Server;
let client: RunnerClient;
let tmp: string;
let got: { url: string; auth?: string; type?: string; body: Buffer }[] = [];
const big = Buffer.alloc(9 * 1024 * 1024, 3);

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-files-'));
  server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      got.push({
        url: req.url!,
        auth: req.headers.authorization,
        type: req.headers['content-type'],
        body: Buffer.concat(parts),
      });
      const u = new URL(req.url!, 'http://x');
      if (u.pathname === '/v1/health') return void res.end(JSON.stringify({ ok: true, files: true }));
      if (u.pathname.endsWith('/upload')) {
        res.writeHead(201, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify({ path: '/sandbox/in/aa-' + u.searchParams.get('name') }));
      }
      const p = u.searchParams.get('path');
      if (p === '/sandbox/out/big.zip') return void res.end(big);
      if (p === '/sandbox/out/stream.zip') {
        res.writeHead(200); // no Content-Length: chunked
        for (let i = 0; i < 20; i++) res.write(Buffer.alloc(1000, 1));
        return void res.end();
      }
      if (p === '/sandbox/out/cut.zip') {
        res.writeHead(200, { 'content-length': 100 });
        res.write('abc');
        return void setTimeout(() => res.destroy(), 20);
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'outside the allowed folders' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  client = new RunnerClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: TOKEN });
});
after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('features reads files from the authenticated health body', async () => {
  assert.deepEqual(await client.features(), { files: true });
  assert.equal(got.at(-1)!.auth, `Bearer ${TOKEN}`);
});

test('upload streams the file bytes with the name in the query and returns the sandbox path', async () => {
  const f = path.join(tmp, 'in.bin');
  fs.writeFileSync(f, big);
  const p = await client.upload('k1', 'my file.exe', f);
  assert.equal(p, '/sandbox/in/aa-my file.exe');
  const r = got.at(-1)!;
  assert.equal(r.url, '/v1/sessions/k1/upload?name=my%20file.exe');
  assert.equal(r.type, 'application/octet-stream');
  assert.ok(r.body.equals(big), 'no size limit in the client');
});

test('fetchFile streams a big body to the destination; a refusal is a RunnerError and leaves no file', async () => {
  const dest = path.join(tmp, 'out.zip');
  await client.fetchFile('k1', '/sandbox/out/big.zip', dest);
  assert.ok(fs.readFileSync(dest).equals(big));
  const bad = path.join(tmp, 'bad.txt');
  await assert.rejects(
    client.fetchFile('k1', '/etc/x.txt', bad),
    (e: RunnerError) => e.status === 400 && /outside/.test(e.message),
  );
  assert.ok(!fs.existsSync(bad));
});

test('fetchFile: a response cut short is an error, never a short file', async () => {
  const dest = path.join(tmp, 'cut.zip');
  await assert.rejects(client.fetchFile('k1', '/sandbox/out/cut.zip', dest), RunnerError);
  assert.ok(!fs.existsSync(dest));
});

test('fetchFile: a defensive ceiling refuses a declared or streamed size over it and leaves no partial file', async () => {
  const small = new RunnerClient({ url: client['base'].href, token: TOKEN, maxFetchBytes: 5000 });
  const d1 = path.join(tmp, 'c1.zip');
  await assert.rejects(
    small.fetchFile('k1', '/sandbox/out/big.zip', d1),
    (e: RunnerError) => e.status === 413 && /too large for the hub/.test(e.message),
  );
  assert.ok(!fs.existsSync(d1), 'declared size: refused before any byte is written');
  const d2 = path.join(tmp, 'c2.zip');
  await assert.rejects(small.fetchFile('k1', '/sandbox/out/stream.zip', d2), (e: RunnerError) => e.status === 413);
  assert.ok(!fs.existsSync(d2), 'streamed size: stopped at the ceiling, partial file deleted');
  const d3 = path.join(tmp, 'c3.zip');
  await new RunnerClient({ url: client['base'].href, token: TOKEN, maxFetchBytes: 20000 }).fetchFile(
    'k1',
    '/sandbox/out/stream.zip',
    d3,
  );
  assert.equal(fs.statSync(d3).size, 20000, 'a file at or below the ceiling goes through');
});
