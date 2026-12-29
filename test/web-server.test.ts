import { recordingLogger } from '../testkit/recording-logger.ts';
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Auth } from '../src/web/auth.ts';
import { createServer } from '../src/web/server.ts';
import { cookie } from '../src/web/http.ts';
import { VoiceError } from '../src/service/types.ts';
import type { BoardState, ChatMessage, HubApi, HubEvent, Incoming, SignInRequest } from '../src/service/types.ts';

const state = {
  now: 1,
  main: { name: 'Main', voice: 0, voiceRecording: 0 },
  sessions: [],
  health: { runner: true, discord: true, drop: null },
} as unknown as BoardState;
let imgPath = '';
const calls: string[] = [];
const listeners = new Set<(e: HubEvent) => void>();
const hub: HubApi = {
  hostProcs: async () => ({ t: 1, cpu: [{ kind: 'hub', label: 'Hub (main)', cpu: 3, memMb: 100 }], mem: [] }),
  snapshot: () => state,
  setDiscordUp: () => {},
  history: (t) => [{ id: '1', threadId: t, role: 'user', text: 'hi', t: 1 }],
  chatFile: (t, id, n) =>
    t === 't1' && id === '1' && n === 0
      ? { path: imgPath, name: path.basename(imgPath) }
      : { error: `the message has no file number ${n}` },
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  incoming: async (i: Incoming) => {
    calls.push('incoming:' + JSON.stringify(i));
    if (i.text === 'undeliverable') return { kind: 'text', text: '⚠ could not reach the session', failed: true };
    return { kind: 'none' };
  },
  answer: async (t, r) => (calls.push(`answer:${t}:${r}`), r !== 'gone'),
  questionExpired: (_t, r) => r === 'gone',
  stop: async (t) => void calls.push('stop:' + t),
  cancelSchedule: (id) => (calls.push('cancel:' + id), id === 1),
  restoreSchedule: (id) => (calls.push('restore:' + id), true),
  setTodoDone: (id, d) => (calls.push(`todo:${id}:${d}`), true),
  voice: async (t, b) => {
    // the real hub sniffs and rate-limits; here a body starting with 'not' is rejected and the 7th call is limited
    if (Buffer.from(b).toString().startsWith('not')) throw new VoiceError(415, 'unsupported audio');
    if (calls.filter((c) => c.startsWith('voice:')).length >= 6) throw new VoiceError(429, 'too many voice messages');
    calls.push(`voice:${t}:${b.length}`);
  },
  voicePart: async (t, rid, n, b) => {
    if (Buffer.from(b).toString().startsWith('not')) throw new VoiceError(415, 'unsupported audio');
    calls.push(`part:${t}:${rid}:${n}:${b.length}`);
  },
  voiceFinish: async (t, rid, parts) => void calls.push(`finish:${t}:${rid}:${parts}`),
  voiceDrop: async (t, rid) => void calls.push(`drop:${t}:${rid}`),
  voiceStart: async (t, rid) => void calls.push(`vstart:${t}:${rid}`),
  voiceStop: async (t, rid) => void calls.push(`vstop:${t}:${rid}`),
  voiceAudio: async (t, rid) =>
    t === 't1' && rid === 'rec-0001'
      ? { path: imgPath, name: 'voice-rec-0001.webm', type: 'audio/webm' }
      : { error: 'this recording no longer exists', status: 404 },
  saveUpload: async (_t, name, bytes) => ({ handle: 'h-' + name, name, size: bytes.length, sha256: 'a'.repeat(64) }),
  dropToken: (_t, op) => (op === 'read' ? null : { url: 'https://drop', token: 'tok', folder: 'f' }),
  hasThread: (t) => t === 't1',
  prefs: () => ({ settings: null, read: {} }),
  setOrder: (ids) => void calls.push('order:' + ids.join(',')),
  setGroups: (g) => void calls.push('groups:' + JSON.stringify(g)),
  rename: async (t, n) => (calls.push(`rename:${t}:${n}`), { ok: n.trim() !== '', text: 'renamed' }),
  setSettings: (s) => void calls.push('settings:' + JSON.stringify(s)),
  markRead: (t, up, force) => (calls.push(`read:${t}:${up}:${force}`), up !== 'gone'),
  setPin: (t, id, on) => (
    calls.push(`pin:${t}:${id}:${on}`),
    id === 'gone' ? 'unknown' : id === 'full' ? 'full' : 'ok'
  ),
  clearAlarm: (t, id) => (calls.push(`alarm:${t}:${id}`), id !== 404),
  dropConfigured: () => dropOn,
  setInterThread: (on) => void calls.push('threadmsg:' + on),
  setIdlePrep: (on) => void calls.push('idleprep:' + on),
  refreshPrs: async () => (calls.push('refresh'), { ok: true, throttled: false, updatedAt: 5, error: null }),
  dismissReview: async (u) => (calls.push('dismiss:' + u), { ok: true, text: 'Dismissed.' }),
  restoreReview: async (u) => (calls.push('restore:' + u), { ok: true, text: 'Restored.' }),
  reopen: async (t) => (calls.push('reopen:' + t), { ok: t === 't1', text: t === 't1' ? 'reopened' : 'no' }),
  newThreadFromBoard: async (title) => (calls.push('new:' + title), { ok: true, text: 'ready', threadId: 't9' }),
};

