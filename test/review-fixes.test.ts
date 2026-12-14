// Regression tests for the v1 review findings (C0-C5, I0-I3).
import { recordingLogger } from '../testkit/recording-logger.ts';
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
import { DEFAULT_TRANSCRIBE, transcribeDefault } from '../src/service/media.ts';
import { HubStore, StateVersionError, loadAnnounced } from '../src/service/state.ts';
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
  // no machine path baked in: the script sits under the configured source root
  assert.ok(transcribeDefault('C:\\src').includes('C:/src/_claude/tools/transcribe.ps1'));
});

test('C5: owner-only step no longer needs USERNAME (os.userInfo)', { skip: process.platform !== 'win32' }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const saved = { skip: process.env['HUB_SKIP_ACL'], user: process.env['USERNAME'] };
  const msgs: unknown[][] = [];
  try {
    delete process.env['HUB_SKIP_ACL'];
    delete process.env['USERNAME'];
    setStoreWarn((...a) => msgs.push(a));
    ensureOwnerOnlyDir(path.join(d, 'x'));
    assert.deepEqual(msgs, []);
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
      log: recordingLogger(logs),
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

// ---------- second review round ----------
const sayAs = (h: Harness, threadId: string, text: string, origin: 'web' | 'discord') =>
  h.hub.incoming({ threadId, text, origin });
const started = async (t: { after(f: () => unknown): void }, o?: Parameters<typeof makeHub>[0]) => {
  const h = makeHub(o);
  t.after(h.cleanup);
  await h.hub.start();
  return h;
};
const final = async (h: Harness, key: string, text: string) => {
  h.runner.emit({ type: 'assistant.text', key, text, final: true });
  await h.settle();
};
const bootFile = (h: Harness) => path.join(h.settings.sourceRoot, '_claude', 'templates', 'SESSION-BOOT.md');

test('C0: the board cannot send signin or signout-all; the others still work', async (t) => {
  const h = await started(t);
  for (const c of ['!signin', '!signout-all']) {
    const web = (await sayAs(h, 'main', c, 'web')) as { text: string };
    assert.match(web.text, /cannot be sent from the board.*Discord/);
    const dc = (await sayAs(h, 'main', c, 'discord')) as { text: string };
    assert.match(dc.text, /not configured/);
  }
  assert.match(((await sayAs(h, 'main', '!help', 'web')) as { text: string }).text, /!new/);
});

test('C1: a hub.json from a newer version is refused, kept and never rewritten', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ver-'));
  try {
    const file = path.join(dir, 'hub.json');
    const body = JSON.stringify({ version: 2, threads: {}, shiny: true });
    fs.writeFileSync(file, body);
    const store = new HubStore({ dir });
    assert.throws(
      () => store.load(),
      (e) => e instanceof StateVersionError && /version 2/.test(e.message),
    );
    store.save();
    store.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), body);
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('hub.json.newer-')));
    assert.deepEqual(loadAnnounced(dir), []);
    fs.writeFileSync(file, JSON.stringify({ version: 1, announcedPrs: ['k'] }));
    new HubStore({ dir }).load();
    assert.deepEqual(loadAnnounced(dir), ['k']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('I0: a failing rules send posts nothing, repeats nothing, and notifies once on success', async (t) => {
  const h = await started(t);
  const id = await h.thread('live');
  await sayAs(h, id, 'go', 'discord');
  await h.settle();
  const said = h.chat.said.length;
  fs.writeFileSync(bootFile(h), 'BOOT RULE ONE: be brief.\nNEW RULE TWO: always test.');
  h.runner.failNext('send', 500);
  h.runner.failNext('send', 500);
  await h.hub.checkRules(true);
  await h.hub.checkRules(true);
  assert.equal(h.chat.said.length, said, 'no Discord note while delivery fails');
  assert.ok(!h.hub.history(id).some((m) => m.role === 'inject'), 'no board entry while delivery fails');
  await h.hub.checkRules(true);
  assert.equal(h.chat.said.slice(said).filter((s) => /rules changed/.test(s.text)).length, 1);
  assert.equal(h.hub.history(id).filter((m) => m.role === 'inject').length, 1);
});

test('I1: a scheduled item that fails to reach the session posts its note once, on success', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  await sayAs(h, id, '!in 1m check the build', 'discord');
  h.runner.failNext('send', 500);
  const said = h.chat.said.length;
  h.clock.advance(61_000);
  await h.settle();
  assert.equal(h.chat.said.length, said, 'nothing posted after the failed try');
  assert.ok(!h.hub.history(id).some((m) => m.role === 'inject'));
  h.clock.advance(30_000);
  await h.settle();
  assert.equal(h.chat.said.slice(said).filter((s) => /check the build/.test(s.text)).length, 1);
  assert.equal(h.hub.history(id).filter((m) => m.role === 'inject').length, 1);
});

