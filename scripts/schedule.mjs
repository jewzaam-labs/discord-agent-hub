// Schedule work for THIS thread (instead of promising to check in later: those resumptions often never happen).
//   node scripts/schedule.mjs in <10m|2h|1h30m> -- "<text>"       delivered to this session after the delay
//   node scripts/schedule.mjs at <10am|3:30pm|2026-12-30 9am> -- "<text>"   (US Eastern, am/pm required, like !at)
//   node scripts/schedule.mjs list | cancel <id>
// Thread = $HUB_THREAD_ID (the runner sets it) (refused without it). Delay >= 1 min, at most 30 days ahead, 20 pending per thread. You can
// cancel only items you scheduled. The hub takes the file from its owner-only inject folder (like pr-create.mjs) within about 30 s and
// tells this session only if it refuses; success is silent. Time syntax is the hub's own parser (src/util/when.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliver, hubCall, hubUrl } from './hub-client.mjs';
import { parseWhen } from '../src/util/when.ts';
import { stateDir } from './pr-create.mjs';

export const MIN_MS = 60_000;
export const MAX_MS = 30 * 86_400_000;
export const MAX_PENDING = 20;
export const MAX_TEXT = 8000;

export function parseArgs(argv, env = process.env, now = Date.now()) {
  const i = argv.indexOf('--');
  const own = i < 0 ? argv : argv.slice(0, i);
  const text =
    i < 0
      ? ''
      : argv
          .slice(i + 1)
          .join(' ')
          .trim();
  const thread = env.HUB_THREAD_ID || undefined;
  const rest = [];
  for (let k = 0; k < own.length; k++) {
    rest.push(own[k]);
  }
  const [cmd, ...args] = rest;
  if (!thread) return { error: 'no thread: run inside a hub thread (HUB_THREAD_ID)' };
  if (cmd === 'list') return args.length ? { error: 'list takes no arguments' } : { cmd, thread };
  if (cmd === 'cancel') {
    const id = Number((args[0] ?? '').replace('#', ''));
    return args.length === 1 && Number.isInteger(id) && id > 0 ? { cmd, thread, id } : { error: 'cancel needs an id' };
  }
  if (cmd !== 'in' && cmd !== 'at') return { error: 'first word must be in, at, list or cancel' };
  if (!args.length) return { error: `${cmd} needs a ${cmd === 'in' ? 'delay like 10m' : 'time like 3pm'}` };
  if (!text) return { error: 'put the message after --' };
  if (text.length > MAX_TEXT) return { error: `message is ${text.length} characters; the limit is ${MAX_TEXT}` };
  const w = parseWhen(cmd, `${args.join(' ')} ${text}`, now);
  if ('error' in w) return { error: w.error.replace(/^!/, '') };
  if (w.due - now < MIN_MS) return { error: 'the delay must be at least 1 minute' };
  if (w.due - now > MAX_MS) return { error: 'the time is more than 30 days ahead' };
  return { cmd, thread, due: w.due, text: w.text };
}

/** This thread's pending items from <stateDir>/schedules/<thread>.json (the hub writes only that thread's; no file = none). */
export function readSchedules(dir, thread) {
  if (!fs.existsSync(path.join(dir, 'inject-ready'))) throw new Error(`hub not running (no ${dir}/inject-ready)`);
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'schedules', `${thread}.json`), 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** Writes the inject file; throws with the reason when the hub is not taking files. */
export function send(dir, msg) {
  if (!fs.existsSync(path.join(dir, 'inject-ready'))) throw new Error(`hub not running (no ${dir}/inject-ready)`);
  const f = path.join(dir, 'inject', `sc-${crypto.randomBytes(6).toString('hex')}.json`);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(msg));
  fs.renameSync(`${f}.tmp`, f);
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.error) {
    console.error(
      `schedule: ${a.error}\nusage: node schedule.mjs in <10m|2h|1h30m> -- "<text>" | at <time> -- "<text>" | list | cancel <id>`,
    );
    return 2;
  }
  try {
    const dir = hubUrl() ? undefined : stateDir(); // no dir = talk to the hub over HTTPS (HUB_URL)
    const pending = () =>
      dir ? readSchedules(dir, a.thread) : hubCall('GET', `schedules?thread=${encodeURIComponent(a.thread)}`);
    if (a.cmd === 'list') {
      const mine = await pending();
      if (!mine.length) console.log('nothing scheduled for this thread');
      for (const i of mine) console.log(`#${i.id}\t${i.at}\t${i.origin === 'agent' ? 'yours' : 'owner'}\t${i.text}`);
      return 0;
    }
    if (a.cmd === 'cancel') {
      const it = (await pending()).find((i) => i.id === a.id);
      if (!it) {
        console.error(`schedule: no pending item #${a.id} in this thread`);
        return 1;
      }
      if (it.origin !== 'agent') {
        console.error(`schedule: #${a.id} was set by the owner; only the owner can cancel it`);
        return 1;
      }
      await deliver({ op: 'schedule-cancel', threadId: a.thread, id: a.id }, (m) => send(dir, m));
      console.log(`cancel #${a.id} queued; the hub applies it within about 30 s.`);
      return 0;
    }
    const mine = (await pending()).filter((i) => i.origin === 'agent');
    if (mine.length >= MAX_PENDING) {
      console.error(`schedule: ${MAX_PENDING} items are already pending for this thread; cancel one first`);
      return 1;
    }
    await deliver({ op: 'schedule-add', threadId: a.thread, due: a.due, text: a.text }, (m) => send(dir, m));
    console.log(
      `queued for ${new Date(a.due).toISOString()}; the hub adds it within about 30 s (see "list"). If it is refused, you are told in this session.`,
    );
    return 0;
  } catch (e) {
    console.error(`schedule: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main();