let dropOn = true;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
fs.writeFileSync(path.join(dir, 'board.js'), 'x');
fs.writeFileSync(path.join(dir, 'secret.txt'), 'secret');
const posted: SignInRequest[] = [];
const auth = new Auth({
  notifier: { postRequest: async (r) => (posted.push(r), r.id), deleteRequest: async () => {}, notify: async () => {} },
});
const srv = createServer({
  hub,
  auth,
  settings: { host: '0.0.0.0', port: 0 },
  devInsecureLoopback: true,
  publicDir: dir,
  dropOrigin: 'https://drop.example',
});
let base = 0;
let origin = '';
before(async () => {
  base = (await srv.listen()).port;
  origin = `http://127.0.0.1:${base}`;
});
after(async () => {
  await srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface R {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}
function call(
  method: string,
  p: string,
  o: { cookie?: string; origin?: string | null; body?: Buffer | string; headers?: Record<string, string> } = {},
): Promise<R> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...o.headers };
    if (o.cookie) headers.cookie = o.cookie;
    const org = o.origin === undefined ? origin : o.origin;
    if (org) headers.origin = org;
    const rq = http.request({ host: '127.0.0.1', port: base, method, path: p, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const body = Buffer.concat(parts).toString();
        let json: unknown;
        try {
          json = JSON.parse(body);
        } catch {}
        resolve({ status: res.statusCode!, headers: res.headers, body, json });
      });
    });
    rq.on('error', reject);
    rq.end(o.body);
  });
}
const post = (p: string, body: unknown, cookie?: string, org?: string | null) =>
  call('POST', p, {
    cookie,
    origin: org,
    body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });

let session = '';
async function signIn(): Promise<string> {
  const r = await post('/auth/request', {});
  assert.equal(r.status, 200);
  const nonce = String(r.headers['set-cookie']![0]).split(';')[0]!;
  const id = r.json.requestId as string;
  await auth.resolve(id, { code: r.json.pairingCode });
  const s = await call('GET', `/auth/status?requestId=${id}`, { cookie: nonce });
  assert.equal(s.json.status, 'approved');
  return (s.headers['set-cookie'] as string[]).map((c) => c.split(';')[0]).find((c) => c!.startsWith('hub_session='))!;
}

test('non-dev server without TLS refuses to start', () => {
  assert.throws(() => createServer({ hub, auth, settings: { host: '0.0.0.0', port: 0 } }), /HTTPS is required/);
  assert.throws(
    () => createServer({ hub, auth, settings: { host: '0.0.0.0', port: 0, tlsCert: 'x' } }),
    /HTTPS is required/,
  );
});

test('cookie helper: Secure only when asked, always HttpOnly SameSite=Strict', () => {
  assert.match(cookie('a', 'b', { path: '/', maxAge: 1, secure: true }), /; HttpOnly; SameSite=Strict; Secure$/);
  assert.doesNotMatch(cookie('a', 'b', { path: '/', maxAge: 1, secure: false }), /Secure/);
});

test('static allow-list, security headers, healthz, traversal and unknown paths', async () => {
  const r = await call('GET', '/');
  assert.equal(r.status, 200);
  assert.match(String(r.headers['content-type']), /text\/html/);
  const csp = String(r.headers['content-security-policy']);
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /connect-src 'self' https:\/\/drop\.example/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.match(String((await call('GET', '/board.js')).headers['content-type']), /javascript/);
  assert.equal((await call('GET', '/board.css')).status, 404); // allowed name, file absent
  for (const p of ['/secret.txt', '/../secret.txt', '/%2e%2e/secret.txt', '/index.html/../secret.txt', '/nothing']) {
    assert.equal((await call('GET', p)).status, 404, p);
  }
  const h = await call('GET', '/healthz');
  assert.deepEqual(h.json, { ok: true, runner: true, discord: true, drop: null });
  assert.equal((await call('GET', '/readyz')).status, 200);
  state.health = { runner: true, discord: false, drop: null };
  try {
    const r = await call('GET', '/readyz');
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, { ready: false, runner: true, discord: false, drop: null });
    assert.equal((await call('GET', '/healthz')).status, 200, 'liveness stays 200');
  } finally {
    state.health = { runner: true, discord: true, drop: null };
  }
});

test('api needs a session; api responses are no-store', async () => {
  const r = await call('GET', '/api/me');
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { error: 'signin' });
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal((await call('GET', '/api/state', { cookie: 'hub_session=bogus' })).status, 401);
  assert.equal((await post('/api/stop', { threadId: 't1' })).status, 401);
});

