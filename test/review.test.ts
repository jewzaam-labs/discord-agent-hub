import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkout,
  parseReviewArg,
  postMessage,
  reviewKey,
  run,
  startMessage,
  stripAgentConfig,
  AGENT_AUTOLOAD,
  threadTitle,
} from '../src/service/review.ts';
import type { Run } from '../src/service/review.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const SHA = '1'.repeat(40);

test('parseReviewArg: PR, repo, tree, extra text, rejects others', () => {
  assert.deepEqual(parseReviewArg('https://github.com/jewzaam-labs/hub/pull/12 check security'), {
    owner: 'jewzaam-labs',
    repo: 'hub',
    n: 12,
    branch: null,
    url: 'https://github.com/jewzaam-labs/hub/pull/12',
    text: 'check security',
  });
  const t = parseReviewArg('https://github.com/a/b.git/tree/feat/x-1 look');
  assert.equal(t?.branch, 'feat/x-1');
  assert.equal(t?.url, 'https://github.com/a/b/tree/feat/x-1');
  assert.equal(t?.text, 'look');
  const r = parseReviewArg('  https://github.com/a/b/  ');
  assert.equal(r?.url, 'https://github.com/a/b');
  assert.equal(r?.n, null);
  for (const bad of [
    'http://github.com/a/b',
    'https://gitlab.com/a/b',
    'github.com/a/b',
    'hello',
    '',
    'https://github.com/a',
    'https://github.com/a/b/issues/1',
    'https://github.com/-x/b',
    'https://github.com/a/-b',
    'https://github.com/.a/b',
  ]) {
    assert.equal(parseReviewArg(bad), null, bad);
  }
});

test('reviewKey, threadTitle, startMessage', () => {
  const pr = parseReviewArg('https://github.com/o/r/pull/3 focus on auth')!;
  const tree = parseReviewArg('https://github.com/o/r/tree/dev')!;
  const repo = parseReviewArg('https://github.com/o/r')!;
  assert.deepEqual([reviewKey(pr), reviewKey(tree), reviewKey(repo)], ['o/r/pull/3', 'o/r/tree/dev', 'o/r']);
  assert.equal(threadTitle(pr), 'review: o/r/pull/3');
  assert.equal(threadTitle({ ...repo, repo: 'x'.repeat(200) }).length, 100);
  assert.equal(startMessage(pr, 'origin/main'), '/jewzaam-reviews:review 3 --base origin/main focus on auth');
  assert.equal(startMessage(repo, 'ignored'), '/jewzaam-reviews:review');
  assert.equal(startMessage(parseReviewArg('https://github.com/o/r extra')!, ''), '/jewzaam-reviews:review extra');
});

test('postMessage: PR variant posts with the poster; repo variant posts nothing', () => {
  const o = { scriptsDir: 'C:/s', poster: 'C:/p/post-review.py' };
  const pr = parseReviewArg('https://github.com/o/r/pull/3 narrow to critical')!;
  const m = postMessage(pr, { ...o, sha: SHA, onBehalfOf: 'jewzaam' });
  assert.ok(
    m.includes(
      `python "C:/p/post-review.py" --pr https://github.com/o/r/pull/3 --commit ${SHA} --on-behalf-of jewzaam --submit`,
    ),
  );
  assert.ok(m.includes('-Label o-r-pull-3') && m.includes('pack-findings.ps1') && m.includes('[[file:<path>]]'));
  assert.ok(m.includes('narrow to critical'));
  assert.ok(!postMessage(pr, o).includes('--commit'));
  assert.ok(
    !postMessage(pr, o).includes('--on-behalf-of'),
    'no githubUser configured: posted as the gh account itself',
  );
  const repo = postMessage(parseReviewArg('https://github.com/o/r')!, o);
  assert.ok(repo.includes('whole-repo review') && !repo.includes('post-review.py') && repo.includes('-Label o-r'));
});

