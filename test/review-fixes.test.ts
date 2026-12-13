// Regression tests for the v1 review findings (C0-C5, I0-I3).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { issueDropToken } from '../src/drop/client.ts';
import { parseConfig } from '../src/drop/config.ts';
import { createDropServer } from '../src/drop/server.ts';
import { RunnerClient } from '../src/runner/client.ts';
import { DEFAULT_TRANSCRIBE } from '../src/service/media.ts';
import { ensureOwnerOnlyDir, setStoreWarn } from '../src/util/store.ts';
import { loadSettings } from '../src/config.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';
import crypto from 'node:crypto';

const ORIGIN = 'https://board.example';
const secret = Buffer.from('s'.repeat(32));
const sha = (b: string): string => crypto.createHash('sha256').update(b).digest('hex');
const ids = {
  applicationId: '1'.repeat(17),
  guildId: '2'.repeat(17),
  mainChannelId: '3'.repeat(17),
  userId: '4'.repeat(17),
};

function withDir(cfg: object, f: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rf-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
    f(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('C0: default fileRoots is only the dedicated out folder', () => {
  withDir(ids, (dir) => {
    const s = loadSettings(dir, { LOCALAPPDATA: 'C:\\L', XDG_STATE_HOME: '/st' });
    assert.deepEqual(s.fileRoots, [path.join(s.stateDir, 'out')]);
    assert.ok(!s.fileRoots.includes(os.tmpdir()) && !s.fileRoots.includes(s.sourceRoot));
  });
});

test('C3: plain http runner url only on loopback (config and client)', () => {
  for (const url of ['http://127.0.0.1:1', 'http://localhost:1', 'http://[::1]:1', 'https://runner.example:1'])
    withDir({ ...ids, runner: { url } }, (dir) => assert.equal(loadSettings(dir, {}).runner.url, url));
  withDir({ ...ids, runner: { url: 'http://runner.example:1' } }, (dir) =>
    assert.throws(() => loadSettings(dir, {}), /runner\.url.*https/),
  );
  assert.throws(() => new RunnerClient({ url: 'http://runner.example:1', token: 'x' }), /https/);
  assert.doesNotThrow(() => new RunnerClient({ url: 'https://runner.example:1', token: 'x' }));
  assert.doesNotThrow(() => new RunnerClient({ url: 'http://[::1]:1', token: 'x' }));
});

test('I3: DEFAULT_TRANSCRIBE has no control characters', () => {
  assert.ok(DEFAULT_TRANSCRIBE.every((a) => !/[\u0000-\u001f]/.test(a)));
  assert.ok(DEFAULT_TRANSCRIBE.includes('C:/Users/thele/source/_claude/tools/transcribe.ps1'));
});

test('C5: skipped owner-only step warns', { skip: process.platform !== 'win32' }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const saved = { skip: process.env['HUB_SKIP_ACL'], user: process.env['USERNAME'] };
  const msgs: unknown[][] = [];
  try {
    delete process.env['HUB_SKIP_ACL'];
    delete process.env['USERNAME'];
    setStoreWarn((...a) => msgs.push(a));
    ensureOwnerOnlyDir(path.join(d, 'x'));
    assert.match(String(msgs[0]?.[0]), /USERNAME/);
  } finally {
    setStoreWarn(console.error);
    process.env['HUB_SKIP_ACL'] = saved.skip ?? '1';
    if (saved.user !== undefined) process.env['USERNAME'] = saved.user;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---- drop server ----
async function dropServer(
  root: string,
  o: Partial<Parameters<typeof createDropServer>[0]> = {},
): Promise<{ s: http.Server; base: string; close: () => Promise<void> }> {
  const s = createDropServer({
    config: parseConfig({ root, secretFile: 's', devInsecureLoopback: true, port: 0, allowedOrigins: [ORIGIN] }),
    secret,
    now: () => 1_000_000,
    statfs: async () => ({ bsize: 1, blocks: 1_000_000, bavail: 900_000 }),
    ...o,
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return {
    s,
    base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
    close: async () => {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    },
  };
}
const tokenFor = (base: string, body: string, op: 'upload' | 'put' = 'put'): string =>
  issueDropToken({
    secret,
    url: base,
    op,
    thread: '111',
    folder: 'F',
    file: { name: 'log.txt', size: body.length, sha256: sha(body) },
    now: 1_000_000,
  }).token;
const put = (base: string, token: string, body: string): Promise<Response> =>
  fetch(`${base}/put`, { method: 'POST', body, headers: { Authorization: `Bearer ${token}` } });
const mkRoot = (): string => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-drop-'));
  fs.mkdirSync(path.join(r, 'in'));
  fs.mkdirSync(path.join(r, 'out'));
  return r;
};

test('C1: a consumed token stays consumed after a restart', async () => {
  const root = mkRoot();
  const usedFile = path.join(root, 'used.json');
  try {
    const a = await dropServer(root, { usedFile });
    const t = tokenFor(a.base, 'x');
    assert.equal((await put(a.base, t, 'x')).status, 200);
    await a.close();
    const b = await dropServer(root, { usedFile });
    assert.equal((await put(b.base, t, 'x')).status, 401);
    await b.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('C2: an existing name is never overwritten', async () => {
  const root = mkRoot();
  try {
    const a = await dropServer(root);
    const dir = path.join(root, 'out', 'F');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'log.txt'), 'original');
    const r = await put(a.base, tokenFor(a.base, 'new'), 'new');
    assert.equal(r.status, 200);
    assert.equal(fs.readFileSync(path.join(dir, 'log.txt'), 'utf8'), 'original');
    assert.notEqual(((await r.json()) as { name: string }).name, 'log.txt');
    assert.deepEqual(
      fs.readdirSync(dir).filter((n) => n.endsWith('.part')),
      [],
    );
    await a.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('I0/I1: an unexpected failure is a 500 and is logged with its cause', async () => {
  const root = mkRoot();
  const logs: unknown[][] = [];
  try {
    const a = await dropServer(root, {
      statfs: async () => {
        throw new Error('EIO boom');
      },
      log: (...x) => logs.push(x),
    });
    const r = await put(a.base, tokenFor(a.base, 'x'), 'x');
    assert.equal(r.status, 500);
    assert.deepEqual(await r.json(), { error: 'internal error' });
    assert.match(String(logs[0]!.at(-1)), /EIO boom/);
    await a.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- hub ----
const say = (h: Harness, threadId: string, text: string) => h.hub.incoming({ threadId, text, origin: 'discord' });
const txt = (r: { kind: string; text?: string }): string => (r.kind === 'text' ? r.text! : `<${r.kind}>`);

test('C4: !resume keeps paused and held when delivery fails', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  const id = await h.thread();
  await say(h, id, '!pause');
  await say(h, id, 'one');
  h.runner.failNext('send', 500);
  assert.match(txt(await say(h, id, '!resume')), /Resume failed, still paused with 1 held message/);
  assert.match(txt(await say(h, id, '!peek')), /one/);
  assert.match(txt(await say(h, id, '!resume')), /Resumed, sent 1 message/);
});

test('I2: a failed send does not record the new rules fingerprint', async (t) => {
  const h = makeHub();
  t.after(h.cleanup);
  await h.hub.start();
  const id = await h.thread();
  await say(h, id, 'go');
  await h.runner.stop(id);
  await h.settle();
  fs.writeFileSync(
    path.join(h.settings.sourceRoot, '_claude', 'templates', 'SESSION-BOOT.md'),
    'BOOT RULE ONE: changed.\nRULE THREE: x',
  );
  h.runner.failNext('send', 500);
  await say(h, id, 'wake').catch(() => {});
  await say(h, id, 'again');
  assert.match(h.runner.sent.at(-1)!.text, /RULE THREE/);
});
