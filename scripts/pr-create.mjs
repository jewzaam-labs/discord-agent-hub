// Use instead of `gh pr create`: creates the PR, then tells the running hub which thread owns it and whether that thread
// wants merge/close notices. The PR is opened as a DRAFT (--draft added unless already given) and labelled
// `agent/working` (agent-state labels agent/working|question|done are created in the repo when missing); a failed
// label step only warns.
//   node scripts/pr-create.mjs --end notify|silent [--thread <id>] -- <all gh pr create args>
// Thread = --thread, else $HUB_THREAD_ID (the runner sets it for every session). The hub takes the registration from its
// owner-only inject folder (<stateDir>/inject, state dir = $HUB_STATE_DIR or the hub default), the same local path the PR
// notifier uses; the folder permissions are the auth. Exit code is gh's; a failed registration only warns.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deliver } from './hub-client.mjs';

export function parseArgs(argv, env = process.env) {
  const i = argv.indexOf('--');
  const own = i < 0 ? argv : argv.slice(0, i);
  const ghArgs = i < 0 ? [] : argv.slice(i + 1);
  let end;
  let thread;
  for (let k = 0; k < own.length; k++) {
    if (own[k] === '--end') end = own[++k];
    else if (own[k] === '--thread') thread = own[++k];
    else return { error: `unknown option ${own[k]}` };
  }
  if (end !== 'notify' && end !== 'silent') return { error: '--end notify|silent is required' };
  if (i < 0) return { error: 'put the gh pr create arguments after --' };
  thread ||= env.HUB_THREAD_ID || undefined;
  if (!ghArgs.includes('--draft') && !ghArgs.includes('-d')) ghArgs.push('--draft');
  return { end, thread, ghArgs };
}

export function stateDir(env = process.env, platform = process.platform) {
  if (env.HUB_STATE_DIR) return env.HUB_STATE_DIR;
  if (platform === 'win32')
    return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'discord-agent-hub');
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'discord-agent-hub');
}

export function prKey(url) {
  const m = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/.exec(url);
  return m ? `${m[1]}#${m[2]}` : null;
}

/** Writes the registration file; throws with the reason when the hub is not taking files. */
export function register(dir, key, threadId, end) {
  if (!fs.existsSync(path.join(dir, 'inject-ready'))) throw new Error(`hub not running (no ${dir}/inject-ready)`);
  const f = path.join(dir, 'inject', `pr-${crypto.randomBytes(6).toString('hex')}.json`);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify({ op: 'pr-register', key, threadId, end }));
  fs.renameSync(`${f}.tmp`, f);
}

/** gh can exit non-zero after creating the PR (e.g. reviewer request failed): a URL on stdout means the PR exists. */
export function afterGh({ status, stdout }) {
  const url = (String(stdout ?? '').match(/https:\/\/github\.com\/\S+\/pull\/\d+/) ?? [])[0];
  const exit = status === 0 ? 0 : (status ?? 1);
  return { url, exit, registerOwner: status === 0 || !!url, createdDespiteError: exit !== 0 && !!url };
}

export const AGENT_LABELS = [
  ['agent/working', '006B75', 'Agent is working on this PR'],
  ['agent/question', 'D93F0B', 'Agent has a question for the owner'],
  ['agent/done', '0E8A16', 'Agent finished; ready for review'],
];

/** Creates the agent labels (already-exists is fine) and puts agent/working on the PR. Never throws; returns warnings. */
export function labelPr(url, repo, run) {
  const warns = [];
  const add = () => run(['pr', 'edit', url, '--add-label', 'agent/working']);
  for (const [n, c, d] of AGENT_LABELS) {
    const r = run(['label', 'create', n, '--repo', repo, '--color', c, '--description', d]);
    if (r.status !== 0 && !/already exists/i.test(String(r.stderr ?? ''))) warns.push(`could not create label ${n}`);
  }
  let r = add();
  if (r.status !== 0) r = add();
  if (r.status !== 0) warns.push(`could not add label agent/working to ${url}`);
  return warns;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.error) {
    console.error(
      `pr-create: ${a.error}\nusage: node pr-create.mjs --end notify|silent [--thread <id>] -- <gh pr create args>`,
    );
    return 2;
  }
  const r = spawnSync('gh', ['pr', 'create', ...a.ghArgs], {
    stdio: ['inherit', 'pipe', 'inherit'],
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  const plan = afterGh(r);
  if (!plan.registerOwner) return plan.exit;
  if (plan.createdDespiteError)
    console.error('pr-create: PR was created despite gh error; registering ownership anyway.');
  const url = plan.url;
  const key = url ? prKey(url) : null;
  const manual = `!pr-owner ${url ?? '<PR url>'} <thread id> ${a.end}`;
  if (!a.thread)
    console.error(
      `pr-create: warning: no --thread and no HUB_THREAD_ID; ownership not registered. Fallback: ${manual}`,
    );
  else if (!key)
    console.error(`pr-create: warning: no PR url in gh output; ownership not registered. Fallback: ${manual}`);
  else
    try {
      await deliver({ op: 'pr-register', key, threadId: a.thread, end: a.end }, () =>
        register(stateDir(), key, a.thread, a.end),
      );
    } catch (e) {
      console.error(`pr-create: registration failed: ${e.message}. Fallback: !pr-owner ${url} ${a.thread} ${a.end}`);
    }
  if (url && key) {
    const run = (args) => spawnSync('gh', args, { encoding: 'utf8', timeout: 60_000 });
    for (const w of labelPr(url, key.split('#')[0], run)) console.error(`pr-create: warning: ${w}`);
  }
  return plan.exit;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main();