test('sign-in lifecycle: nonce cookie flags, binding, session cookie flags', async () => {
  const r = await post('/auth/request', {});
  const nonceCookie = String(r.headers['set-cookie']![0]);
  assert.match(nonceCookie, /^hub_nonce=.+; Path=\/auth; .*HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(nonceCookie, /Secure/); // dev exception
  assert.equal(posted.at(-1)!.id, r.json.requestId);
  assert.equal(Object.keys(r.json).sort().join(), 'expiresAt,pairingCode,requestId');
  const nonce = nonceCookie.split(';')[0]!;
  const pending = await call('GET', `/auth/status?requestId=${r.json.requestId}`, { cookie: nonce });
  assert.deepEqual(pending.json, { status: 'pending' });
  await auth.resolve(r.json.requestId, { code: r.json.pairingCode });
  // another browser cannot claim it
  const other = await call('GET', `/auth/status?requestId=${r.json.requestId}`);
  assert.deepEqual(other.json, { status: 'expired' });
  const ok = await call('GET', `/auth/status?requestId=${r.json.requestId}`, { cookie: nonce });
  assert.deepEqual(ok.json, { status: 'approved' });
  const sc = ok.headers['set-cookie'] as string[];
  const sess = sc.find((c) => c.startsWith('hub_session='))!;
  assert.match(sess, /; Path=\/; .*HttpOnly; SameSite=Strict/);
  assert.match(
    sess,
    new RegExp(`Max-Age=${Math.floor(auth.maxMs / 1000)}`),
    'cookie lifetime is the auth session lifetime',
  );
  assert.match(
    sc.find((c) => c.startsWith('hub_nonce='))!,
    /Max-Age=0/,
  );
  session = sess.split(';')[0]!;
  assert.deepEqual((await call('GET', '/api/me', { cookie: session })).json, { ok: true });
});

test('wrong pick locks sign-in (423); recover reopens', async () => {
  const r = await post('/auth/request', {});
  const wrong = r.json.pairingCode === '0000' ? '0001' : '0000';
  await auth.resolve(r.json.requestId, { code: wrong });
  const nonce = String(r.headers['set-cookie']![0]).split(';')[0]!;
  const st = await call('GET', `/auth/status?requestId=${r.json.requestId}`, { cookie: nonce });
  assert.equal(st.json.status, 'locked');
  assert.ok(st.json.retryAfterS > 0);
  const locked = await post('/auth/request', {});
  assert.equal(locked.status, 423);
  assert.equal(locked.json.locked, true);
  assert.ok(locked.json.retryAfterS > 0);
  assert.ok(locked.headers['retry-after']);
  auth.ownerRecover();
  const again = await post('/auth/request', {});
  assert.equal(again.status, 200);
  await auth.resolve(again.json.requestId, { deny: true }); // free the source's single slot
});

test('Origin is enforced on every POST', async () => {
  for (const org of ['http://evil.example', null, `http://127.0.0.1:${base + 1}`]) {
    assert.equal((await post('/api/stop', { threadId: 't1' }, session, org)).status, 403);
    assert.equal((await post('/auth/request', {}, undefined, org)).status, 403);
  }
  assert.equal((await post('/api/stop', { threadId: 't1' }, session, `http://localhost:${base}`)).status, 200);
});

test('json routes: validation, errors, hub calls', async () => {
  assert.equal((await post('/api/send', '{nope', session)).status, 400);
  assert.equal((await post('/api/send', '[1]', session)).status, 400);
  assert.equal((await post('/api/send', { threadId: 't1' }, session)).status, 400);
  assert.equal((await post('/api/send', { threadId: 'gone', text: 'x' }, session)).status, 404);
  assert.equal((await post('/api/send', { threadId: '../x', text: 'x' }, session)).status, 400);
  const big = await post('/api/send', Buffer.alloc(1024 * 1024 + 10, 32), session);
  assert.equal(big.status, 413);
  assert.deepEqual(big.json, { error: 'body too large' });
  const ok = await post('/api/send', { threadId: 'main', text: 'hello' }, session);
  assert.deepEqual(ok.json, { ok: true, delivered: true, result: { kind: 'none' } });
  const undelivered = await post('/api/send', { threadId: 'main', text: 'undeliverable' }, session);
  assert.equal((undelivered.json as { delivered: boolean }).delivered, false);
  assert.match(calls.at(-1)!, /"origin":"web"/);
  assert.deepEqual((await post('/api/answer', { threadId: 't1', requestId: 'r', answers: { q: 'a' } }, session)).json, {
    ok: true,
  });
  assert.equal((await post('/api/answer', { threadId: 't1', requestId: 'r', answers: 5 }, session)).status, 400);
  // an answer to an expired question is refused with the reason
  assert.deepEqual(
    (await post('/api/answer', { threadId: 't1', requestId: 'gone', answers: { q: 'a' } }, session)).json,
    {
      ok: false,
      expired: true,
    },
  );
  // an over-long answer is refused, never cut
  const tooLong = { q: 'a'.repeat(5001) };
  assert.equal((await post('/api/answer', { threadId: 't1', requestId: 'r', answers: tooLong }, session)).status, 400);
  // the key is the question text: 600 and 2000 characters are answerable, 2001 is refused with the field and limit
  for (const n of [600, 2000]) {
    const r = await post('/api/answer', { threadId: 't1', requestId: 'r', answers: { ['k'.repeat(n)]: 'a' } }, session);
    assert.deepEqual(r.json, { ok: true });
  }
  const longKey = { ['k'.repeat(2001)]: 'a' };
  const rk = await post('/api/answer', { threadId: 't1', requestId: 'r', answers: longKey }, session);
  assert.equal(rk.status, 400);
  assert.deepEqual(rk.json, { error: 'answer key too long (max 2000)' });
  assert.deepEqual((await post('/api/schedule/1/cancel', {}, session)).json, { ok: true });
  assert.deepEqual((await post('/api/schedule/2/cancel', {}, session)).json, { ok: false });
  assert.deepEqual((await post('/api/schedule/2/restore', {}, session)).json, { ok: true });
  assert.deepEqual((await post('/api/todo/3/done', { done: true }, session)).json, { ok: true });
  assert.equal((await post('/api/todo/3/done', { done: 'yes' }, session)).status, 400);
  assert.ok(calls.includes('todo:3:true'));
  assert.equal((await post('/api/nothing', {}, session)).status, 404);
  assert.equal((await call('GET', '/api/nothing', { cookie: session })).status, 404);
  assert.equal((await call('GET', '/api/chat/t1', { cookie: session })).json[0].threadId, 't1');
  assert.equal((await call('GET', '/api/chat/main', { cookie: session })).status, 200);
  assert.equal((await call('GET', '/api/chat/zzz', { cookie: session })).status, 404);
  // chat thumbnails: an image recorded on a message is served inline and sandboxed; anything else is 404
  imgPath = path.join(os.tmpdir(), `hub-thumb-${process.pid}.png`);
  fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));
  const img = await call('GET', '/api/file/t1/1/0', { cookie: session });
  assert.equal(img.status, 200);
  assert.equal(img.headers['content-type'], 'image/png');
  assert.equal(img.headers['content-security-policy'], 'sandbox');
  assert.equal((await call('GET', '/api/file/t1/1/1', { cookie: session })).status, 404);
  // the owner's copy of a pending recording: a download with the recording's own type; refusals say why
  const au = await call('GET', '/api/voice/audio?threadId=t1&rid=rec-0001', { cookie: session });
  assert.equal(au.status, 200);
  assert.equal(au.headers['content-type'], 'audio/webm');
  assert.match(String(au.headers['content-disposition']), /^attachment; filename\*=UTF-8''voice-rec-0001\.webm$/);
  assert.equal(au.headers['content-length'], '4');
  assert.equal(
    (await call('GET', '/api/voice/audio?threadId=t1&rid=rec-9999', { cookie: session })).json.error,
    'this recording no longer exists',
  );
  assert.equal((await call('GET', '/api/voice/audio?threadId=t1&rid=rec-9999', { cookie: session })).status, 404);
  assert.equal((await call('GET', '/api/voice/audio?threadId=zzz&rid=rec-0001', { cookie: session })).status, 404);
  assert.equal((await call('GET', '/api/voice/audio?threadId=t1&rid=a/b', { cookie: session })).status, 400);
  assert.equal((await call('GET', '/api/voice/audio?threadId=t1&rid=rec-0001')).status, 401);
  assert.equal((await call('GET', '/api/file/t1/2/0', { cookie: session })).status, 404);
  assert.equal((await call('GET', '/api/file/t1/1/0')).status, 401);
  // opened in a browser tab, a refusal is a readable page, not raw JSON
  const tab = await call('GET', '/api/file/t1/1/0', { headers: { accept: 'text/html,*/*' } });
  assert.equal(tab.status, 401);
  assert.match(String(tab.headers['content-type']), /^text\/html/);
  assert.match(tab.body, /session has expired/);
  assert.deepEqual((await call('GET', '/api/file/t1/2/0', { cookie: session })).json, {
    error: 'the message has no file number 0',
  });
  // every allowlisted type is served with its own type; csv and zip download, the rest open inline; ?dl=1 forces a download
  const types: [string, string, string][] = [
    ['.txt', 'text/plain; charset=utf-8', 'inline'],
    ['.md', 'text/plain; charset=utf-8', 'inline'],
    ['.log', 'text/plain; charset=utf-8', 'inline'],
    ['.json', 'application/json; charset=utf-8', 'inline'],
    ['.pdf', 'application/pdf', 'inline'],
    ['.mp4', 'video/mp4', 'inline'],
    ['.csv', 'text/csv; charset=utf-8', 'attachment'],
    ['.zip', 'application/zip', 'attachment'],
  ];
  const old = imgPath;
  for (const [ext, type, disp] of types) {
    imgPath = old + ext;
    fs.writeFileSync(imgPath, 'hello world');
    const r = await call('GET', '/api/file/t1/1/0', { cookie: session });
    assert.equal(r.status, 200, ext);
    assert.equal(r.headers['content-type'], type, ext);
    assert.match(String(r.headers['content-disposition']), new RegExp(`^${disp}; filename\\*=UTF-8''`), ext);
    assert.equal(r.headers['content-security-policy'], 'sandbox');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    const dl = await call('GET', '/api/file/t1/1/0?dl=1', { cookie: session });
    assert.match(String(dl.headers['content-disposition']), /^attachment;/, ext);
    fs.rmSync(imgPath, { force: true });
  }
  // a byte range (video seeking on phones)
  imgPath = old + '.mp4';
  fs.writeFileSync(imgPath, '0123456789');
  const rg = await call('GET', '/api/file/t1/1/0', { cookie: session, headers: { range: 'bytes=2-4' } });
  assert.equal(rg.status, 206);
  assert.equal(rg.headers['content-range'], 'bytes 2-4/10');
  assert.equal(
    (await call('GET', '/api/file/t1/1/0', { cookie: session, headers: { range: 'bytes=50-' } })).status,
    416,
  );
  fs.rmSync(imgPath, { force: true });
  // refused types and vanished files say why
  imgPath = old + '.exe';
  fs.writeFileSync(imgPath, 'x');
  const exe = await call('GET', '/api/file/t1/1/0', { cookie: session });
  assert.equal(exe.status, 404);
  assert.match(exe.json.error, /file type cannot be served/);
  fs.rmSync(imgPath, { force: true });
  imgPath = old + '.txt';
  const gone = await call('GET', '/api/file/t1/1/0', { cookie: session });
  assert.equal(gone.status, 404);
  assert.match(gone.json.error, /could not be read/);
  const bad = await call('GET', '/api/chat/%E0%A4%A', { cookie: session });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { error: 'bad url' });
  assert.deepEqual((await call('GET', '/api/state', { cookie: session })).json, state);
  const host = (await call('GET', '/api/host', { cookie: session })).json;
  // cpu is null until the first 5 s window has been read (right after a start); a percentage after that
  for (const k of ['cpu', 'mem'])
    assert.ok((k === 'cpu' && host[k] === null) || (Number.isInteger(host[k]) && host[k] >= 0 && host[k] <= 100), k);
  assert.equal((await call('GET', '/api/host')).status, 401);
});

