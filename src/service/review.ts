// !review <PR url | repo url> [text]: pure helpers (parsing, thread title, the messages a review thread's session gets)
// and the quarantined checkout. A PR url reviews the PR diff and posts to it; a repo url (optionally /tree/<branch>) reviews the whole repo.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type Run = (
  cmd: string,
  args: string[],
  o?: { cwd?: string; timeoutMs?: number; input?: string },
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

function killTree(pid: number | undefined, kill: () => void): void {
  if (process.platform === 'win32' && pid)
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { timeout: 10_000, windowsHide: true }, () => {});
  else kill();
}

// Never rejects: spawn errors give code -1 and the message in stderr. A timeout kills the whole tree (Windows children survive a plain kill).
const MAX_OUT = 32 * 1024 * 1024; // chars kept per stream; a runaway child cannot exhaust memory

export const run: Run = (cmd, args, o = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const fin = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    let p;
    try {
      p = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, stdout, stderr: String((e as Error).message), timedOut });
    }
    timer = setTimeout(() => {
      timedOut = true;
      killTree(p.pid, () => p.kill('SIGKILL'));
      setTimeout(() => fin(-1), 2000).unref();
    }, o.timeoutMs ?? 30_000);
    p.stdout.setEncoding('utf8').on('data', (d: string) => void (stdout.length < MAX_OUT && (stdout += d)));
    p.stderr.setEncoding('utf8').on('data', (d: string) => void (stderr.length < MAX_OUT && (stderr += d)));
    p.on('error', (e) => {
      stderr += String(e.message);
      fin(-1);
    });
    p.on('close', (c) => fin(c ?? -1));
    p.stdin.on('error', () => {});
    p.stdin.end(o.input ?? '');
  });

export interface ReviewTarget {
  owner: string;
  repo: string;
  n: number | null;
  branch: string | null;
  url: string;
  text: string;
}

const URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*?)(?:\.git)?(?:\/pull\/(\d+)|\/tree\/([^\s?#]+))?\/?(?=\s|$)/;

export function parseReviewArg(arg: string): ReviewTarget | null {
  const s = String(arg).trim();
  const m = URL_RE.exec(s);
  if (!m) return null;
  const [all, owner, repo, n, branch] = m as unknown as [
    string,
    string,
    string,
    string | undefined,
    string | undefined,
  ];
  const base = `https://github.com/${owner}/${repo}`;
  return {
    owner,
    repo,
    n: n ? Number(n) : null,
    branch: branch || null,
    url: n ? `${base}/pull/${n}` : branch ? `${base}/tree/${branch}` : base,
    text: s.slice(all.length).trim(),
  };
}

export const reviewKey = (r: ReviewTarget): string =>
  r.n
    ? `${r.owner}/${r.repo}/pull/${r.n}`
    : r.branch
      ? `${r.owner}/${r.repo}/tree/${r.branch}`
      : `${r.owner}/${r.repo}`;

export const threadTitle = (r: ReviewTarget): string => `review: ${reviewKey(r)}`.slice(0, 100);

// First message of a new review thread: the user's own skill invocation (the skill is user-invocation only, so it must arrive as a slash command).
export const startMessage = (r: ReviewTarget, base: string): string =>
  r.n
    ? `/jewzaam-reviews:review ${r.n} --base ${base}${r.text ? ' ' + r.text : ''}`
    : `/jewzaam-reviews:review${r.text ? ' ' + r.text : ''}`;

// Second message: how to deliver. The session reads it while (or after) the review runs.
export function postMessage(
  r: ReviewTarget,
  o: { scriptsDir: string; poster: string; sha?: string; onBehalfOf?: string | undefined },
): string {
  const label = reviewKey(r).replace(/\//g, '-');
  const pack = [
    `Then package the findings for the thread: run powershell -NoProfile -NonInteractive -File ${o.scriptsDir}/pack-findings.ps1 -Dir . -Label ${label}`,
    'It prints the path of a timestamped zip. Put that path on its own line as `[[file:<path>]]` in your final reply so the hub attaches the zip to this thread (if it prints `none: ...`, say so).',
  ].join('\n');
  if (!r.n)
    return [
      `Delivery for the whole-repo review of ${r.url} (checked out in this folder; there is no PR, so nothing is posted to GitHub unless the user's instructions say so).`,
      'When the review has finished, reply in this thread with the severity counts and the critical and important findings (title, file:line, one line each), and the path of Findings-review.md.',
      pack,
      r.text ? `The user's extra instructions for this review (follow them): ${r.text}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  return [
    `Delivery for ${r.url}. When the review has finished, post its findings to the PR with:`,
    `python "${o.poster}" --pr ${r.url}${o.sha ? ` --commit ${o.sha}` : ''}${o.onBehalfOf ? ` --on-behalf-of ${o.onBehalfOf}` : ''} --submit`,
    'Defaults: inline comments on the finding lines for critical and important findings; the review is always a plain comment and never requests changes. Suggestions are never posted. With no critical or important findings it still posts a review saying so (a clean result is information). Add `--min critical` to post critical only, `--dry-run` to preview. Run it once, from this folder, and report the PR review link.',
    pack,
    r.text
      ? `The user's extra instructions for this review (follow them, they may narrow what is posted): ${r.text}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// Names (lowercase, matched case-insensitively at any depth) that Claude Code auto-loads from a working tree; the review session runs with bypass permissions inside the checkout.
// Source: code.claude.com/docs/en/memory (CLAUDE.md, CLAUDE.local.md, AGENTS.md, .claude/CLAUDE.md, .claude/rules/), /settings (.claude/settings.json, settings.local.json) and /mcp (.mcp.json);
// the whole .claude/ folder goes, which also covers commands, agents, skills and hooks.
export const AGENT_AUTOLOAD: ReadonlySet<string> = new Set([
  '.claude',
  'claude.md',
  'claude.local.md',
  'agents.md',
  '.mcp.json',
]);

/** Removes the auto-loaded agent config at any depth (never follows symlinks); returns what is still there afterwards. */
export function stripAgentConfig(root: string): string[] {
  const walk = (d: string): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.name === '.git' && d === root) continue;
      if (AGENT_AUTOLOAD.has(e.name.toLowerCase())) fs.rmSync(p, { recursive: true, force: true });
      else if (e.isDirectory()) walk(p);
    }
  };
  walk(root);
  const left: string[] = [];
  const scan = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.name === '.git' && d === root) continue;
      if (AGENT_AUTOLOAD.has(e.name.toLowerCase())) left.push(p);
      else if (e.isDirectory()) scan(p);
    }
  };
  scan(root);
  return left;
}

