// Change the merge/close notice preference (and optionally the owner) of already registered PRs.
//   node scripts/pr-register.mjs --end notify|silent [--thread <id>] -- <pr url> [<pr url> ...]
// Without --thread the current owner is kept; a PR with no owner and no --thread is refused. Prints a before/after table;
// "after" is what was submitted, the hub applies it on its next inject poll (~30 s).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliver, hubCall, hubUrl } from './hub-client.mjs';
import { prKey, register, stateDir } from './pr-create.mjs';

export function parseArgs(argv) {
  const i = argv.indexOf('--');
  const own = i < 0 ? argv : argv.slice(0, i);
  let end;
  let thread;
  for (let k = 0; k < own.length; k++) {
    if (own[k] === '--end') end = own[++k];
    else if (own[k] === '--thread') thread = own[++k];
    else return { error: `unknown option ${own[k]}` };
  }
  if (end !== 'notify' && end !== 'silent') return { error: '--end notify|silent is required' };
  const urls = i < 0 ? [] : argv.slice(i + 1);
  if (!urls.length) return { error: 'put one or more PR urls after --' };
  return { end, thread, urls };
}

/** Plans one row per URL from the hub state; row.skip holds the refusal reason. */
export function plan(a, state) {
  return a.urls.map((url) => {
    const key = prKey(url);
    if (!key) return { url, skip: 'not a github PR url' };
    const ownerBefore = state.prOrigin?.[key];
    const endBefore = state.prEnd?.[key] ?? 'notify (default)';
    if (!ownerBefore && !a.thread) return { url, key, ownerBefore, endBefore, skip: 'not registered; give --thread' };
    return { url, key, ownerBefore, endBefore, ownerAfter: a.thread ?? ownerBefore, endAfter: a.end };
  });
}

export function render(rows) {
  const t = [['PR', 'owner before', 'end before', 'owner after', 'end after']];
  for (const r of rows)
    t.push([
      r.key ?? r.url,
      r.ownerBefore ?? '-',
      r.endBefore ?? '-',
      r.skip ? `REFUSED: ${r.skip}` : r.ownerAfter,
      r.skip ? '-' : r.endAfter,
    ]);
  const w = t[0].map((_, c) => Math.max(...t.map((r) => r[c].length)));
  return t
    .map((r) =>
      r
        .map((x, c) => x.padEnd(w[c]))
        .join(' | ')
        .trimEnd(),
    )
    .join('\n');
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.error) {
    console.error(
      `pr-register: ${a.error}\nusage: node pr-register.mjs --end notify|silent [--thread <id>] -- <pr url> [<pr url> ...]`,
    );
    return 2;
  }
  const dir = hubUrl() ? undefined : stateDir(); // no dir = talk to the hub over HTTPS (HUB_URL)
  let state = {};
  try {
    if (dir) state = JSON.parse(fs.readFileSync(path.join(dir, 'hub.json'), 'utf8'));
    else
      for (const u of a.urls) {
        const key = prKey(u);
        if (!key) continue;
        const r = await hubCall('GET', `pr?key=${encodeURIComponent(key)}`);
        (state.prOrigin ??= {})[key] = r.origin;
        (state.prEnd ??= {})[key] = r.end;
      }
  } catch {
    /* no state: every PR counts as unregistered */
  }
  const rows = plan(a, state);
  let bad = 0;
  for (const r of rows) {
    if (!r.skip)
      try {
        await deliver({ op: 'pr-register', key: r.key, threadId: a.thread, end: a.end }, () =>
          register(dir, r.key, a.thread, a.end),
        );
        continue;
      } catch (e) {
        r.skip = e.message;
      }
    bad++;
  }
  console.log(render(rows));
  return bad ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main();