test('drop token', async () => {
  const f = { name: 'a.bin', size: 5, sha256: 'a'.repeat(64) };
  const ok = await post('/api/drop-token', { threadId: 't1', op: 'upload', file: f }, session);
  assert.deepEqual(ok.json, { url: 'https://drop', token: 'tok', folder: 'f' });
  const none = await post('/api/drop-token', { threadId: 't1', op: 'read' }, session);
  assert.equal(none.status, 404);
  assert.deepEqual(none.json, { error: 'thread has no drop folder' });
  assert.equal((await post('/api/drop-token', { threadId: 't1', op: 'upload' }, session)).status, 400); // no file
  dropOn = false;
  assert.deepEqual((await post('/api/drop-token', { threadId: 't1', op: 'read' }, session)).json, {
    error: 'no drop configured',
  });
  dropOn = true;
  assert.equal((await post('/api/drop-token', { threadId: 't1', op: 'x' }, session)).status, 400);
  assert.equal(
    (await post('/api/drop-token', { threadId: 't1', op: 'upload', file: { ...f, sha256: 'zz' } }, session)).status,
    400,
  );
  // the browser sends no hash: the drop computes it
  const noHash = await post(
    '/api/drop-token',
    { threadId: 't1', op: 'upload', file: { name: 'a.bin', size: 5 } },
    session,
  );
  assert.equal(noHash.status, 200);
});

test('upload: saved, attachable, capped at 20 MiB', async () => {
  const r = await post('/api/upload?threadId=t1&name=a.txt', Buffer.from('hello'), session);
  assert.equal(r.status, 200);
  assert.equal(r.json.size, 5);
  const send = await post('/api/send', { threadId: 't1', text: 'see', attachments: [r.json.handle] }, session);
  assert.equal(send.status, 200);
  assert.equal((await post('/api/upload?threadId=t1', Buffer.from('x'), session)).status, 400); // no name
  assert.equal((await post('/api/upload?threadId=t1&name=a', Buffer.alloc(0), session)).status, 400);
  const over = await post('/api/upload?threadId=t1&name=big', Buffer.alloc(20 * 1024 * 1024 + 1), session);
  assert.equal(over.status, 413);
  for (let i = 0; i < 35; i++)
    assert.equal((await post('/api/upload?threadId=t1&name=a', Buffer.alloc(0), session)).status, 400); // empty bodies are free
});

