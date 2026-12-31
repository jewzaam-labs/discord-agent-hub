import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { recordingLogger } from '../testkit/recording-logger.ts';
import type { HubApi } from '../src/service/types.ts';
import { makeHubTools } from '../src/web/hubtools.ts';
import { createServer } from '../src/web/server.ts';

const run = promisify(execFile);
const TOKEN = 't'.repeat(40);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubtools-'));
const logs: unknown[][] = [];
let base = '';
let boardBase = '';
let close = async () => {};
const hubEnv = () => ({
  PATH: process.env.PATH,
  HUB_URL: base,
  HUB_TOKEN: TOKEN,
  HUB_THREAD_ID: 't1',
  HUB_STATE_DIR: dir,
});
const script = (name: string, args: string[], env = hubEnv()) =>
  run(process.execPath, [path.resolve('scripts', name), ...args], { env, timeout: 20_000 }).catch((e) => e);
const injected = () =>
  fs
    .readdirSync(path.join(dir, 'inject'))
    .filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(fs.readFileSync(path.join(dir, 'inject', n), 'utf8')));

before(async () => {
  fs.mkdirSync(path.join(dir, 'inject'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'schedules'));
  fs.writeFileSync(path.join(dir, 'inject-ready'), 'x');
  fs.writeFileSync(path.join(dir, 'threads.json'), JSON.stringify([{ id: 't2', name: 'other' }]));
  fs.writeFileSync(
    path.join(dir, 'hub.json'),
    JSON.stringify({
      todos: {
        items: [
          { id: 1, threadId: 't1', text: 'a', agent: true },
          { id: 2, threadId: 't2', text: 'b', agent: true },
        ],
      },
      prOrigin: { 'o/r#1': 't1' },
      prEnd: { 'o/r#1': 'silent' },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'schedules', 't1.json'),
    JSON.stringify([{ id: 3, at: 'x', origin: 'agent', text: 'z' }]),
  );
  const web = createServer({
    hub: {} as HubApi,
    settings: { host: '127.0.0.1', port: 0, hubToolsPort: 0 },
    devInsecureLoopback: true,
    log: recordingLogger(logs),
    hubTools: makeHubTools({ stateDir: dir, token: TOKEN }),
  });
  const a = await web.listen();
  boardBase = `http://127.0.0.1:${a.port}`;
  base = `http://127.0.0.1:${web.hubToolsPort()}`;
  close = web.close;
});
after(async () => {
  await close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hub-api refuses a missing or wrong bearer token and short tokens are refused at startup', async () => {
  const r = await fetch(`${base}/hub-api/threads`);
  assert.equal(r.status, 401);
  const w = await fetch(`${base}/hub-api/threads`, { headers: { authorization: 'Bearer nope' } });
  assert.equal(w.status, 401);
  assert.throws(() => makeHubTools({ stateDir: dir, token: 'short' }), /at least 32/);
});

test('scripts over HUB_URL read state and write the same inject messages as the file path', async () => {
  let r = await script('thread-send.mjs', ['--list']);
  assert.match(r.stdout, /^t2\tother/);

  r = await script('todo.mjs', ['list']);
  assert.match(r.stdout, /^1\ta/); // only this thread's items
  assert.doesNotMatch(r.stdout, /\tb/);
  r = await script('todo.mjs', ['add', '--', 'ping owner']);
  assert.equal(r.code, undefined, String(r.stderr));

  r = await script('schedule.mjs', ['list']);
  assert.match(r.stdout, /#3\tx\tyours\tz/);
  r = await script('schedule.mjs', ['cancel', '3']);
  assert.equal(r.code, undefined, String(r.stderr));

  r = await script('pr-register.mjs', ['--end', 'notify', '--', 'https://github.com/o/r/pull/1']);
  assert.match(r.stdout, /t1\s+\| silent\s+\| t1\s+\| notify/);

  r = await script('thread-send.mjs', ['--to', 't2', '--spokesperson', 'me', '--', 'hello']);
  assert.equal(r.code, undefined, String(r.stderr));

  const ops = injected().map((m) => m.op);
  assert.deepEqual(ops.sort(), ['pr-register', 'schedule-cancel', 'thread-msg', 'todo-add']);
});

test('a script with a wrong token fails and writes nothing', async () => {
  const before = injected().length;
  const r = await script('todo.mjs', ['add', '--', 'x'], { ...hubEnv(), HUB_TOKEN: 'w'.repeat(40) });
  assert.equal(r.code, 1);
  assert.match(String(r.stderr), /401/);
  assert.equal(injected().length, before);
});

test('inject needs the hub to be taking files', async () => {
  fs.rmSync(path.join(dir, 'inject-ready'));
  const r = await script('todo.mjs', ['add', '--', 'x']);
  assert.match(String(r.stderr), /503/);
  fs.writeFileSync(path.join(dir, 'inject-ready'), 'x');
});

test('the board port does not serve /hub-api', async () => {
  const r = await fetch(`${boardBase}/hub-api/threads`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 404);
});

test('inject refuses ops and fields the scripts never send, and a full queue', async () => {
  const post = (body: unknown) =>
    fetch(`${base}/hub-api/inject`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ threadId: 't1', text: 'x', from: 'me', forUser: true })).status, 400); // plain system notice
  assert.equal((await post({ op: 'todo-add', threadId: 't1', text: 'x', forUser: true })).status, 400);
  assert.equal((await post({ op: 'nope' })).status, 400);
  for (const op of ['constructor', '__proto__', 'toString', 'hasOwnProperty'])
    assert.equal((await post({ op })).status, 400, op);
  assert.equal((await post({ op: 5 })).status, 400);
  assert.equal((await post({ op: 'todo-add', threadId: 't1', text: 'x' })).status, 202);
  for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(dir, 'inject', `net-fill${i}.json`), '{}');
  assert.equal((await post({ op: 'todo-add', threadId: 't1', text: 'x' })).status, 429);
});

test('a source over the refusal limit is refused before its token is checked', async () => {
  // runs last: it uses up the limiter of 127.0.0.1
  for (let i = 0; i < 30; i++) await fetch(`${base}/hub-api/threads`, { headers: { authorization: 'Bearer x' } });
  const r = await fetch(`${base}/hub-api/threads`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 429);
});

test('every /hub-api refusal (400, 401, 429, 503) is logged once per status and address', () => {
  const refused = logs.filter((l) => l[0] === 'web refused');
  for (const status of [400, 401, 429, 503])
    assert.ok(
      refused.some((l) => l[1] === status && String(l[4]).startsWith('/hub-api/')),
      `${status} refusal logged with its path`,
    );
  assert.ok(!JSON.stringify(refused).includes(TOKEN), 'the token is never logged');
});