const SAFE_BRANCH = /^[A-Za-z0-9._/-]+$/;
const short = (s: string) => s.trim().split('\n')[0]?.slice(0, 200) || 'no output';

export async function checkout(
  url: string,
  o: { quarantineRoot: string; run?: Run; timeoutMs?: number },
): Promise<{ ok: true; path: string; sha: string; base: string } | { ok: false; error: string }> {
  const t = parseReviewArg(url);
  if (!t || t.text) return { ok: false, error: 'not a GitHub pull request or repository URL' };
  if (t.branch && (!SAFE_BRANCH.test(t.branch) || t.branch.startsWith('-') || t.branch.includes('..')))
    return { ok: false, error: 'unsupported branch name' };
  if (t.owner.startsWith('-') || t.repo.startsWith('-')) return { ok: false, error: 'unsupported repository name' }; // never reaches gh as an option
  const sh = o.run ?? run;
  const timeoutMs = o.timeoutMs ?? 300_000;
  const slug = `${t.owner}/${t.repo}`;
  const dest = path.join(o.quarantineRoot, `hub-review-${t.repo}-${crypto.randomBytes(4).toString('hex')}`);
  const git = (args: string[]) => sh('git', ['-C', dest, ...args], { timeoutMs });
  const fail = (error: string) => {
    fs.rmSync(dest, { recursive: true, force: true });
    return { ok: false as const, error };
  };
  try {
    let baseRef = '';
    let headOid = '';
    let branch = t.branch;
    if (t.n) {
      const v = await sh('gh', ['pr', 'view', url, '--json', 'baseRefName,headRefOid'], { timeoutMs: 60_000 });
      if (v.code !== 0) return { ok: false, error: `gh could not read the PR: ${short(v.stderr)}` };
      try {
        const j = JSON.parse(v.stdout) as { baseRefName?: string; headRefOid?: string };
        baseRef = j.baseRefName ?? '';
        headOid = j.headRefOid ?? '';
      } catch {
        return { ok: false, error: 'gh returned unreadable PR data' };
      }
      if (!baseRef || !/^[0-9a-f]{40}$/.test(headOid)) return { ok: false, error: 'gh returned no PR head' };
      if (!SAFE_BRANCH.test(baseRef) || baseRef.startsWith('-') || baseRef.includes('..'))
        return { ok: false, error: 'unsupported base branch name' };
    } else if (!branch) {
      const v = await sh('gh', ['repo', 'view', slug, '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], {
        timeoutMs: 60_000,
      });
      branch = v.stdout.trim();
      if (v.code !== 0 || !branch || !SAFE_BRANCH.test(branch))
        return { ok: false, error: `gh could not read the repository: ${short(v.stderr)}` };
    }
    fs.mkdirSync(o.quarantineRoot, { recursive: true });
    // Partial clone: full history without file contents, so the base..head diff works and only the checked-out tree is downloaded.
    const c = await sh('gh', ['repo', 'clone', slug, dest, '--', '--quiet', '--filter=blob:none', '--no-checkout'], {
      timeoutMs,
    });
    if (c.code !== 0) return fail(`cannot clone ${slug}: ${short(c.stderr)}`);
    let target: string;
    if (t.n) {
      const f = await git(['fetch', '--quiet', 'origin', `pull/${t.n}/head`]);
      if (f.code !== 0) return fail(`cannot fetch PR ${t.n}: ${short(f.stderr)}`);
      target = 'FETCH_HEAD';
    } else {
      target = `origin/${branch}`;
    }
    const k = await git(['checkout', '--quiet', '--detach', target]);
    if (k.code !== 0) return fail(`cannot check out ${t.n ? `PR ${t.n}` : `branch ${branch}`}: ${short(k.stderr)}`);
    const r = await git(['rev-parse', 'HEAD']);
    const sha = r.stdout.trim();
    if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) return fail('cannot resolve the head commit');
    if (t.n && sha !== headOid) return fail('the PR moved while it was being checked out; try again');
    const left = stripAgentConfig(dest);
    if (left.length) return fail('could not keep agent config files out of the checkout');
    return { ok: true, path: dest, sha, base: t.n ? baseRef : '' };
  } catch (e) {
    return fail(short(String((e as Error).message)));
  }
}