test('upload: limited session is refused before the body is read; rejected uploads take no quota', async () => {
  const own = session; // a fresh sign-in would hit the per-source sign-in limit; one upload was taken above
  const big = Buffer.alloc(20 * 1024 * 1024 + 1);
  for (let i = 0; i < 10; i++) assert.equal((await post('/api/upload?threadId=t1&name=big', big, own)).status, 413);
  for (let i = 0; i < 29; i++) assert.equal((await post('/api/upload?threadId=t1&name=a', 'x', own)).status, 200);
  // headers only, the body is never sent: the 429 must still come
  const status = await new Promise<number>((resolve, reject) => {
    const rq = http.request(
      {
        host: '127.0.0.1',
        port: base,
        method: 'POST',
        path: '/api/upload?threadId=t1&name=a',
        headers: { cookie: own, origin, 'content-length': '5' },
      },
      (res) => {
        resolve(res.statusCode!);
        res.resume();
        rq.destroy();
      },
    );
    rq.on('error', () => {});
    rq.flushHeaders();
    setTimeout(() => reject(new Error('no response before body')), 3000).unref();
  });
  assert.equal(status, 429);
});

test('voice: sniffed container, 415 for non-audio, 25 MiB cap, 6 per 10 minutes per session', async () => {
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(100)]);
  const own = await signIn(); // fresh session so the limiter starts empty
  for (let i = 0; i < 10; i++) {
    assert.equal((await post('/api/voice?threadId=nope', webm, own)).status, 404);
    assert.equal((await post('/api/voice?threadId=t1', Buffer.from('not audio'), own)).status, 415);
  }
  const ok = await post('/api/voice?threadId=t1&mime=audio/ogg', webm, own);
  assert.equal(ok.status, 200);
  assert.equal(calls.at(-1), 'voice:t1:104');
  assert.equal((await post('/api/voice?threadId=t1', webm, own)).status, 200);
  const over = await post('/api/voice?threadId=t1', Buffer.alloc(25 * 1024 * 1024 + 1), own);
  assert.equal(over.status, 413);
  assert.equal((await post('/api/voice?threadId=t1', webm, own)).status, 200);
  assert.equal((await post('/api/voice?threadId=t1', webm, own)).status, 200);
  assert.equal((await post('/api/voice?threadId=t1', webm, own)).status, 200);
  assert.equal((await post('/api/voice?threadId=t1', webm, own)).status, 200);
  assert.equal((await post('/api/voice?threadId=t1', webm, own)).status, 429); // 7th
});

test('voice parts: auth, origin, validation, 404 thread, 413 per part, finish 202, drop', async () => {
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(100)]);
  const own = session;
  const q = (p: string, extra = '') => `/api/voice/${p}?threadId=t1&rid=abcd1234${extra}`;
  assert.equal((await call('POST', q('part', '&n=0'), { body: webm })).status, 401);
  assert.equal(
    (await call('POST', q('part', '&n=0'), { cookie: own, origin: 'http://evil.example', body: webm })).status,
    403,
  );
  assert.equal((await post('/api/voice/part?threadId=nope&rid=abcd1234&n=0', webm, own)).status, 404);
  assert.equal((await post('/api/voice/part?threadId=t1&rid=a&n=0', webm, own)).status, 400); // rid too short
  assert.equal((await post('/api/voice/part?threadId=t1&rid=ab/../cd&n=0', webm, own)).status, 400);
  assert.equal((await post(q('part', '&n=3000x'), webm, own)).status, 400);
  assert.equal((await post(q('part'), webm, own)).status, 400); // no n
  assert.equal((await post(q('part', '&n=0'), Buffer.alloc(0), own)).status, 400);
  assert.equal((await post(q('part', '&n=0'), Buffer.from('not audio'), own)).status, 415);
  assert.equal((await post(q('part', '&n=0&mime=audio/webm'), webm, own)).status, 200);
  assert.equal(calls.at(-1), 'part:t1:abcd1234:0:104');
  const over = await post(q('part', '&n=1'), Buffer.alloc(25 * 1024 * 1024 + 1), own);
  assert.equal(over.status, 413);
  assert.match(over.body, /limit 25 MB/);
  assert.equal((await post(q('finish'), '', own)).status, 400); // no parts
  const fin = await post(q('finish', '&parts=2'), '', own);
  assert.equal(fin.status, 202);
  assert.equal(calls.at(-1), 'finish:t1:abcd1234:2');
  assert.equal((await post(q('drop'), '', own)).status, 200);
  assert.equal(calls.at(-1), 'drop:t1:abcd1234');
});

test('voice start/stop pings: auth, origin, validation, 404 thread, rate limit', async () => {
  const own = session;
  const q = (p: string, rid = 'pingrec1') => `/api/voice/${p}?threadId=t1&rid=${rid}`;
  assert.equal((await call('POST', q('start'))).status, 401);
  assert.equal((await call('POST', q('start'), { cookie: own, origin: 'http://evil.example' })).status, 403);
  assert.equal((await post('/api/voice/start?threadId=nope&rid=pingrec1', '', own)).status, 404);
  assert.equal((await post(q('start', 'a'), '', own)).status, 400);
  assert.equal((await post(q('stop', 'ab/../cd'), '', own)).status, 400);
  assert.equal((await post(q('start'), '', own)).status, 200);
  assert.equal(calls.at(-1), 'vstart:t1:pingrec1');
  assert.equal((await post(q('stop'), '', own)).status, 200);
  assert.equal(calls.at(-1), 'vstop:t1:pingrec1');
  let last = 200;
  for (let i = 0; i < 125 && last === 200; i++) last = (await post(q('start'), '', own)).status;
  assert.equal(last, 429, 'a flood of pings is limited');
});