test('stripAgentConfig: removes the auto-loaded files at any depth, case-insensitively, keeps .git and normal files', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'strip-'));
  const w = (p: string, c = 'x') => {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  };
  w('.git/CLAUDE.md'); // inside .git at the top level: untouched
  w('CLAUDE.md');
  w('claude.local.md');
  w('AGENTS.md');
  w('.mcp.json');
  w('.claude/settings.json');
  w('.claude/hooks/x.sh');
  w('sub/deep/Claude.md');
  w('sub/.claude/commands/a.md');
  w('sub/deep/.MCP.json');
  w('sub/keep.txt');
  w('README.md');
  assert.deepEqual(stripAgentConfig(root), []);
  const left: string[] = [];
  const walk = (d: string) =>
    fs
      .readdirSync(d, { withFileTypes: true })
      .forEach((e) =>
        e.isDirectory()
          ? walk(path.join(d, e.name))
          : left.push(path.relative(root, path.join(d, e.name)).replaceAll('\\', '/')),
      );
  walk(root);
  assert.deepEqual(left.sort(), ['.git/CLAUDE.md', 'README.md', 'sub/keep.txt']);
});

// A scripted gh/git: `gh repo clone` creates the destination with planted agent config, as a hostile repo would.
function fake(o: { prJson?: string; ghCode?: number; failAt?: string; head?: string; defaultBranch?: string } = {}) {
  const calls: { cmd: string; args: string[] }[] = [];
  const run: Run = async (cmd, args, ro) => {
    calls.push({ cmd, args });
    const line = [cmd, ...args].join(' ');
    const res = (stdout = '', code = 0, stderr = '') => ({ code, stdout, stderr, timedOut: false });
    if (o.failAt && line.includes(o.failAt)) return res('', 1, 'fatal: nope\nsecond line');
    assert.ok((ro?.timeoutMs ?? 0) > 0, `timeout on: ${line}`);
    if (cmd === 'gh' && args[0] === 'pr')
      return o.prJson !== undefined ? res(o.prJson) : res(JSON.stringify({ baseRefName: 'main', headRefOid: SHA }));
    if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'view') return res((o.defaultBranch ?? 'trunk') + '\n');
    if (cmd === 'gh' && args[1] === 'clone') {
      const dest = args[3]!;
      fs.mkdirSync(path.join(dest, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(dest, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
      for (const f of ['CLAUDE.md', 'AGENTS.md', '.mcp.json', '.claude/settings.json', 'src/CLAUDE.md', 'src/app.ts'])
        fs.writeFileSync(path.join(dest, f), 'x');
      return res();
    }
    if (cmd === 'git' && args.includes('rev-parse')) return res(`${o.head ?? SHA}\n`);
    return res();
  };
  return { run, calls };
}
const files = (d: string) => fs.readdirSync(d).sort();

test('checkout: PR url fetches the PR head, strips agent config, returns sha and base', async () => {
  const f = fake();
  const root = path.join(tmp, 'q1');
  const r = await checkout('https://github.com/other/proj/pull/9', { quarantineRoot: root, run: f.run });
  assert.ok(r.ok);
  assert.equal(r.sha, SHA);
  assert.equal(r.base, 'main');
  assert.equal(path.dirname(r.path), root);
  assert.match(path.basename(r.path), /^hub-review-proj-[0-9a-f]{8}$/);
  assert.deepEqual(files(r.path), ['.git', 'src']);
  assert.deepEqual(files(path.join(r.path, 'src')), ['app.ts']);
  const cmds = f.calls.map((c) => [c.cmd, ...c.args].join(' '));
  assert.ok(cmds[0]!.startsWith('gh pr view https://github.com/other/proj/pull/9 --json baseRefName,headRefOid'));
  assert.ok(
    cmds[1]!.startsWith('gh repo clone other/proj ') &&
      cmds[1]!.includes('--filter=blob:none') &&
      cmds[1]!.includes('--no-checkout'),
  );
  assert.ok(cmds.some((c) => c.includes('fetch --quiet origin pull/9/head')));
  assert.ok(cmds.some((c) => c.includes('checkout --quiet --detach FETCH_HEAD')));
});

test('checkout: repo url uses the default branch, tree url its branch; base is empty', async () => {
  const f = fake({ defaultBranch: 'trunk' });
  const r = await checkout('https://github.com/o/r', { quarantineRoot: path.join(tmp, 'q2'), run: f.run });
  assert.ok(r.ok && r.base === '');
  assert.ok(f.calls.some((c) => c.args.includes('origin/trunk')));
  const g = fake();
  const t = await checkout('https://github.com/o/r/tree/feat/x', { quarantineRoot: path.join(tmp, 'q2'), run: g.run });
  assert.ok(t.ok);
  assert.ok(g.calls.some((c) => c.args.includes('origin/feat/x')));
  assert.ok(!g.calls.some((c) => c.args[0] === 'repo' && c.args[1] === 'view'));
});

test('checkout: failures clean up and report short errors', async () => {
  const root = path.join(tmp, 'q3');
  const dirs = () => (fs.existsSync(root) ? fs.readdirSync(root) : []);
  const bad = async (url: string, f = fake()) => checkout(url, { quarantineRoot: root, run: f.run });
  const e = (r: Awaited<ReturnType<typeof bad>>) => (r.ok ? 'ok' : r.error);
  assert.match(e(await bad('not a url')), /not a GitHub/);
  assert.match(e(await bad('https://github.com/o/r extra text')), /not a GitHub/);
  assert.match(e(await bad('https://github.com/o/r/tree/-x')), /branch name/);
  assert.match(e(await bad('https://github.com/o/r/tree/a..b')), /branch name/);
  assert.match(e(await bad('https://github.com/o/r/tree/a;rm')), /branch name/);
  assert.match(
    e(await bad('https://github.com/o/r/pull/1', fake({ failAt: 'pr view' }))),
    /gh could not read the PR: fatal: nope$/,
  );
  assert.match(e(await bad('https://github.com/o/r/pull/1', fake({ prJson: 'garbage' }))), /unreadable/);
  assert.match(
    e(await bad('https://github.com/o/r/pull/1', fake({ prJson: '{"baseRefName":"main","headRefOid":"zz"}' }))),
    /no PR head/,
  );
  assert.match(e(await bad('https://github.com/o/r', fake({ failAt: 'repo view' }))), /could not read the repository/);
  assert.match(
    e(await bad('https://github.com/o/r/pull/1', fake({ failAt: 'repo clone' }))),
    /cannot clone o\/r: fatal: nope$/,
  );
  assert.match(e(await bad('https://github.com/o/r/pull/1', fake({ failAt: 'fetch' }))), /cannot fetch PR 1/);
  assert.match(e(await bad('https://github.com/o/r/pull/1', fake({ failAt: '--detach' }))), /cannot check out PR 1/);
  assert.match(e(await bad('https://github.com/o/r/pull/1', fake({ failAt: 'rev-parse' }))), /cannot resolve/);
  assert.match(e(await bad('https://github.com/o/r/pull/1', fake({ head: '2'.repeat(40) }))), /moved/);
  assert.match(e(await bad('https://github.com/o/r/pull/1', fake({ head: 'short' }))), /cannot resolve/);
  assert.deepEqual(dirs(), [], 'no leftover checkouts after failures');
});

test('run: captures output, exit code, spawn errors; a timeout kills the child', async () => {
  const ok = await run(process.execPath, ['-e', 'console.log("out");console.error("err");process.exit(3)'], {
    timeoutMs: 20_000,
  });
  assert.deepEqual([ok.code, ok.stdout.trim(), ok.stderr.trim(), ok.timedOut], [3, 'out', 'err', false]);
  const echo = await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
    input: 'piped',
    timeoutMs: 20_000,
  });
  assert.equal(echo.stdout, 'piped');
  const missing = await run('definitely-not-a-real-command-xyz', [], { timeoutMs: 20_000 });
  assert.equal(missing.code, -1);
  assert.ok(missing.stderr.length > 0);
  const t0 = Date.now();
  const hung = await run(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { timeoutMs: 300 });
  assert.equal(hung.timedOut, true);
  assert.ok(Date.now() - t0 < 15_000);
  const cwd = await run(process.execPath, ['-e', 'console.log(process.cwd())'], { cwd: tmp, timeoutMs: 20_000 });
  assert.equal(fs.realpathSync(cwd.stdout.trim()), fs.realpathSync(tmp));
});

test('checkout: an unsafe base branch from gh is refused', async () => {
  const root = path.join(tmp, 'q4');
  for (const base of ['-x', '--upload-pack=x', 'a..b', 'a;rm', '']) {
    const f = fake({ prJson: JSON.stringify({ baseRefName: base, headRefOid: SHA }) });
    const r = await checkout('https://github.com/o/r/pull/1', { quarantineRoot: root, run: f.run });
    assert.equal(r.ok, false, base);
    assert.ok(!f.calls.some((c) => c.args.includes('clone')), base);
  }
});

test('AGENT_AUTOLOAD covers the files Claude Code auto-loads', () => {
  for (const n of ['.claude', 'claude.md', 'claude.local.md', 'agents.md', '.mcp.json'])
    assert.ok(AGENT_AUTOLOAD.has(n), n);
});
