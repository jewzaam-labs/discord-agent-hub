import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bundle,
  curatorPrompt,
  defaultRulesConfig,
  diff,
  full,
  load,
  prune,
  snapshot,
  store,
} from '../src/service/rules.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('snapshot: hash follows content, tolerates BOM, CRLF and missing files', () => {
  const a = path.join(tmp, 'CLAUDE.md');
  fs.writeFileSync(a, '\uFEFFone\r\ntwo\r\n');
  const missing = path.join(tmp, 'gone.md');
  const s1 = snapshot([a, missing]);
  assert.deepEqual(s1.map, { [a]: 'one\ntwo', [missing]: '' });
  assert.match(s1.hash, /^[0-9a-f]{12}$/);
  assert.equal(snapshot([a, missing]).hash, s1.hash);
  fs.writeFileSync(a, 'one\nthree');
  assert.notEqual(snapshot([a, missing]).hash, s1.hash);
});

test('store/load round-trip; load rejects bad hashes and missing', () => {
  const snap = { hash: 'abcdef012345', map: { 'x/a.md': 'hi' } };
  store(tmp, snap);
  store(tmp, { ...snap, map: { 'x/a.md': 'changed' } }); // existing fingerprint is not rewritten
  assert.deepEqual(load(tmp, snap.hash), snap.map);
  assert.equal(load(tmp, '000000000000'), null);
  assert.equal(load(tmp, '../../etc/passwd'), null);
  assert.equal(load(tmp, 'ABCDEF012345'), null);
});

test('diff: added and removed lines per file, unchanged files skipped', () => {
  const o = { '/a/git-prs.md': 'keep\nold rule', 'C:\\b\\state.md': 'same' };
  const n = { '/a/git-prs.md': 'keep\nnew rule', 'C:\\b\\state.md': 'same', '/c/replies.md': 'fresh' };
  assert.equal(diff(o, n), ['### git-prs.md', '- old rule', '+ new rule', '### replies.md', '+ fresh'].join('\n'));
  assert.equal(diff(n, n), '');
  assert.equal(diff(null, { '/x/A.md': 'l1' }), '### A.md\n+ l1');
  assert.equal(diff(null, { 'C:\\x\\B.md': 'l1' }), '### B.md\n+ l1');
});

test('diff: long lines and output are truncated', () => {
  assert.equal(diff({}, { f: 'x'.repeat(900) }), `### f\n+ ${'x'.repeat(500)}... (line truncated)`); // marked, never silent
  const big = diff({}, { f: Array.from({ length: 500 }, (_, i) => `line number ${i}`).join('\n') }, 300);
  assert.ok(big.endsWith('(truncated; read the files for the rest)'));
  assert.ok(big.length < 400);
});

test('full: only the .claude/rules files, in full, truncated at max', () => {
  const m = { '/a/.claude/rules/git.md': 'git', '/a/CLAUDE.md': 'root', 'C:\\a\\.claude\\rules\\x.md': 'win' };
  const s = full(m);
  assert.ok(s.includes('### git.md (complete)\ngit') && s.includes('### x.md (complete)\nwin'));
  assert.ok(!s.includes('root'));
  assert.ok(full({ '/a/.claude/rules/z.md': 'z'.repeat(100) }, 50).includes('truncated'));
});

test('bundle: ack vs prefix variants', () => {
  const a = bundle('+ x', { ack: true });
  const p = bundle('+ x', { ack: false });
  assert.ok(a.includes('+ x') && a.includes('background notice') && a.includes('Do NOT stop'));
  assert.ok(p.includes('+ x') && p.includes("The user's message follows") && !p.includes('background notice'));
  assert.ok(a.startsWith('[Hub notice') && p.startsWith('[Hub notice'));
});

test('defaultRulesConfig: home and source CLAUDE.md plus every .claude/rules/*.md, listed at read time', () => {
  const src = fs.mkdtempSync(path.join(tmp, 'src-'));
  const c = defaultRulesConfig(src, '/home/u');
  const rel = () => c.files.slice(1).map((f) => path.relative(src, f).replaceAll('\\', '/'));
  assert.ok(c.files[0]!.replaceAll('\\', '/').endsWith('/home/u/.claude/CLAUDE.md'));
  assert.deepEqual(rel(), ['CLAUDE.md']);
  fs.mkdirSync(path.join(src, '.claude', 'rules'), { recursive: true });
  for (const n of ['b.md', 'a.md', 'skip.txt']) fs.writeFileSync(path.join(src, '.claude', 'rules', n), 'x');
  assert.deepEqual(rel(), ['CLAUDE.md', '.claude/rules/a.md', '.claude/rules/b.md']);
  assert.equal(c.sourceRoot, src);
});

test('curatorPrompt: embeds the rule (capped), the files and the rules dir', () => {
  const cfg = defaultRulesConfig('/src', '/home/u');
  const p = curatorPrompt('never do ' + 'x'.repeat(5000), cfg);
  assert.ok(p.includes('<rule>\nnever do ') && !p.includes('x'.repeat(2001)));
  for (const f of cfg.files) assert.ok(p.includes(f));
  assert.ok(p.includes('/src/.claude/rules/') && !p.includes('(user, <date>)'));
  assert.ok(p.includes('AskUserQuestion'));
});

test('snapshot: an unreadable file keeps its previous text and is reported; only a missing file is empty', () => {
  const a = path.join(tmp, 'unreadable-a.md');
  fs.writeFileSync(a, 'rules');
  const prev = snapshot([a]);
  fs.rmSync(a);
  fs.mkdirSync(a); // reading a directory fails with EISDIR, not ENOENT
  const warned: string[] = [];
  const s = snapshot([a], prev.map, (f, code) => warned.push(`${f} ${code}`));
  assert.equal(s.hash, prev.hash);
  assert.deepEqual(warned, [`${a} EISDIR`]);
  assert.equal(snapshot([a]).map[a], '');
});

test('prune: removes old snapshots not in keep, leaves recent and kept ones', () => {
  const d = fs.mkdtempSync(path.join(tmp, 'prune-'));
  const mk = (hash: string, ageMs: number) => {
    store(d, { hash, map: { f: hash } });
    const t = new Date(1_000_000_000_000 - ageMs);
    fs.utimesSync(path.join(d, 'rules', `${hash}.json`), t, t);
  };
  mk('aaaaaaaaaaaa', 100 * 1000); // old, unused
  mk('bbbbbbbbbbbb', 100 * 1000); // old, kept
  mk('cccccccccccc', 1000); // recent
  prune(d, new Set(['bbbbbbbbbbbb']), 10_000, 1_000_000_000_000);
  assert.deepEqual(fs.readdirSync(path.join(d, 'rules')).sort(), ['bbbbbbbbbbbb.json', 'cccccccccccc.json']);
});
