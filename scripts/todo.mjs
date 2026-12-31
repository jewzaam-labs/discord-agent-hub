// A to-do for the owner, from a thread's session. The hub shows it on the board (the ☑ chip, prefixed "[agent] ") and posts ONE
// notifying message in the thread: use it only for a real ask of the owner, never for status.
//   node scripts/todo.mjs add -- "<terse reference, max 140 chars>"
//   node scripts/todo.mjs list
//   node scripts/todo.mjs done <id>
// Thread = $HUB_THREAD_ID (the runner sets it). At most 10 open agent to-dos per thread; you can only finish your own.
// `add` and `done` go through the inject folder (like pr-create.mjs); `list` reads the to-dos from <stateDir>/hub.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliver, hubCall, hubUrl } from './hub-client.mjs';
import { stateDir } from './pr-create.mjs';

export const MAX_TEXT = 140;
export const MAX_OPEN = 10;

export function parseArgs(argv, env = process.env) {
  const thread = env.HUB_THREAD_ID;
  if (!thread) return { error: 'no thread: run inside a hub thread (HUB_THREAD_ID is not set)' };
  const [cmd, ...rest] = argv;
  if (cmd === 'list') return { cmd, thread };
  if (cmd === 'done') {
    const id = Number(rest[0]);
    if (rest.length !== 1 || !Number.isInteger(id) || id < 1) return { error: 'done needs one to-do id (see list)' };
    return { cmd, thread, id };
  }
  if (cmd === 'add') {
    if (rest[0] !== '--') return { error: 'put the text after --' };
    const text = rest.slice(1).join(' ').replace(/\s+/g, ' ').trim();
    if (!text) return { error: 'put the text after --' };
    if (text.length > MAX_TEXT) return { error: `text is ${text.length} characters; the limit is ${MAX_TEXT}` };
    return { cmd, thread, text };
  }
  return { error: 'unknown command' };
}

/** The open agent to-dos of a thread, from hub.json. */
export function readAgentTodos(dir, thread) {
  let v;
  try {
    v = JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    // a JSON.parse message quotes the file: report the class (and read error code) only
    throw new Error(
      `cannot read ${path.join(dir, 'hub.json')} (${e.name}${e.code ? ` ${e.code}` : ''}): is the hub running?`,
    );
  }
  return (v.todos?.items ?? []).filter((i) => i.agent && i.threadId === thread && !i.done);
}

/** Writes the inject file; throws with the reason when the hub is not taking files. */
export function send(dir, msg) {
  if (!fs.existsSync(path.join(dir, 'inject-ready'))) throw new Error(`hub not running (no ${dir}/inject-ready)`);
  const f = path.join(dir, 'inject', `td-${crypto.randomBytes(6).toString('hex')}.json`);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(msg));
  fs.renameSync(`${f}.tmp`, f);
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.error) {
    console.error(`todo: ${a.error}\nusage: node todo.mjs add -- "<text>" | list | done <id>`);
    return 2;
  }
  try {
    const dir = hubUrl() ? undefined : stateDir(); // no dir = talk to the hub over HTTPS (HUB_URL)
    const todos = () =>
      dir ? readAgentTodos(dir, a.thread) : hubCall('GET', `todos?thread=${encodeURIComponent(a.thread)}`);
    if (a.cmd === 'list') {
      for (const i of await todos()) console.log(`${i.id}\t${i.text}`);
      return 0;
    }
    if (a.cmd === 'add') {
      const open = (await todos()).length;
      if (open >= MAX_OPEN) {
        console.error(`todo: this thread already has ${open} open agent to-dos (limit ${MAX_OPEN}); finish one first`);
        return 1;
      }
      await deliver({ op: 'todo-add', threadId: a.thread, text: a.text }, (m) => send(dir, m));
      console.log('queued; the hub posts it in the thread within about 30 s.');
      return 0;
    }
    if (!(await todos()).some((i) => i.id === a.id)) {
      console.error(`todo: no open agent to-do #${a.id} in this thread (see list)`);
      return 1;
    }
    await deliver({ op: 'todo-done', threadId: a.thread, id: a.id }, (m) => send(dir, m));
    console.log('queued.');
    return 0;
  } catch (e) {
    console.error(`todo: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main();
