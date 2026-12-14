import { recordingLogger } from '../testkit/recording-logger.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Auth } from '../src/web/auth.ts';
import { createServer } from '../src/web/server.ts';
import type { BoardState, HubApi, SignInRequest } from '../src/service/types.ts';

let failSave = false;
let clock = 1_000_000;
const logs: unknown[][] = [];
const hub = {
  snapshot: () => ({ now: 1, main: { name: 'Main' }, sessions: [] }) as unknown as BoardState,
  hasThread: (t: string) => t === 't1',
  saveUpload: async (_t: string, name: string, b: Uint8Array) => {
    if (failSave) throw new Error('disk full');
    return { handle: 'h', name, size: b.length, sha256: 'a'.repeat(64) };
  },
} as unknown as HubApi;
const posted: SignInRequest[] = [];
const auth = new Auth({
  notifier: { postRequest: async (r) => (posted.push(r), r.id), deleteRequest: async () => {}, notify: async () => {} },
});
const srv = createServer({
  hub,
  auth,
  settings: { host: '127.0.0.1', port: 0 },
  devInsecureLoopback: true,
  now: () => clock,
  log: recordingLogger(logs),
});
let base = 0;
let origin = '';
before(async () => {
  base = (await srv.listen()).port;
  origin = `http://127.0.0.1:${base}`;
});
after(() => srv.close());

function call(
  method: string,
  p: string,
  cookie?: string,
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { origin };
    if (cookie) headers.cookie = cookie;
    const rq = http.request({ host: '127.0.0.1', port: base, method, path: p, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        let json: unknown;
        try {
          json = JSON.parse(Buffer.concat(parts).toString());
        } catch {}
        resolve({ status: res.statusCode!, headers: res.headers, json });
      });
    });
    rq.on('error', reject);
    rq.end(body);
  });
}
async function signIn(): Promise<string> {
  const r = await call('POST', '/auth/request', undefined, '{}');
  const nonce = String(r.headers['set-cookie']![0]).split(';')[0]!;
  await auth.resolve(r.json.requestId, { code: r.json.pairingCode });
  const s = await call('GET', `/auth/status?requestId=${r.json.requestId}`, nonce);
  return (s.headers['set-cookie'] as string[]).map((c) => c.split(';')[0]).find((c) => c!.startsWith('hub_session='))!;
}

test('upload: a failed save refunds its token; a stored upload is never answered 429', async () => {
  const own = await signIn();
  failSave = true;
  for (let i = 0; i < 40; i++)
    assert.equal((await call('POST', '/api/upload?threadId=t1&name=a', own, 'x')).status, 500);
  failSave = false;
  for (let i = 0; i < 30; i++)
    assert.equal((await call('POST', '/api/upload?threadId=t1&name=a', own, 'x')).status, 200);
  assert.equal((await call('POST', '/api/upload?threadId=t1&name=a', own, 'x')).status, 429);
  for (let i = 0; i < 5; i++)
    assert.equal((await call('POST', '/api/upload?threadId=t1&name=a', own, 'x')).status, 429);
  // 429s are rate-gated per status and address like 401s: one line for six refusals in the same minute
  assert.equal(logs.filter((l) => l[0] === 'web refused' && l[1] === 429).length, 1);
});

test('401 refusals are logged once per source address per minute', async () => {
  const count = (): number => logs.filter((l) => l[0] === 'web refused' && l[1] === 401).length;
  const before = count();
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/api/stop', undefined, '{}')).status, 401);
  assert.equal(count() - before, 1);
  clock += 61_000;
  assert.equal((await call('POST', '/api/stop', undefined, '{}')).status, 401);
  assert.equal(count() - before, 2);
});
