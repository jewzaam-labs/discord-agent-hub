import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_TEXT, parseArgs, readAgentTodos, send } from '../scripts/todo.mjs';

const env = { HUB_THREAD_ID: 't1' };

test('todo args: thread from HUB_THREAD_ID, add text limit, done id', () => {
  assert.match(parseArgs(['list'], {}).error!, /HUB_THREAD_ID/);
  assert.deepEqual(parseArgs(['add', '--', 'make', 'it  public'], env), {
    cmd: 'add',
    thread: 't1',
    text: 'make it public',
  });
  assert.match(parseArgs(['add', '--', 'x'.repeat(MAX_TEXT + 1)], env).error!, /limit is 140/);
  assert.equal(parseArgs(['add', '--', 'x'.repeat(MAX_TEXT)], env).error, undefined);
  assert.match(parseArgs(['add'], env).error!, /after --/);
  assert.equal(parseArgs(['done', '7'], env).id, 7);
  assert.match(parseArgs(['done', 'x'], env).error!, /id/);
});

test("todo list reads only the thread's open agent items; send needs the hub running", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-'));
  fs.writeFileSync(
    path.join(dir, 'hub.json'),
    JSON.stringify({
      todos: {
        items: [
          { id: 1, threadId: 't1', text: '[agent] a', agent: true },
          { id: 2, threadId: 't1', text: 'mine' },
          { id: 3, threadId: 't2', text: '[agent] b', agent: true },
          { id: 4, threadId: 't1', text: '[agent] c', agent: true, done: 5 },
        ],
      },
    }),
  );
  assert.deepEqual(
    readAgentTodos(dir, 't1').map((i) => i.id),
    [1],
  );
  assert.throws(() => send(dir, { op: 'todo-add' }), /hub not running/);
  fs.mkdirSync(path.join(dir, 'inject'));
  fs.writeFileSync(path.join(dir, 'inject-ready'), '');
  send(dir, { op: 'todo-add', threadId: 't1', text: 'x' });
  const f = fs.readdirSync(path.join(dir, 'inject'));
  assert.equal(f.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'inject', f[0]!), 'utf8')).op, 'todo-add');
});

test('a corrupt hub.json is reported by class only, never quoting its content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-'));
  fs.writeFileSync(path.join(dir, 'hub.json'), '{"secret-token-abc": nope');
  assert.throws(
    () => readAgentTodos(dir, 't1'),
    (e: Error) => /SyntaxError/.test(e.message) && !/secret-token-abc/.test(e.message),
  );
  assert.throws(() => readAgentTodos(path.join(dir, 'missing'), 't1'), /ENOENT/);
});
