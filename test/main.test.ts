import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseArgs, start } from '../src/main.ts';
import { FakeRunner } from '../testkit/fake-runner.ts';
import { startDev } from '../testkit/dev-main.ts';
import { NullChat } from '../testkit/null-chat.ts';

test('parseArgs: flags, values, defaults', () => {
  assert.deepEqual(parseArgs([]), { devInsecureLoopback: false });
  assert.deepEqual(parseArgs(['--dev-insecure-loopback', '--config-dir', 'x', '--port', '0']), {
    devInsecureLoopback: true,
    configDir: 'x',
    port: 0,
  });
});

test('parseArgs rejects unknown flags, missing and bad values', () => {
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  assert.throws(() => parseArgs(['--fake-runner']), /unknown argument/); // dev wiring lives in testkit/dev-main.ts
  assert.throws(() => parseArgs(['--port']), /needs a value/);
  assert.throws(() => parseArgs(['--port', '--config-dir']), /needs a value/);
  assert.throws(() => parseArgs(['--port', '70000']), /--port/);
  assert.throws(() => parseArgs(['--port', 'abc']), /--port/);
  assert.throws(() => parseArgs(['--config-dir']), /needs a value/);
});

test('NullChat numbers threads and never throws', async () => {
  const c = new NullChat();
  assert.equal(await c.createThread('a'), 'dev-1');
  assert.equal(await c.createThread('b'), 'dev-2');
  await c.say('main', { text: 'x' });
  await c.postRequest({ id: 'r' });
  c.typing();
});

const get = (port: number, p: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on('error', reject);
  });

test('without TLS and without the dev flag start() refuses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-main-'));
  try {
    await assert.rejects(
      start(
        { devInsecureLoopback: false, configDir: dir, port: 0 },
        { runner: new FakeRunner(), chat: new NullChat() },
      ),
      /HTTPS is required/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dev mode with fake runner: starts, serves /healthz and /, stops cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-main-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ stateDir: path.join(dir, 'state') }));
  const svc = await startDev(['--config-dir', dir, '--port', '0']);
  try {
    assert.equal(svc.address.host, '127.0.0.1');
    assert.ok(svc.address.port > 0);
    const h = await get(svc.address.port, '/healthz');
    assert.equal(h.status, 200);
    assert.deepEqual(JSON.parse(h.body), { ok: true });
    const root = await get(svc.address.port, '/');
    assert.equal(root.status, 200);
    assert.match(root.body, /<html/i);
  } finally {
    await svc.stop();
    await svc.stop(); // idempotent
    fs.rmSync(dir, { recursive: true, force: true });
  }
  await assert.rejects(get(svc.address.port, '/healthz'));
});

test('makePrFeed wires remembered announcements and the late-bound merge signal', async () => {
  const { makePrFeed } = await import('../src/main.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-main-'));
  try {
    fs.writeFileSync(path.join(dir, 'hub.json'), JSON.stringify({ version: 1, announcedPrs: ['o/r#1@abc'] }));
    const settings = { githubUser: 'u', agentUser: 'a', stateDir: dir } as Parameters<typeof makePrFeed>[0];
    const got: number[] = [];
    let hub: { onApprovedGreen(p: { number: number }): void } | null = null;
    const feed = makePrFeed(
      settings,
      () => hub as never,
      async () => [],
    );
    assert.deepEqual(feed.announced(), ['o/r#1@abc']);
    const o = (feed as unknown as { o: { onApprovedGreen(p: { number: number }): void } }).o;
    o.onApprovedGreen({ number: 1 }); // hub not built yet: ignored
    hub = { onApprovedGreen: (p) => void got.push(p.number) };
    o.onApprovedGreen({ number: 2 });
    assert.deepEqual(got, [2]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('start() cleans up the hub when a later step fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-main-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ stateDir: path.join(dir, 'state') }));
  const blocker = http.createServer();
  await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
  const port = (blocker.address() as { port: number }).port;
  let sig: AbortSignal | undefined;
  const runner = new FakeRunner();
  const orig = runner.events.bind(runner);
  runner.events = (since, onEvent, signal, onOpen) => {
    sig = signal;
    return orig(since, onEvent, signal, onOpen);
  };
  try {
    await assert.rejects(
      start({ devInsecureLoopback: true, configDir: dir, port }, { runner, chat: new NullChat() }),
      /EADDRINUSE/,
    );
    assert.ok(sig, 'hub stream was opened');
    assert.equal(sig.aborted, true, 'hub was stopped');
  } finally {
    await new Promise((r) => blocker.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