test('SSE: current state first, then hub events; cleans up on close', async () => {
  const got: string[] = [];
  const res = await new Promise<http.IncomingMessage>((resolve) => {
    http.request({ host: '127.0.0.1', port: base, path: '/api/events', headers: { cookie: session } }, resolve).end();
  });
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-type']), /text\/event-stream/);
  res.setEncoding('utf8');
  let buf = '';
  const waitFor = (re: RegExp) =>
    new Promise<void>((resolve) => {
      const check = () => re.test(buf) && resolve();
      res.on('data', (c: string) => {
        buf += c;
        got.push(c);
        check();
      });
      check();
    });
  await waitFor(/event: state\ndata: .*\n\n/);
  const msg: ChatMessage = { id: 'm', threadId: 't1', role: 'assistant', text: 'yo', t: 2 };
  for (const l of listeners) {
    l({ type: 'chat', message: msg });
    l({ type: 'typing', threadId: 't1', on: true });
  }
  await waitFor(/event: typing\ndata: {"threadId":"t1","on":true}\n\n/);
  assert.match(buf, /event: chat\ndata: {"id":"m"/);
  const before = listeners.size;
  res.destroy();
  for (let i = 0; i < 50 && listeners.size >= before; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(listeners.size, before - 1);
});

test('sign-out and sign-out-all end sessions', async () => {
  const a = await signIn();
  const b = await signIn();
  const out = await post('/auth/signout', {}, a);
  assert.equal(out.status, 200);
  assert.match(String(out.headers['set-cookie']), /hub_session=; .*Max-Age=0/);
  assert.equal((await call('GET', '/api/me', { cookie: a })).status, 401);
  assert.equal((await call('GET', '/api/me', { cookie: b })).status, 200);
  assert.ok(auth.signOutAll() >= 1);
  assert.equal((await call('GET', '/api/me', { cookie: b })).status, 401);
});

test('an unexpected failure is logged with method and path only, never query or cookies', async () => {
  const logs: unknown[][] = [];
  const bad: HubApi = { ...hub };
  bad.snapshot = () => {
    throw new Error('boom');
  };
  const s2 = createServer({
    hub: bad,
    auth,
    settings: { host: '127.0.0.1', port: 0 },
    devInsecureLoopback: true,
    publicDir: dir,
    log: recordingLogger(logs),
  });
  const port = (await s2.listen()).port;
  try {
    const sess = await signIn();
    const status = await new Promise<number>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/api/state?secret=q1', headers: { cookie: sess } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        })
        .on('error', reject);
    });
    assert.equal(status, 500);
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0]!.slice(0, 3), ['request failed', 'GET', '/api/state']);
    assert.match(String(logs[0]![3]), /boom/);
    assert.doesNotMatch(JSON.stringify(logs), /q1|hub_session/);
  } finally {
    await s2.close();
  }
});

test('a read error while streaming a voice download is logged', async () => {
  const logs: unknown[][] = [];
  const bad: HubApi = { ...hub };
  // a directory stats fine but cannot be read: the stream fails after the headers are sent
  bad.voiceAudio = async () => ({ path: os.tmpdir(), name: 'voice-rec-0001.webm', type: 'audio/webm' });
  const auth2 = new Auth({
    notifier: { postRequest: async (r) => r.id, deleteRequest: async () => {}, notify: async () => {} },
  });
  const s2 = createServer({
    hub: bad,
    auth: auth2,
    settings: { host: '127.0.0.1', port: 0 },
    devInsecureLoopback: true,
    publicDir: dir,
    log: recordingLogger(logs),
  });
  const port = (await s2.listen()).port;
  try {
    const r = await auth2.request('127.0.0.1', 'test');
    if (!r.ok) throw new Error('sign-in refused');
    await auth2.resolve(r.requestId, { code: r.pairingCode });
    const sess = `hub_session=${auth2.status(r.requestId, r.nonce).token}`;
    await new Promise<void>((resolve) => {
      const q = http.get(
        { host: '127.0.0.1', port, path: '/api/voice/audio?threadId=t1&rid=rec-0001', headers: { cookie: sess } },
        (res) => {
          res.on('error', () => resolve());
          res.on('close', () => resolve());
          res.resume();
        },
      );
      q.on('error', () => resolve());
    });
    assert.ok(
      logs.some((l) => l[0] === 'voice' && /EISDIR/.test(String(l[1]))),
      JSON.stringify(logs),
    );
  } finally {
    await s2.close();
  }
});

test('a failure after the stream headers were sent is logged, not silently dropped', async () => {
  const logs: unknown[][] = [];
  const bad: HubApi = { ...hub };
  bad.subscribe = () => {
    throw new Error('subscribe broke');
  };
  // its own Auth: the shared one's per-source sign-in limit is used up by earlier tests
  const auth2 = new Auth({
    notifier: { postRequest: async (r) => r.id, deleteRequest: async () => {}, notify: async () => {} },
  });
  const s2 = createServer({
    hub: bad,
    auth: auth2,
    settings: { host: '127.0.0.1', port: 0 },
    devInsecureLoopback: true,
    publicDir: dir,
    log: recordingLogger(logs),
  });
  const port = (await s2.listen()).port;
  try {
    const r = await auth2.request('127.0.0.1', 'test');
    if (!r.ok) throw new Error('sign-in refused');
    await auth2.resolve(r.requestId, { code: r.pairingCode });
    const sess = `hub_session=${auth2.status(r.requestId, r.nonce).token}`;
    await new Promise<void>((resolve) => {
      const r = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { cookie: sess } }, (res) => {
        res.on('error', () => resolve());
        res.on('close', () => resolve());
        res.resume();
      });
      r.on('error', () => resolve());
    });
    assert.ok(
      logs.some((l) => l[0] === 'request failed after headers were sent' && /subscribe broke/.test(String(l[3]))),
    );
  } finally {
    await s2.close();
  }
});

test('non-dev server without board.origin refuses to start (no Host fallback)', () => {
  assert.throws(
    () => createServer({ hub, auth, settings: { host: '0.0.0.0', port: 0, tlsCert: 'x', tlsKey: 'y' } }),
    /board\.origin is required/,
  );
});

