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
  const a = path.join(tmp, 'SESSION-BOOT.md');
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
  const o = { '/a/SESSION-BOOT.md': 'keep\nold rule', 'C:\\b\\PROCESS.md': 'same' };
  const n = { '/a/SESSION-BOOT.md': 'keep\nnew rule', 'C:\\b\\PROCESS.md': 'same', '/c/USER-RULES.md': 'fresh' };
  assert.equal(
    diff(o, n),
    ['### SESSION-BOOT.md', '- old rule', '+ new rule', '### USER-RULES.md', '+ fresh'].join('\n'),
  );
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

test('full: only the rules files, in full, truncated at max', () => {
  const m = { '/a/SESSION-BOOT.md': 'boot', '/a/PROCESS.md': 'proc', '/a/USER-RULES.md': 'user' };
  const s = full(m);
  assert.ok(s.includes('### SESSION-BOOT.md (complete)\nboot') && s.includes('### USER-RULES.md (complete)\nuser'));
  assert.ok(!s.includes('proc'));
  assert.ok(full({ '/a/SESSION-BOOT.md': 'z'.repeat(100) }, 50).includes('truncated'));
});

test('bundle: ack vs prefix variants', () => {
  const a = bundle('+ x', { ack: true });
  const p = bundle('+ x', { ack: false });
  assert.ok(a.includes('+ x') && a.includes('background notice') && a.includes('Do NOT stop'));
  assert.ok(p.includes('+ x') && p.includes("The user's message follows") && !p.includes('background notice'));
  assert.ok(a.startsWith('[Hub notice') && p.startsWith('[Hub notice'));
});

test('defaultRulesConfig: the five watched files', () => {
  const c = defaultRulesConfig('/src', '/home/u');
  assert.deepEqual(
    c.files.map((f) => f.replaceAll('\\', '/')),
    [
      '/src/_claude/templates/SESSION-BOOT.md',
      '/src/_claude/PROCESS.md',
      '/src/_claude/templates/USER-RULES.md',
      '/home/u/.claude/CLAUDE.md',
      '/src/CLAUDE.md',
    ],
  );
  assert.equal(c.userRulesFile, c.files[2]);
  assert.equal(c.sourceRoot, '/src');
});

test('curatorPrompt: embeds the rule (capped), the files and the user rules file', () => {
  const cfg = defaultRulesConfig('/src', '/home/u');
  const p = curatorPrompt('never do ' + 'x'.repeat(5000), cfg);
  assert.ok(p.includes('<rule>\nnever do ') && !p.includes('x'.repeat(2001)));
  for (const f of cfg.files) assert.ok(p.includes(f));
  assert.ok(p.includes(`New rules go in ${cfg.userRulesFile}`));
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