test('I2: a failed merge instruction mentions the user and lets the next poll signal again', async (t) => {
  const forgotten: string[] = [];
  const feed = {
    cards: () => [],
    lastError: null,
    announced: () => [],
    poll: async () => {},
    forget: (k: string) => void forgotten.push(k),
  };
  const h = await started(t, {
    hub: {
      prFeed: feed as never,
      deps: { checkout: async () => ({ ok: true, path: '/co', sha: 'a'.repeat(40), base: 'main' }) },
    },
  });
  const id = await h.thread('author');
  h.runner.emit({ type: 'assistant.text', key: id, text: 'Opened https://github.com/o/r/pull/5', final: true });
  await h.settle();
  const said = h.chat.said.length;
  h.runner.failNext('send', 500);
  h.hub.onApprovedGreen({
    repo: 'o/r',
    number: 5,
    author: 'agent',
    url: 'https://github.com/o/r/pull/5',
    headSha: 'abc',
  } as never);
  await h.settle();
  assert.deepEqual(forgotten, ['o/r#5@abc']);
  const note = h.chat.said.slice(said);
  assert.equal(note.length, 1);
  assert.equal(note[0]!.mention, true);
  assert.match(note[0]!.text, /Merge it yourself/);
  assert.ok(!note.some((s) => /asked this session to merge/.test(s.text)));
});

test('I3: the board attaches by handle only; a raw path is refused', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const saved = await h.hub.saveUpload(id, 'a.txt', new TextEncoder().encode('data'));
  assert.ok(!('path' in saved) && saved.handle.length >= 32);
  const sent = h.runner.sent.length;
  const raw = (await h.hub.incoming({ threadId: id, text: 'x', origin: 'web', attachments: ['/etc/passwd'] })) as {
    text: string;
  };
  assert.match(raw.text, /Unknown attachment/);
  assert.equal(h.runner.sent.length, sent);
  await h.hub.incoming({ threadId: id, text: 'x', origin: 'web', attachments: [saved.handle] });
  const att = h.runner.sent.at(-1)!.attachments!;
  assert.equal(att.length, 1);
  assert.ok(att[0]!.startsWith(h.settings.quarantineRoot) && att[0]!.endsWith('a.txt'), att[0]);
  // Discord attachments are saved by the adapter and stay paths
  await h.hub.incoming({ threadId: id, text: 'y', origin: 'discord', attachments: ['/a/b.txt'] });
  assert.deepEqual(h.runner.sent.at(-1)!.attachments, ['/a/b.txt']);
});

test('drop config rejects non-positive or non-finite rate and ttl values', () => {
  const base = { root: 'r', secretFile: 's', devInsecureLoopback: true, port: 0, allowedOrigins: [ORIGIN] };
  for (const bad of [
    { uploadRate: { max: 0 } },
    { uploadRate: { max: 1.5 } },
    { uploadRate: { windowMs: -1 } },
    { uploadRate: { windowMs: Infinity } },
    { sessionTtlMs: 0 },
    { sessionTtlMs: NaN },
    { sessionTtlMs: '5' },
  ])
    assert.throws(() => parseConfig({ ...base, ...bad }), /drop config: /);
  assert.equal(parseConfig({ ...base, sessionTtlMs: 5 }).sessionTtlMs, 5);
});

