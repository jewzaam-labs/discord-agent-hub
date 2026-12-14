import { recordingLogger } from '../testkit/recording-logger.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { issueDropToken } from '../src/drop/client.ts';
import { loadConfig, loadSecret, parseConfig } from '../src/drop/config.ts';
import { createDropServer } from '../src/drop/server.ts';
import { signToken } from '../src/drop/tokens.ts';

const ORIGIN = 'https://board.test';
const secret = 's'.repeat(40);
let tmp: string;
let server: http.Server;
let base: string;
let clock = 1_000_000;
let free = { bsize: 1, blocks: 1_000_000, bavail: 900_000 };
const dropLog: unknown[][] = [];
let rate = { max: 100, windowMs: 60_000 };

const sha = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');
const mkRoot = (): void => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  fs.mkdirSync(path.join(tmp, 'in'));
  fs.mkdirSync(path.join(tmp, 'out'));
};

async function start(): Promise<void> {
  server = createDropServer({
    config: parseConfig({
      root: tmp,
      secretFile: 's',
      devInsecureLoopback: true,
      port: 0,
      allowedOrigins: [ORIGIN],
      uploadRate: rate,
    }),
    secret,
    now: () => clock,
    statfs: async () => free,
    log: recordingLogger(dropLog),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const stop = async (): Promise<void> => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
};

beforeEach(async () => {
  dropLog.length = 0;
  clock = 1_000_000;
  free = { bsize: 1, blocks: 1_000_000, bavail: 900_000 };
  rate = { max: 100, windowMs: 60_000 };
  mkRoot();
  await start();
});
afterEach(stop);

function tok(
  body: Buffer | string,
  o: { thread?: string; folder?: string; name?: string; size?: number; sha?: string; op?: 'upload' | 'put' } = {},
): string {
  const b = Buffer.from(body);
  return issueDropToken({
    secret,
    url: base,
    op: o.op ?? 'upload',
    thread: o.thread ?? '111',
    folder: o.folder ?? 'My Thread',
    file: { name: o.name ?? 'log.txt', size: o.size ?? b.length, sha256: o.sha ?? sha(b) },
    origin: ORIGIN,
    now: clock,
  }).token;
}
const upload = (token: string, body: Buffer | string, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${base}/upload`, {
    method: 'POST',
    body: new Uint8Array(Buffer.from(body)),
    headers: { Authorization: `Bearer ${token}`, Origin: ORIGIN, ...headers },
  });
const readToken = (thread = '111', folder = 'My Thread'): string =>
  signToken({ op: 'read', thread, folder, exp: clock + 60_000, jti: 'r' + Math.random() }, secret);
async function session(thread = '111', folder = 'My Thread'): Promise<{ cookies: string; res: Response }> {
  const res = await fetch(`${base}/session`, {
    method: 'POST',
    body: JSON.stringify({ token: readToken(thread, folder) }),
    headers: { Origin: ORIGIN },
  });
  const cookies = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  return { cookies, res };
}
const left = (...p: string[]): string[] => {
  const d = path.join(tmp, ...p);
  return fs.existsSync(d) ? fs.readdirSync(d) : [];
};

test('browser upload token without sha256: the server hashes the stream and returns the digest', async () => {
  const body = 'x'.repeat(5000);
  const token = issueDropToken({
    secret,
    url: base,
    op: 'upload',
    thread: '111',
    folder: 'My Thread',
    file: { name: 'big.bin', size: body.length },
    origin: ORIGIN,
    now: clock,
  }).token;
  const res = await upload(token, body);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as Record<string, unknown>).sha256, sha(body));
  assert.deepEqual(left('in', 'My Thread'), ['big.bin']);
  // size is still bound by the token
  const short = issueDropToken({
    secret,
    url: base,
    op: 'upload',
    thread: '111',
    folder: 'My Thread',
    file: { name: 'b2.bin', size: 3 },
    origin: ORIGIN,
    now: clock,
  }).token;
  assert.equal((await upload(short, body)).status, 413);
  assert.deepEqual(left('in', 'My Thread'), ['big.bin']);
});

test('a put token without sha256 is refused (only browser uploads may omit it)', async () => {
  const token = issueDropToken({
    secret,
    url: base,
    op: 'put',
    thread: '111',
    folder: 'My Thread',
    file: { name: 'a.txt', size: 2 },
    now: clock,
  }).token;
  const res = await fetch(`${base}/put`, { method: 'POST', body: 'hi', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 401);
});

test('upload happy path writes file and returns reference', async () => {
  const body = 'hello drop';
  const res = await upload(tok(body), body);
  assert.equal(res.status, 200);
  const j = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(j).sort(), ['folder', 'name', 'sha256', 'size']);
  assert.equal(j.size, body.length);
  assert.equal(j.sha256, sha(body));
  assert.equal(j.name, 'log.txt');
  assert.equal(j.folder, 'My Thread');
  assert.equal(fs.readFileSync(path.join(fs.realpathSync(path.join(tmp, 'in', 'My Thread')), 'log.txt'), 'utf8'), body);
  assert.deepEqual(left('in', 'My Thread'), ['log.txt']);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
});

test('X-Drop-Token works; name clash gets a time suffix; name sanitised', async () => {
  const t1 = tok('a', { name: 'a:b?.txt' });
  const r1 = await fetch(`${base}/upload`, {
    method: 'POST',
    body: 'a',
    headers: { 'X-Drop-Token': t1, Origin: ORIGIN },
  });
  assert.equal(r1.status, 200);
  assert.equal(((await r1.json()) as { name: string }).name, 'a_b_.txt');
  const r2 = await upload(tok('a', { name: 'a:b?.txt' }), 'a');
  assert.match(((await r2.json()) as { name: string }).name, /^a_b_-\d+\.txt$/);
  assert.equal(left('in', 'My Thread').length, 2);
});

test('token is single use', async () => {
  const t = tok('x');
  assert.equal((await upload(t, 'x')).status, 200);
  assert.equal((await upload(t, 'x')).status, 401);
});

test('a failed upload does not burn the token: a hash mismatch can be retried, a success cannot be reused', async () => {
  const t = tok('abc');
  assert.equal((await upload(t, 'abd')).status, 422);
  assert.deepEqual(left('in', 'My Thread'), []);
  assert.equal((await upload(t, 'abc')).status, 200);
  assert.equal((await upload(t, 'abc')).status, 401);
  const lines = dropLog.map((l) => l.join(' '));
  assert.ok(lines.some((l) => l.includes('POST /upload 422')));
  assert.ok(lines.some((l) => l.includes('POST /upload 401')));
  assert.ok(lines.some((l) => l.includes('POST /upload 401') && l.includes('token already used')));
  assert.ok(!lines.some((l) => l.includes('?') || l.includes('Bearer')));
});

test('expired and tampered tokens are refused', async () => {
  const t = tok('x');
  assert.equal((await upload(t.slice(0, -3) + 'AAA', 'x')).status, 401);
  assert.equal((await upload('', 'x')).status, 401);
  clock += 10 * 60_000;
  assert.equal((await upload(t, 'x')).status, 401);
});

test('wrong op: read token cannot upload, upload token cannot put', async () => {
  assert.equal((await upload(readToken(), 'x')).status, 401);
  const r = await fetch(`${base}/put`, { method: 'POST', body: 'x', headers: { Authorization: `Bearer ${tok('x')}` } });
  assert.equal(r.status, 401);
});

test('folder comes from the token only', async () => {
  assert.equal((await upload(tok('1', { thread: '1', folder: 'A' }), '1')).status, 200);
  assert.equal((await upload(tok('2', { thread: '2', folder: 'B' }), '2')).status, 200);
  assert.equal(fs.readFileSync(path.join(tmp, 'in', 'B', 'log.txt'), 'utf8'), '2');
  const t = tok('3', { thread: '1', folder: 'A' });
  const r = await fetch(`${base}/upload?folder=B&thread=2`, {
    method: 'POST',
    body: '3',
    headers: { Authorization: `Bearer ${t}`, Origin: ORIGIN, 'X-Folder': 'B' },
  });
  assert.equal(r.status, 200);
  assert.equal(left('in', 'B').length, 1);
  assert.equal(left('in', 'A').length, 2);
});

test('traversal in claims is refused', async () => {
  for (const folder of ['..', '../x', 'a/b', 'a\\b', 'x\u0000y', '/abs', 'C:\\x', 'c:', '.', 'CON', 'trail.', '']) {
    assert.equal((await upload(tok('x', { folder }), 'x')).status, 401, JSON.stringify(folder));
  }
  assert.deepEqual(left('in'), []);
  assert.deepEqual(fs.readdirSync(tmp).sort(), ['in', 'out']);
});

test('size overrun stops and deletes the partial file', async () => {
  const r = await upload(tok('12345', { size: 5 }), 'x'.repeat(100));
  assert.equal(r.status, 413);
  assert.deepEqual(left('in', 'My Thread'), []);
});

test('short body and chunked overrun delete the partial', async () => {
  assert.equal((await upload(tok('abcdef', { size: 6 }), 'abc')).status, 400);
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Buffer.from('abcdefgh'));
      c.enqueue(Buffer.from('ijkl'));
      c.close();
    },
  });
  const r = await fetch(`${base}/upload`, {
    method: 'POST',
    body,
    duplex: 'half',
    headers: { Authorization: `Bearer ${tok('abc', { size: 3 })}`, Origin: ORIGIN },
  } as RequestInit);
  assert.equal(r.status, 413);
  assert.deepEqual(left('in', 'My Thread'), []);
});

test('hash mismatch deletes the file', async () => {
  const r = await upload(tok('abc', { sha: sha('zzz') }), 'abc');
  assert.equal(r.status, 422);
  assert.deepEqual(left('in', 'My Thread'), []);
});

test('token lacking size or hash is refused', async () => {
  const t = signToken({ op: 'upload', thread: '1', folder: 'F', exp: clock + 1000, jti: 'q', origin: ORIGIN }, secret);
  assert.equal((await upload(t, 'x')).status, 401);
});

test('disk floor refuses an upload that leaves under 10% free', async () => {
  free = { bsize: 1, blocks: 1000, bavail: 150 };
  assert.equal((await upload(tok('x'.repeat(60)), 'x'.repeat(60))).status, 507);
  assert.equal((await upload(tok('x'.repeat(50)), 'x'.repeat(50))).status, 200);
  assert.deepEqual(left('in', 'My Thread'), ['log.txt']);
});

test('rate limit per thread, with time window', async () => {
  await stop();
  mkRoot();
  rate = { max: 2, windowMs: 60_000 };
  await start();
  const up = (th: string): Promise<Response> => upload(tok('x', { thread: th, folder: th }), 'x');
  assert.equal((await up('1')).status, 200);
  assert.equal((await up('1')).status, 200);
  assert.equal((await up('1')).status, 429);
  assert.equal((await up('2')).status, 200);
  // a parallel burst cannot slip past the limit while earlier requests are still awaiting I/O
  const burst = await Promise.all([1, 2, 3, 4, 5].map(() => up('3')));
  assert.deepEqual(burst.map((r) => r.status).sort(), [200, 200, 429, 429, 429]);
  clock += 61_000;
  assert.equal((await up('1')).status, 200);
});

test('Origin must be allowed for upload and session; put needs none', async () => {
  const t = tok('x');
  const evil = { Authorization: `Bearer ${t}`, Origin: 'https://evil.test' };
  assert.equal((await fetch(`${base}/upload`, { method: 'POST', body: 'x', headers: evil })).status, 403);
  assert.equal(
    (await fetch(`${base}/upload`, { method: 'POST', body: 'x', headers: { Authorization: `Bearer ${t}` } })).status,
    403,
  );
  assert.equal((await upload(t, 'x')).status, 200); // refusals did not burn the token
  const s = await fetch(`${base}/session`, {
    method: 'POST',
    body: JSON.stringify({ token: readToken() }),
    headers: { Origin: 'https://evil.test' },
  });
  assert.equal(s.status, 403);
  const put = await fetch(`${base}/put`, {
    method: 'POST',
    body: 'p',
    headers: { Authorization: `Bearer ${tok('p', { op: 'put', name: 'out.txt' })}` },
  });
  assert.equal(put.status, 200);
  assert.equal(fs.readFileSync(path.join(tmp, 'out', 'My Thread', 'out.txt'), 'utf8'), 'p');
});

test('token origin claim must match the request origin', async () => {
  const file = { name: 'a', size: 1, sha256: sha('x') };
  const t = issueDropToken({
    secret,
    url: base,
    op: 'upload',
    thread: '1',
    folder: 'F',
    file,
    origin: 'https://o.test',
    now: clock,
  }).token;
  assert.equal((await upload(t, 'x')).status, 403);
});

test('CORS preflight only for allowed origins', async () => {
  const ok = await fetch(`${base}/upload`, { method: 'OPTIONS', headers: { Origin: ORIGIN } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
  assert.match(ok.headers.get('access-control-allow-headers') ?? '', /Authorization/);
  assert.equal(
    (await fetch(`${base}/upload`, { method: 'OPTIONS', headers: { Origin: 'https://evil.test' } })).status,
    403,
  );
});

test('session cookie attributes: dev omits Secure', async () => {
  const { res } = await session();
  assert.equal(res.status, 200);
  const cookies = res.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  for (const c of cookies) {
    assert.match(c, /^drop_session=/);
    assert.match(c, /HttpOnly/);
    assert.match(c, /SameSite=Strict/);
    assert.doesNotMatch(c, /Secure/);
    assert.match(c, /Max-Age=300/); // sessionTtlMs (5 min default), not the read token's 60 s
  }
  assert.match(cookies[0] ?? '', /Path=\/list\/111/);
  assert.match(cookies[1] ?? '', /Path=\/file\/111/);
  const post = (body: string): Promise<Response> =>
    fetch(`${base}/session`, { method: 'POST', body, headers: { Origin: ORIGIN } });
  assert.equal((await post('{"token":"nope"}')).status, 401);
  assert.equal((await post('zz')).status, 400);
  assert.equal((await post('x'.repeat(10_000))).status, 413);
  assert.equal((await post(JSON.stringify({ token: tok('x') }))).status, 401); // upload token is not a read token
});

test('list and download with security headers; cookie is thread scoped and expires', async () => {
  const dir = path.join(tmp, 'out', 'My Thread');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "r&b'.html"), '<script>1</script>');
  fs.writeFileSync(path.join(dir, '.upload-x.part'), 'partial');
  const { cookies } = await session();
  const html = await fetch(`${base}/list/111/out`, { headers: { Cookie: cookies } });
  assert.equal(html.status, 200);
  const text = await html.text();
  assert.ok(text.includes('r&#38;b&#39;.html'));
  assert.ok(!text.includes('.upload-'));
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  const get = (u: string): Promise<Response> =>
    fetch(`${base}${u}`, { headers: { Cookie: cookies, Accept: 'application/json' } });
  const json = (await (await get('/list/111/out')).json()) as { files: { name: string }[] };
  assert.deepEqual(
    json.files.map((f) => f.name),
    ["r&b'.html"],
  );
  assert.deepEqual(((await (await get('/list/111/in')).json()) as { files: unknown[] }).files, []);
  const f = await get(`/file/111/out/${encodeURIComponent("r&b'.html")}`);
  assert.equal(f.status, 200);
  assert.equal(await f.text(), '<script>1</script>');
  assert.match(
    f.headers.get('content-disposition') ?? '',
    /^attachment; filename="r&b'\.html"; filename\*=UTF-8''r%26b%27\.html$/,
  );
  assert.equal(f.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(f.headers.get('content-security-policy'), 'sandbox');
  assert.equal(f.headers.get('cache-control'), 'private, no-store');
  assert.equal(f.headers.get('content-type'), 'application/octet-stream');
  assert.equal((await get('/list/222/out')).status, 401);
  assert.equal((await fetch(`${base}/list/111/out`)).status, 401);
  assert.equal((await fetch(`${base}/list/111/out`, { headers: { Cookie: 'drop_session=abc.def' } })).status, 401);
  assert.equal(
    (await fetch(`${base}/list/111/out`, { headers: { Cookie: `drop_session=${readToken()}` } })).status,
    401,
  );
  clock += 120_000;
  assert.equal((await get('/list/111/out')).status, 200, 'the session outlives the read token');
  clock += 15 * 60_000;
  assert.equal((await get('/list/111/out')).status, 401);
});

test('download traversal attempts are refused', async () => {
  fs.mkdirSync(path.join(tmp, 'out', 'My Thread'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'top');
  fs.writeFileSync(path.join(tmp, 'out', 'other.txt'), 'other');
  const { cookies } = await session();
  const get = (p: string): Promise<Response> => fetch(`${base}${p}`, { headers: { Cookie: cookies } });
  const names = [
    '..%2Fother.txt',
    '..%2F..%2Fsecret.txt',
    '%2e%2e%2fother.txt',
    '..%5Cother.txt',
    'a%00b',
    '%2Fetc%2Fpasswd',
    'C%3A%5Cx',
    'CON',
    'x.txt.',
    '..',
    '.',
  ];
  for (const name of names) {
    const r = await get(`/file/111/out/${name}`);
    assert.ok([400, 404].includes(r.status), `${name} -> ${r.status}`);
    assert.notEqual(await r.text(), 'top');
  }
  assert.equal((await get('/file/111/out/nothere.txt')).status, 404);
  assert.equal((await get('/file/111/sideways/x')).status, 404);
  assert.equal((await get('/file/..%2F111/out/x')).status, 404);
  assert.equal((await get('/file/111/out/a/b')).status, 404);
  assert.equal((await get('/nope')).status, 404);
  assert.equal((await fetch(`${base}/%zz`)).status, 400);
});

function trySymlink(target: string, link: string, type: 'file' | 'dir' | 'junction'): boolean {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch {
    return false;
  }
}

test('symlinks are skipped in listings and refused on download', async (t) => {
  const dir = path.join(tmp, 'out', 'My Thread');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'top');
  fs.writeFileSync(path.join(dir, 'real.txt'), 'real');
  if (!trySymlink(path.join(tmp, 'secret.txt'), path.join(dir, 'link.txt'), 'file'))
    return t.skip('symlinks not permitted');
  const { cookies } = await session();
  const l = await fetch(`${base}/list/111/out?format=json`, { headers: { Cookie: cookies } });
  assert.deepEqual(
    ((await l.json()) as { files: { name: string }[] }).files.map((f) => f.name),
    ['real.txt'],
  );
  assert.equal((await fetch(`${base}/file/111/out/link.txt`, { headers: { Cookie: cookies } })).status, 403);
});

test('a folder that is a junction/symlink is refused for upload, list and download', async (t) => {
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'x.txt'), 'x');
  if (!trySymlink(outside, path.join(tmp, 'in', 'Linked'), 'junction')) return t.skip('symlinks not permitted');
  trySymlink(outside, path.join(tmp, 'out', 'Linked'), 'junction');
  assert.equal((await upload(tok('x', { folder: 'Linked' }), 'x')).status, 403);
  assert.deepEqual(fs.readdirSync(outside), ['x.txt']);
  const { cookies } = await session('111', 'Linked');
  assert.equal((await fetch(`${base}/list/111/out`, { headers: { Cookie: cookies } })).status, 403);
  assert.equal((await fetch(`${base}/file/111/out/x.txt`, { headers: { Cookie: cookies } })).status, 403);
});

test('healthz and unknown routes', async () => {
  const r = await fetch(`${base}/healthz`);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(`${base}/upload`)).status, 404);
});

test('plain HTTP only in dev mode; config validation', () => {
  const raw = { root: tmp, secretFile: 's', allowedOrigins: [ORIGIN], host: '0.0.0.0' };
  assert.throws(() => parseConfig(raw), /tlsCert/);
  assert.throws(() => parseConfig({ ...raw, devInsecureLoopback: true }), /127\.0\.0\.1/);
  assert.throws(
    () => parseConfig({ ...raw, devInsecureLoopback: true, host: '127.0.0.1', tlsCert: 'a', tlsKey: 'b' }),
    /TLS/,
  );
  assert.throws(() => parseConfig({ ...raw, tlsCert: 'a', tlsKey: 'b', allowedOrigins: [] }), /allowedOrigins/);
  assert.throws(() => parseConfig({ ...raw, tlsCert: 'a', tlsKey: 'b', freeFloor: 2 }), /freeFloor/);
  // no coercion: null, '' and booleans are refused instead of becoming 0 or 1
  for (const v of [null, '', true, '8443']) {
    assert.throws(() => parseConfig({ ...raw, tlsCert: 'a', tlsKey: 'b', port: v }), /port/, String(v));
    assert.throws(() => parseConfig({ ...raw, tlsCert: 'a', tlsKey: 'b', freeFloor: v }), /freeFloor/, String(v));
  }
  assert.throws(() => parseConfig({ ...raw, tlsCert: 'a', tlsKey: 'b', port: 99999 }), /port/);
  const ok = parseConfig({ ...raw, tlsCert: 'a', tlsKey: 'b' }, tmp);
  assert.equal(ok.freeFloor, 0.1);
  assert.equal(ok.tlsCert, path.resolve(tmp, 'a'));
  assert.throws(() => createDropServer({ config: { ...ok, tlsCert: undefined }, secret }), /TLS/);
  const dev = { ...ok, devInsecureLoopback: true, tlsCert: undefined, tlsKey: undefined };
  assert.throws(() => createDropServer({ config: dev, secret }), /127/);
});

test('loadConfig and loadSecret read files (BOM tolerant, secret length)', () => {
  const cfg = path.join(tmp, 'drop.json');
  const raw = { root: 'r', secretFile: 'sec', devInsecureLoopback: true, allowedOrigins: [ORIGIN] };
  fs.writeFileSync(cfg, '\uFEFF' + JSON.stringify(raw));
  assert.equal(loadConfig(cfg).root, path.join(tmp, 'r'));
  fs.writeFileSync(path.join(tmp, 'sec'), 'short');
  assert.throws(() => loadSecret(path.join(tmp, 'sec')), /32/);
  fs.writeFileSync(path.join(tmp, 'sec'), secret + '\n');
  assert.equal(loadSecret(path.join(tmp, 'sec')).toString(), secret);
});

test('a read token mints one session cookie; replay is refused', async () => {
  const body = JSON.stringify({ token: readToken() });
  const go = (): Promise<Response> => fetch(`${base}/session`, { method: 'POST', body, headers: { Origin: ORIGIN } });
  assert.equal((await go()).status, 200);
  assert.equal((await go()).status, 401);
});

test('an upload token without an origin claim is refused', async () => {
  const body = 'x';
  const t = issueDropToken({
    secret,
    url: base,
    op: 'upload',
    thread: '1',
    folder: 'F',
    file: { name: 'a', size: 1, sha256: sha(body) },
    now: clock,
  }).token;
  assert.equal((await upload(t, body)).status, 403);
});

test('rate limit counts only requests that pass validation', async () => {
  await stop();
  mkRoot();
  rate = { max: 1, windowMs: 60_000 };
  await start();
  assert.equal((await upload(tok('x'), 'xx')).status, 413); // size mismatch is refused before it counts
  assert.equal((await upload(tok('x'), 'x')).status, 200); // the failed attempt did not use the slot
  assert.equal((await upload(tok('x'), 'x')).status, 429);
});

test('a failing tmp removal after link still reports success and burns the token', async () => {
  const real = fs.promises.rm;
  fs.promises.rm = (async (p: fs.PathLike, ...r: unknown[]) => {
    if (String(p).includes('.upload-')) throw new Error('EBUSY');
    return (real as (...a: unknown[]) => Promise<void>)(p, ...r);
  }) as typeof fs.promises.rm;
  try {
    const body = 'burn me';
    const t = tok(body);
    assert.equal((await upload(t, body)).status, 200);
    assert.equal((await upload(t, body)).status, 401);
  } finally {
    fs.promises.rm = real;
  }
});

test('a client that aborts a download is not logged or answered as a server error', async () => {
  free = { bsize: 1, blocks: 1e10, bavail: 9e9 };
  const body = Buffer.alloc(8 * 1024 * 1024, 1);
  const up = await upload(tok(body), body);
  assert.equal(up.status, 200);
  const { cookies } = await session();
  const before = dropLog.length;
  const ac = new AbortController();
  const res = await fetch(`${base}/file/111/in/log.txt`, { headers: { Cookie: cookies }, signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  await reader.read();
  ac.abort();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(dropLog.slice(before).filter((l) => /error|500/i.test(JSON.stringify(l))).length, 0);
});

test('refusals are logged with address, method, path and status; 401 deduped per address; no query or token', async () => {
  const url = `${base}/file/111/in/log.txt?t=SECRETTOKEN`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url)).status, 401);
  const refused = dropLog.filter((l) => l[0] === 'drop: request refused');
  assert.equal(refused.length, 1);
  assert.deepEqual(refused[0]!.slice(1, 4), ['GET', '/file/111/in/log.txt', 401]);
  assert.ok(String(refused[0]![4]).includes('127.0.0.1')); // method, path, status, addr, reason
  assert.ok(!JSON.stringify(dropLog).includes('SECRETTOKEN'));
  assert.ok(!refused[0]!.some((x) => x instanceof Error));
  clock += 61_000;
  await fetch(url);
  assert.equal(dropLog.filter((l) => l[0] === 'drop: request refused').length, 2);
  // 403 is gated per status and address too
  const evil = { Origin: 'https://evil.test' };
  const n403 = () => dropLog.filter((l) => l[0] === 'drop: request refused' && l[3] === 403).length;
  const before = n403();
  for (let i = 0; i < 4; i++) await fetch(`${base}/upload`, { method: 'POST', body: 'x', headers: evil });
  assert.equal(n403() - before, 1);
});

test('a refused upload creates no folder; size refusals are logged', async () => {
  const t = tok('x', { folder: 'Fresh Folder' });
  assert.equal((await upload(t, 'x')).status, 200);
  fs.rmSync(path.join(tmp, 'in', 'Fresh Folder'), { recursive: true, force: true });
  assert.equal((await upload(t, 'x')).status, 401, 'token already used');
  assert.ok(!fs.existsSync(path.join(tmp, 'in', 'Fresh Folder')), 'the refused request created nothing');
  const before = dropLog.length;
  const big = tok('abc', { folder: 'Size Folder' });
  assert.equal((await upload(big, 'abcdef', { 'Content-Length': '6' })).status, 413);
  assert.ok(!fs.existsSync(path.join(tmp, 'in', 'Size Folder')));
  assert.ok(
    dropLog
      .slice(before)
      .some((l) => l[0] === 'drop: request refused' && l.includes(413) && l.includes('size mismatch')),
  );
});
