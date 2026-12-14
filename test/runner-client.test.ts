import { recordingLogger } from '../testkit/recording-logger.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { RunnerClient, defaultTokenFile, sseParser } from '../src/runner/client.ts';
import { RunnerError } from '../src/service/types.ts';
import type { RunnerEvent } from '../src/service/types.ts';

const TOKEN = 'tok-' + 'x'.repeat(39);
interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}
let seen: Seen[] = [];
let sseChunks: string[] = [];
let sseStatus = 200;
let sseHold = false;
let sseKill = false;
let hang = false;
let server: http.Server;
let url: string;

before(async () => {
  server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const text = Buffer.concat(parts).toString();
      seen.push({
        method: req.method!,
        url: req.url!,
        auth: req.headers.authorization,
        body: text ? JSON.parse(text) : undefined,
      });
      const json = (st: number, o: unknown) => {
        res.writeHead(st, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      const p = req.url!.split('?')[0]!;
      if (p === '/v1/health') return json(200, { ok: true });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { error: 'unauthorized' });
      if (hang) return;
      if (p === '/v1/events') {
        if (sseStatus !== 200) return json(sseStatus, { error: 'too old' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const c of sseChunks) res.write(c);
        if (sseKill) return setTimeout(() => res.destroy(), 20);
        if (!sseHold) res.end();
        return;
      }
      if (p === '/v1/sessions' && req.method === 'GET') return json(200, [{ key: 'a' }]);
      if (p === '/v1/sessions/missing' || p === '/v1/sessions/missing/answer')
        return json(p.endsWith('answer') ? 409 : 404, { error: 'nope' });
      if (p === '/v1/sessions/k1' && req.method === 'PUT') return json(201, { key: 'k1', model: 'sonnet' });
      if (req.method === 'DELETE') {
        res.writeHead(204);
        return res.end();
      }
      if (p.endsWith('/messages')) return json(202, { queued: 0 });
      res.writeHead(202);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const client = (o: Partial<ConstructorParameters<typeof RunnerClient>[0]> = {}) =>
  new RunnerClient({ url, token: TOKEN, ...o });

test('a failed health probe logs its error, once a minute per distinct failure', async () => {
  const logs: unknown[][] = [];
  const c = new RunnerClient({ url: 'http://127.0.0.1:1', token: 'x', log: recordingLogger(logs) });
  assert.equal(await c.health(), false);
  assert.equal(await c.health(), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]![0], 'health probe failed');
  assert.match(String(logs[0]![1]), /ECONNREFUSED|Error/);
  assert.ok(!JSON.stringify(logs).includes('x"'), 'no token in the log');
});

test('health needs no token and is false when unreachable', async () => {
  seen = [];
  assert.equal(await new RunnerClient({ url, token: 'x' }).health(), true);
  assert.equal(seen[0]!.auth, undefined);
  assert.equal(await new RunnerClient({ url: 'http://127.0.0.1:1', token: 'x' }).health(), false);
});

test('every command: method, path, body, bearer', async () => {
  seen = [];
  const c = client();
  assert.deepEqual(await c.listSessions(), [{ key: 'a' }]);
  assert.deepEqual(await c.putSession('k1', { model: 'sonnet', cwd: '/x' }), { key: 'k1', model: 'sonnet' });
  await c.send('k1', 'hi', ['/a']);
  await c.answer('k1', 'r1', { q: 'a' });
  await c.interrupt('k1');
  await c.stop('k1');
  await c.remove('k1');
  const got = seen.map((s) => `${s.method} ${s.url}`);
  assert.deepEqual(got, [
    'GET /v1/sessions',
    'PUT /v1/sessions/k1',
    'POST /v1/sessions/k1/messages',
    'POST /v1/sessions/k1/answer',
    'POST /v1/sessions/k1/interrupt',
    'POST /v1/sessions/k1/stop',
    'DELETE /v1/sessions/k1',
  ]);
  assert.ok(seen.every((s) => s.auth === `Bearer ${TOKEN}`));
  assert.deepEqual(seen[1]!.body, { model: 'sonnet', cwd: '/x' });
  assert.deepEqual(seen[2]!.body, { text: 'hi', attachments: ['/a'] });
  assert.deepEqual(seen[3]!.body, { requestId: 'r1', answers: { q: 'a' } });
});

test('errors become RunnerError(status, message)', async () => {
  const bad = await client({ token: 'wrong' })
    .listSessions()
    .catch((e: unknown) => e);
  assert.ok(bad instanceof RunnerError);
  assert.equal(bad.status, 401);
  assert.equal(bad.message, 'unauthorized');
  await assert.rejects(
    client().answer('missing', 'r', {}),
    (e: RunnerError) => e.status === 409 && e.message === 'nope',
  );
  await assert.rejects(client().remove('missing'), (e: RunnerError) => e.status === 404);
});

test('session keys are url-encoded', async () => {
  seen = [];
  await client().stop('a/b c');
  assert.equal(seen[0]!.url, '/v1/sessions/a%2Fb%20c/stop');
});

test('a hung server times out as RunnerError(0)', async () => {
  hang = true;
  try {
    await assert.rejects(
      client({ timeoutMs: 80 }).listSessions(),
      (e: RunnerError) => e instanceof RunnerError && e.status === 0 && /timed out/.test(e.message),
    );
    await assert.rejects(
      client({ timeoutMs: 80 }).events(undefined, () => {}, new AbortController().signal),
      /timed out/,
    );
  } finally {
    hang = false;
  }
});

test('token is read from the token file, trimmed, and a missing file is a RunnerError', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rc-'));
  try {
    const f = path.join(dir, 'token');
    await assert.rejects(
      new RunnerClient({ url, tokenFile: f }).listSessions(),
      (e: RunnerError) => /token file/.test(e.message) && !e.message.includes(TOKEN),
    );
    fs.writeFileSync(f, TOKEN + '\r\n');
    assert.equal((await new RunnerClient({ url, tokenFile: f }).listSessions()).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('defaultTokenFile per platform', () => {
  assert.equal(defaultTokenFile({ APPDATA: 'C:\\A' }, 'win32', 'C:\\h'), 'C:\\A\\discord-agent-runner\\token');
  assert.equal(defaultTokenFile({}, 'linux', '/home/u'), '/home/u/.config/discord-agent-runner/token');
});

test('sseParser: ids, multi-line data, comments, CRLF, any chunk boundary', () => {
  const text = ': ping\r\nid: 1\r\ndata: {"a":\r\ndata: 1}\r\n\r\nid: 2\ndata: x\n\n:c\n\n';
  for (let step = 1; step <= text.length; step++) {
    const out: [string, string | undefined][] = [];
    const feed = sseParser((d, id) => out.push([d, id]));
    for (let i = 0; i < text.length; i += step) feed(text.slice(i, i + step));
    assert.deepEqual(
      out,
      [
        ['{"a":\n1}', '1'],
        ['x', '2'],
      ],
      `step ${step}`,
    );
  }
});

const ev = (seq: number) => ({ seq, t: 'now', key: 'k', type: 'message.accepted' });

test('events: parses split chunks, skips pings and bad JSON, resolves at end', async () => {
  const a = `id: 1\ndata: ${JSON.stringify(ev(1))}\n\n`;
  const b = `: ping\n\ndata: not json\n\nid: 2\ndata: ${JSON.stringify(ev(2))}\n\n`;
  sseChunks = [a.slice(0, 7), a.slice(7), b.slice(0, 30), b.slice(30)];
  seen = [];
  const got: RunnerEvent[] = [];
  await client().events(5, (e) => got.push(e), new AbortController().signal);
  assert.deepEqual(
    got.map((e) => e.seq),
    [1, 2],
  );
  assert.equal(seen[0]!.url, '/v1/events?since=5');
});

test('events: 410 rejects RunnerError(410); no since means no query', async () => {
  sseStatus = 410;
  try {
    await assert.rejects(
      client().events(1, () => {}, new AbortController().signal),
      (e: RunnerError) => e.status === 410,
    );
  } finally {
    sseStatus = 200;
  }
  seen = [];
  sseChunks = [];
  await client().events(undefined, () => {}, new AbortController().signal);
  assert.equal(seen[0]!.url, '/v1/events');
});

test('events: abort ends an open stream; an already aborted signal does not connect', async () => {
  sseChunks = [`data: ${JSON.stringify(ev(1))}\n\n`];
  sseHold = true;
  try {
    const ac = new AbortController();
    const got: RunnerEvent[] = [];
    await client().events(
      undefined,
      (e) => {
        got.push(e);
        ac.abort();
      },
      ac.signal,
    );
    assert.equal(got.length, 1);
    seen = [];
    await client().events(undefined, () => {}, ac.signal);
    assert.equal(seen.length, 0);
  } finally {
    sseHold = false;
  }
});

test('events: a silent stream is dropped after the idle time and resolves', async () => {
  sseChunks = [': hello\n\n'];
  sseHold = true;
  try {
    await client({ sseIdleMs: 80 }).events(undefined, () => {}, new AbortController().signal);
  } finally {
    sseHold = false;
  }
});

test('events: 401 rejects', async () => {
  await assert.rejects(
    client({ token: 'bad' }).events(undefined, () => {}, new AbortController().signal),
    (e: RunnerError) => e.status === 401,
  );
});

test('events: invalid events are skipped; a throwing handler destroys the stream with its error', async () => {
  sseChunks = [
    'data: null\n\n',
    'data: {"seq":"1","type":"x"}\n\n',
    'data: {"seq":2}\n\n',
    `data: ${JSON.stringify(ev(3))}\n\n`,
  ];
  const got: number[] = [];
  await client().events(undefined, (e) => void got.push(e.seq), new AbortController().signal);
  assert.deepEqual(got, [3]);
  sseChunks = [`data: ${JSON.stringify(ev(1))}\n\n`];
  sseHold = true;
  try {
    await assert.rejects(
      client().events(
        undefined,
        () => {
          throw new Error('boom');
        },
        new AbortController().signal,
      ),
      /boom/,
    );
  } finally {
    sseHold = false;
  }
});

test('events: a broken stream rejects and is logged, not a silent clean end', async () => {
  sseChunks = [
    `data: ${JSON.stringify(ev(1))}

`,
  ];
  sseKill = true;
  const logs: unknown[][] = [];
  try {
    await assert.rejects(
      client({ log: recordingLogger(logs) }).events(undefined, () => {}, new AbortController().signal),
      (e: RunnerError) => e instanceof RunnerError && /event stream error/.test(e.message),
    );
    assert.equal(logs[0]![0], 'events stream error');
    assert.ok(!JSON.stringify(logs).includes(TOKEN));
  } finally {
    sseKill = false;
  }
});

test('sseParser: oversize line or event throws', () => {
  assert.throws(() => sseParser(() => {})('x'.repeat(4 * 1024 * 1024 + 1)));
  const feed = sseParser(() => {});
  const big = `data: ${'y'.repeat(1024 * 1024)}\n`;
  assert.throws(() => {
    for (let i = 0; i < 5; i++) feed(big);
  });
});

test('sseParser: the size cap is per event, not cumulative', () => {
  const out: string[] = [];
  const feed = sseParser((d) => out.push(d));
  const ev = `data: ${'z'.repeat(1000)}\n\n`;
  for (let i = 0; i < 5000; i++) feed(ev); // 5 MB total, over SSE_MAX
  assert.equal(out.length, 5000);
  assert.throws(() => {
    for (let i = 0; i < 5; i++) feed(`data: ${'y'.repeat(1024 * 1024)}\n`);
  });
});

test('a 401 drops a token read from the file, so the next request re-reads it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-rc-'));
  try {
    const f = path.join(dir, 'token');
    fs.writeFileSync(f, 'stale');
    const c = new RunnerClient({ url, tokenFile: f });
    await assert.rejects(c.listSessions(), (e: RunnerError) => e.status === 401);
    fs.writeFileSync(f, TOKEN); // rotated
    assert.equal((await c.listSessions()).length, 1);
    // a literal token is never dropped
    const lit = client({ token: 'bad' });
    await assert.rejects(lit.listSessions(), (e: RunnerError) => e.status === 401);
    await assert.rejects(lit.listSessions(), (e: RunnerError) => e.status === 401);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('events: a throwing onOpen ends the stream with its error', async () => {
  sseChunks = [': hello\n\n'];
  sseHold = true;
  try {
    await assert.rejects(
      client().events(
        undefined,
        () => {},
        new AbortController().signal,
        () => {
          throw new Error('open boom');
        },
      ),
      /open boom/,
    );
  } finally {
    sseHold = false;
  }
});

test('events: ending the stream on purpose logs no stream error', async () => {
  sseChunks = [`data: ${JSON.stringify(ev(1))}\n\n`];
  sseHold = true;
  const logs: unknown[][] = [];
  const ac = new AbortController();
  try {
    await client({ log: recordingLogger(logs) }).events(undefined, () => ac.abort(), ac.signal);
    await new Promise((r) => setTimeout(r, 50)); // let a late socket error surface
    assert.equal(logs.filter((l) => l[0] === 'events stream error').length, 0);
  } finally {
    sseHold = false;
  }
});