test('C0: an approved PR by another author gets no merge instruction; a later thread cannot take over the origin', async (t) => {
  const h = await started(t);
  const a = await h.thread('a');
  const b = await h.thread('b');
  await final(h, a, 'Opened https://github.com/o/r/pull/5');
  await final(h, b, 'see https://github.com/o/r/pull/5');
  const sent = h.runner.sent.length;
  h.hub.onApprovedGreen({
    repo: 'o/r',
    number: 5,
    author: 'someone',
    url: 'https://github.com/o/r/pull/5',
    headSha: 'abc',
  } as never);
  await h.settle();
  assert.equal(h.runner.sent.length, sent);
  assert.match(h.chat.said.at(-1)!.text, /not authored by agent/);
  assert.equal(h.chat.said.at(-1)!.target, 'main');
  h.hub.onApprovedGreen({
    repo: 'o/r',
    number: 5,
    author: 'Agent',
    url: 'https://github.com/o/r/pull/5',
    headSha: 'abc',
  } as never);
  await h.settle();
  assert.equal(h.runner.sent.at(-1)!.key, a, 'the first thread keeps the origin');
});

test('I1: handles are single-use but keep the file; evicted handles delete theirs; old upload dirs go at start', async (t) => {
  const h = await started(t);
  const id = await h.thread();
  const up = await h.hub.saveUpload(id, 'a.txt', new TextEncoder().encode('data'));
  await h.hub.incoming({ threadId: id, text: 'x', origin: 'web', attachments: [up.handle] });
  const p = h.runner.sent.at(-1)!.attachments![0]!;
  assert.ok(fs.existsSync(p), 'file kept after consume');
  const again = (await h.hub.incoming({ threadId: id, text: 'y', origin: 'web', attachments: [up.handle] })) as {
    text: string;
  };
  assert.match(again.text, /Unknown attachment/);
  // eviction: the first unused handle's file is deleted once the map overflows
  await h.hub.saveUpload(id, 'first.txt', new TextEncoder().encode('1'));
  const firstPath = path.join(h.settings.quarantineRoot, `hub-upload-${id}`);
  for (let i = 0; i < 2000; i++) await h.hub.saveUpload(id, `f${i}.txt`, new Uint8Array(1));
  assert.ok(!fs.existsSync(path.join(firstPath, 'first.txt')), 'evicted file removed');
  // start-up cleanup
  const root = h.settings.quarantineRoot;
  const oldDir = path.join(root, 'hub-upload-old');
  const newDir = path.join(root, 'hub-upload-new');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  const old = new Date(Date.now() - 31 * 24 * 3600_000);
  fs.utimesSync(oldDir, old, old);
  const h2 = makeHub({ settings: { quarantineRoot: root } });
  t.after(h2.cleanup);
  await h2.hub.start();
  assert.ok(!fs.existsSync(oldDir));
  assert.ok(fs.existsSync(newDir));
});

test('quarantine cleanup prunes old hub-* directories only (not files, not other names)', async (t) => {
  const h = makeHub({});
  t.after(h.cleanup);
  const root = h.settings.quarantineRoot;
  fs.mkdirSync(root, { recursive: true });
  const old = new Date(Date.now() - 31 * 24 * 3600_000);
  const mk = (n: string, dir: boolean): string => {
    const p = path.join(root, n);
    if (dir) fs.mkdirSync(p);
    else fs.writeFileSync(p, 'x');
    fs.utimesSync(p, old, old);
    return p;
  };
  const att = mk('hub-1234567890', true);
  const file = mk('hub-file', false);
  const other = mk('other-dir', true);
  await h.hub.start();
  assert.ok(!fs.existsSync(att));
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(other));
});