test('SSE: sign-out and sign-out-all end the open stream at once', { timeout: 10_000 }, async () => {
  for (const out of [(s: string) => post('/auth/signout', {}, s), async () => void auth.signOutAll()]) {
    auth.ownerRecover(); // earlier tests used up the per-source hourly request cap
    const sess = await signIn();
    const res = await new Promise<http.IncomingMessage>((resolve) => {
      http.request({ host: '127.0.0.1', port: base, path: '/api/events', headers: { cookie: sess } }, resolve).end();
    });
    const ended = new Promise<void>((resolve) => {
      res.on('end', resolve);
      res.on('close', resolve);
    });
    res.resume();
    await out(sess);
    await ended; // bounded by the test timeout
  }
});

test('prefs: GET, POST validated and no-store; unknown keys, bad colours and bad widths refused', async () => {
  const session = await signIn();
  const g = await call('GET', '/api/prefs', { cookie: session });
  assert.deepEqual(g.json, { settings: null, read: {} });
  assert.equal((await call('GET', '/api/prefs')).status, 401);
  assert.equal((await post('/api/prefs', { width: 'wide' }, session, null)).status, 403, 'origin is checked');
  calls.length = 0;
  const ok = await post('/api/prefs', { width: 'wide', colors: { opus: '#ABCDEF' } }, session);
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, ['settings:{"width":"wide","colors":{"opus":"#abcdef"}}']);
  calls.length = 0;
  for (const bad of [
    { width: 'huge' },
    { width: 7 },
    { colors: { opus: 'red' } },
    { colors: { gpt: '#000000' } },
    { colors: [] },
    { extra: 1 },
    { colors: { opus: '#12345' } },
  ])
    assert.equal((await post('/api/prefs', bad, session)).status, 400, JSON.stringify(bad));
  assert.equal((await post('/api/prefs', 'x'.repeat(2 * 1024 * 1024), session)).status, 413);
  assert.deepEqual(calls, []);
});

test('read: validates thread and message, force defaults to false', async () => {
  const session = await signIn();
  calls.length = 0;
  assert.equal((await post('/api/read', { threadId: 't1', upTo: 'm1' }, session)).status, 200);
  assert.equal((await post('/api/read', { threadId: 'main', upTo: null, force: true }, session)).status, 200);
  assert.deepEqual(calls, ['read:t1:m1:false', 'read:main:null:true']);
  assert.equal((await post('/api/read', { threadId: 't1', upTo: 'gone' }, session)).status, 404);
  assert.equal((await post('/api/read', { threadId: 'nope', upTo: 'm1' }, session)).status, 404);
  assert.equal((await post('/api/read', { threadId: '../x', upTo: 'm1' }, session)).status, 400);
  assert.equal((await post('/api/read', { threadId: 't1' }, session)).status, 400);
  assert.equal((await post('/api/read', { threadId: 't1', upTo: 'a'.repeat(65) }, session)).status, 400);
  assert.equal((await post('/api/read', { threadId: 't1', upTo: 'm1', force: 'yes' }, session)).status, 400);
  // pins ride along: same session (sign-ins are rate limited)
  calls.length = 0;
  assert.equal((await post('/api/pin', { threadId: 't1', msgId: 'm1', on: true }, session)).status, 200);
  assert.equal((await post('/api/pin', { threadId: 't1', msgId: 'm1', on: false }, session)).status, 200);
  assert.deepEqual(calls, ['pin:t1:m1:true', 'pin:t1:m1:false']);
  assert.equal((await post('/api/pin', { threadId: 't1', msgId: 'gone', on: true }, session)).status, 404);
  const full = await post('/api/pin', { threadId: 't1', msgId: 'full', on: true }, session);
  assert.equal(full.status, 409);
  assert.deepEqual(full.json, { error: 'too many pins (max 50)' });
  assert.equal((await post('/api/pin', { threadId: 'nope', msgId: 'm1', on: true }, session)).status, 404);
  assert.equal((await post('/api/pin', { threadId: '../x', msgId: 'm1', on: true }, session)).status, 400);
  assert.equal((await post('/api/pin', { threadId: 't1', msgId: 'm1' }, session)).status, 400);
  assert.equal((await post('/api/pin', { threadId: 't1', msgId: 'm1', on: 'yes' }, session)).status, 400);
  assert.equal((await post('/api/pin', { threadId: 't1', msgId: 'a'.repeat(65), on: true }, session)).status, 400);
  assert.equal((await post('/api/pin', { threadId: 't1', msgId: 5, on: true }, session)).status, 400);
  // alarms: clear one
  calls.length = 0;
  assert.equal((await post('/api/alarm/clear', { threadId: 't1', id: 3 }, session)).status, 200);
  assert.deepEqual(calls, ['alarm:t1:3']);
  assert.equal((await post('/api/alarm/clear', { threadId: 't1', id: 404 }, session)).status, 404);
  assert.equal((await post('/api/alarm/clear', { threadId: 'nope', id: 3 }, session)).status, 404);
  assert.equal((await post('/api/alarm/clear', { threadId: '../x', id: 3 }, session)).status, 400);
  assert.equal((await post('/api/alarm/clear', { threadId: 't1', id: '3' }, session)).status, 400);
  assert.equal((await post('/api/alarm/clear', { threadId: 't1', id: 1.5 }, session)).status, 400);
  assert.equal((await post('/api/alarm/clear', { threadId: 't1' }, session)).status, 400);
});

