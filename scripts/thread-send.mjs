// Message another hub thread, or list the threads you can message.
//   node scripts/thread-send.mjs --list
//   node scripts/thread-send.mjs --to <thread id|exact name> [--reply-to-hop <n>] --spokesperson me|you|<id> [--from <id>] -- "<self-contained message>"
//
// Spokesperson: exactly one of the two threads reports the outcome to the owner; the other ends its turns with [[quiet]]. Pick the
// thread that will do most of the work (me = you, the sender; you = the target). A reply uses the id the delivered message names.
// Sender = --from, else $HUB_THREAD_ID (the runner sets it). The hub takes the file from its owner-only inject folder (like
// pr-create.mjs) and delivers it to the target session; the reply comes back the same way, later. Threads come from
// <stateDir>/threads.json, which the hub keeps up to date (open threads: id, name, folder).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliver, hubCall, hubUrl } from './hub-client.mjs';
import { stateDir } from './pr-create.mjs';

export const MAX_TEXT = 8000;

export function parseArgs(argv, env = process.env) {
  const i = argv.indexOf('--');
  const own = i < 0 ? argv : argv.slice(0, i);
  const text = i < 0 ? '' : argv.slice(i + 1).join(' ');
  const a = { list: false, hop: 0, text };
  for (let k = 0; k < own.length; k++) {
    if (own[k] === '--list') a.list = true;
    else if (own[k] === '--to') a.to = own[++k];
    else if (own[k] === '--from') a.from = own[++k];
    else if (own[k] === '--spokesperson') a.spokesperson = own[++k];
    else if (own[k] === '--reply-to-hop') {
      const n = Number(own[++k]);
      if (!Number.isInteger(n) || n < 0) return { error: '--reply-to-hop needs a whole number >= 0' };
      a.hop = n;
    } else return { error: `unknown option ${own[k]}` };
  }
  if (a.list) return a;
  a.from ||= env.HUB_THREAD_ID || undefined;
  if (!a.from) return { error: 'no sender: run inside a hub thread (HUB_THREAD_ID) or pass --from <id>' };
  if (!a.to) return { error: '--to <thread id|exact name> is required' };
  if (!a.spokesperson)
    return {
      error: '--spokesperson me|you|<id> is required: the thread that will do most of the work reports to the owner',
    };
  if (i < 0 || !text.trim()) return { error: 'put the message after --' };
  if (text.length > MAX_TEXT) return { error: `message is ${text.length} characters; the limit is ${MAX_TEXT}` };
  return a;
}

/** The thread id for an id or exact name, or an error that lists the candidates. */
export function resolve(threads, to) {
  const byId = threads.find((t) => t.id === to);
  if (byId) return { id: byId.id };
  const named = threads.filter((t) => t.name === to);
  if (named.length === 1) return { id: named[0].id };
  const list = (named.length ? named : threads).map((t) => `  ${t.id}  ${t.name}`).join('\n');
  return {
    error: `${named.length ? 'ambiguous' : 'unknown'} thread "${to}"; use an id:\n${list}`,
  };
}

/** The spokesperson thread id: me = sender, you = target, or an id that must be one of the two. */
export function spokespersonId(a, targetId) {
  const s = a.spokesperson === 'me' ? a.from : a.spokesperson === 'you' ? targetId : a.spokesperson;
  return s === a.from || s === targetId
    ? { id: s }
    : { error: '--spokesperson must be me, you, or the id of one of the two threads' };
}

export function readThreads(dir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'threads.json'), 'utf8'));
    if (Array.isArray(v)) return v;
  } catch {
    /* handled below */
  }
  throw new Error(`no thread list (${path.join(dir, 'threads.json')}): is the hub running?`);
}

/** Writes the inject file; throws with the reason when the hub is not taking files. */
export function send(dir, { from, to, text, hop, spokesperson }) {
  if (!fs.existsSync(path.join(dir, 'inject-ready'))) throw new Error(`hub not running (no ${dir}/inject-ready)`);
  const f = path.join(dir, 'inject', `tm-${crypto.randomBytes(6).toString('hex')}.json`);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ op: 'thread-msg', from, to, text, hop, spokesperson }));
  fs.renameSync(`${f}.tmp`, f);
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.error) {
    console.error(
      `thread-send: ${a.error}\nusage: node thread-send.mjs --list | --to <id|name> [--reply-to-hop <n>] --spokesperson me|you|<id> [--from <id>] -- "<message>"`,
    );
    return 2;
  }
  try {
    const dir = hubUrl() ? undefined : stateDir(); // no dir = talk to the hub over HTTPS (HUB_URL)
    const threads = dir ? readThreads(dir) : await hubCall('GET', 'threads');
    if (a.list) {
      for (const t of threads) console.log(`${t.id}\t${t.name}${t.folder ? `\t${t.folder}` : ''}`);
      return 0;
    }
    const r = resolve(threads, a.to);
    if (r.error) {
      console.error(`thread-send: ${r.error}`);
      return 1;
    }
    const sp = spokespersonId(a, r.id);
    if (sp.error) {
      console.error(`thread-send: ${sp.error}`);
      return 2;
    }
    const m = { from: a.from, to: r.id, text: a.text, hop: a.hop, spokesperson: sp.id };
    await deliver({ op: 'thread-msg', ...m }, () => send(dir, m));
    console.log(
      `queued for ${r.id}; the hub delivers within about 30 s. If it is refused, you are told in this session.`,
    );
    return 0;
  } catch (e) {
    console.error(`thread-send: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main();