test('/api/new, /api/reopen and /api/review/cancel|start: pass validated input to the hub', async () => {
  const session = await signIn();
  calls.length = 0;
  const r = await post('/api/new', { title: 'research x' }, session);
  assert.equal(r.status, 200);
  assert.equal(r.json.threadId, 't9');
  assert.deepEqual(calls, ['new:research x']);
  assert.equal((await post('/api/new', { title: '  ' }, session)).status, 400);
  assert.equal((await post('/api/new', { title: 'x'.repeat(101) }, session)).status, 400);
  assert.equal((await post('/api/new', {}, session)).status, 400);
  calls.length = 0;
  const ro = await post('/api/reopen', { threadId: 't1' }, session);
  assert.equal(ro.status, 200);
  assert.equal(ro.json.ok, true);
  assert.deepEqual(calls, ['reopen:t1']);
  assert.equal((await post('/api/reopen', { threadId: '../x' }, session)).status, 400);
  assert.equal((await post('/api/reopen', {}, session)).status, 400);
  // order: well-formed lists reach the hub (it ignores unknown ids); malformed ones are refused
  calls.length = 0;
  assert.equal((await post('/api/order', { order: ['t1', 'zz'] }, session)).status, 200);
  assert.deepEqual(calls, ['order:t1,zz']);
  for (const order of ['t1', [1], ['t1', 't1'], ['../x'], ['main'], Array.from({ length: 1001 }, (_, i) => 'a' + i)])
    assert.equal((await post('/api/order', { order }, session)).status, 400, JSON.stringify(order).slice(0, 30));
  assert.equal((await post('/api/order', {}, session)).status, 400);
  // groups: the whole list; duplicates, 'main', blank or long names and bad ids are refused
  calls.length = 0;
  const okg = { id: 'g1', name: ' Print ', members: ['t1'] };
  assert.equal((await post('/api/groups', { groups: [okg] }, session)).status, 200);
  assert.deepEqual(calls, ['groups:' + JSON.stringify([{ id: 'g1', name: 'Print', members: ['t1'] }])]);
  assert.equal((await post('/api/groups', { groups: [] }, session)).status, 200);
  for (const groups of [
    'x',
    [null],
    [{ ...okg, name: '  ' }],
    [{ ...okg, name: 'x'.repeat(41) }],
    [{ ...okg, id: '../x' }],
    [{ ...okg, members: ['main'] }],
    [{ ...okg, members: ['t1', 't1'] }],
    [okg, { ...okg, id: 'g2' }],
    [okg, okg],
    Array.from({ length: 101 }, (_, i) => ({ id: 'g' + i, name: 'n', members: [] })),
  ])
    assert.equal((await post('/api/groups', { groups }, session)).status, 400, JSON.stringify(groups).slice(0, 40));
  // rename: known thread, a name up to 100 characters
  calls.length = 0;
  assert.equal((await post('/api/rename', { threadId: 't1', name: 'new name' }, session)).status, 200);
  assert.deepEqual(calls, ['rename:t1:new name']);
  assert.equal((await post('/api/rename', { threadId: 't1', name: 'x'.repeat(101) }, session)).status, 400);
  assert.equal((await post('/api/rename', { threadId: 't1', name: '  ' }, session)).status, 400);
  assert.equal((await post('/api/rename', { threadId: 'nope', name: 'a' }, session)).status, 404);
  assert.equal((await post('/api/rename', { threadId: 'main', name: 'a' }, session)).status, 400);
  assert.equal((await post('/api/prefs', { unreadOnly: true }, session)).status, 200);
  assert.equal((await post('/api/prefs', { unreadOnly: 'yes' }, session)).status, 400);
  assert.equal((await post('/api/prefs', { imageScale: 'actual' }, session)).status, 200);
  assert.equal((await post('/api/prefs', { imageScale: 'x' }, session)).status, 400);
  calls.length = 0;
  const url = 'https://github.com/o/r.x/pull/12';
  // the hub no longer runs reviews: these routes are gone
  for (const gone of ['cancel', 'start', 'queue'])
    assert.equal((await post('/api/review/' + gone, { url }, session)).status, 404, gone);
  assert.deepEqual(calls, []);
  for (const bad of [
    'https://github.com/o/r/issues/1',
    'http://github.com/o/r/pull/1',
    url + '/files',
    url + '\n-x',
    'x',
  ])
    assert.equal((await post('/api/review/dismiss', { url: bad }, session)).status, 400, bad);
  assert.equal((await post('/api/review/dismiss', {}, session)).status, 400);
  assert.equal((await post('/api/review/dismiss', { url }, session)).json.text, 'Dismissed.');
  assert.equal((await post('/api/review/dismiss', { url: 'x' }, session)).status, 400);
  assert.deepEqual(calls.at(-1), 'dismiss:' + url);
  assert.equal((await post('/api/review/restore', { url }, session)).json.text, 'Restored.');
  assert.deepEqual(calls.at(-1), 'restore:' + url);
  // manual PR refresh: needs the session; the hub's result goes back as is
  assert.equal((await post('/api/inter-thread', { on: false })).status, 401);
  assert.equal((await post('/api/inter-thread', { on: 'x' }, session)).status, 400);
  assert.equal((await post('/api/inter-thread', { on: false }, session)).status, 200);
  assert.ok(calls.join().includes('threadmsg:false'));
  assert.equal((await post('/api/idle-prep', { on: false })).status, 401);
  assert.equal((await post('/api/idle-prep', { on: 'x' }, session)).status, 400);
  assert.equal((await post('/api/idle-prep', { on: false }, session)).status, 200);
  assert.ok(calls.join().includes('idleprep:false'));
  assert.equal((await post('/api/prs/refresh', {})).status, 401);
  const rf = await post('/api/prs/refresh', {}, session);
  assert.equal(rf.status, 200);
  assert.deepEqual(rf.json, { ok: true, throttled: false, updatedAt: 5, error: null });
  assert.equal(calls.at(-1), 'refresh');
});

test('events: prefs are sent on connect and pushed when they change', async () => {
  const session = await signIn();
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: base, path: '/api/events', headers: { cookie: session } }, resolve)
      .on('error', reject);
  });
  res.setEncoding('utf8');
  let buf = '';
  const waitFor = (re: RegExp) =>
    new Promise<void>((resolve) => {
      const check = () => re.test(buf) && resolve();
      res.on('data', (c: string) => ((buf += c), check()));
      check();
    });
  await waitFor(/event: prefs\ndata: {"settings":null,"read":{}}\n\n/);
  for (const l of listeners) l({ type: 'prefs', prefs: { settings: null, read: { t1: { id: 'm', t: 3 } } } });
  await waitFor(/event: prefs\ndata: {"settings":null,"read":{"t1":{"id":"m","t":3}}}\n\n/);
  res.destroy();
});
