import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MAX_FILES, denyList, hubGzDir, validate } from '../src/discord/files.ts';
import type { FileOptions } from '../src/discord/files.ts';

describe('files.validate', () => {
  let root: string;
  let outside: string;
  const opt = (): FileOptions => ({ roots: [root], maxBytes: 100 });
  const mk = (rel: string, size = 5): string => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'x'.repeat(size));
    return p;
  };
  const why = (p: string, o = opt()): string | undefined => validate([p], o).rejected[0]?.reason;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('accepts an allowed file inside a root', () => {
    const p = mk('a/shot.PNG');
    const v = validate([p], opt());
    assert.deepEqual(v.rejected, []);
    assert.equal(v.ok[0]!.name, 'shot.PNG');
    assert.equal(v.ok[0]!.size, 5);
  });

  it('refuses relative, missing, directory, wrong extension and extensionless paths', () => {
    mk('d.png/inner.txt');
    assert.equal(why('rel.png'), 'path must be absolute');
    assert.equal(why(path.join(root, 'none.png')), 'file not found');
    assert.equal(why(path.join(root, 'd.png')), 'not a file');
    assert.equal(why(mk('run.exe')), 'type .exe not allowed');
    assert.equal(why(mk('noext')), 'type (none) not allowed');
  });

  it('refuses files outside the roots, including via ..', () => {
    const o = path.join(outside, 'x.txt');
    fs.writeFileSync(o, 'x');
    assert.equal(why(o), 'outside the allowed folders');
    assert.equal(why(path.join(root, '..', path.basename(outside), 'x.txt')), 'outside the allowed folders');
  });

  it('refuses a symlink that leads out of the root', (t) => {
    const o = path.join(outside, 'x.txt');
    fs.writeFileSync(o, 'x');
    const link = path.join(root, 'link.txt');
    try {
      fs.symlinkSync(o, link);
    } catch {
      return t.skip('symlinks not permitted here');
    }
    assert.equal(why(link), 'outside the allowed folders');
  });

  it('refuses names and folders that look sensitive', () => {
    const bad = [
      '.ssh/notes.txt',
      '.git/x.txt',
      '.claude/a.md',
      'node_modules/a.json',
      'my-secrets.txt',
      'api-token.txt',
      'passwords.csv',
      'config.json',
      'a.env.txt',
    ];
    for (const rel of bad) assert.equal(why(mk(rel)), 'looks like a secret or system file', rel);
    assert.equal(validate([mk('notes.txt')], opt()).ok.length, 1);
  });

  it('refuses the explicitly denied file', () => {
    const p = mk('ok.txt');
    assert.equal(why(p, { ...opt(), deny: [p] }), 'looks like a secret or system file');
  });

  it('caps per file, empty files, total size and the file count', () => {
    assert.match(why(mk('big.txt', 101))!, /^larger than .* MB \(goes to the drop\)$/);
    assert.equal(why(mk('empty.txt', 0)), 'empty file');
    const v = validate([mk('a.txt', 60), mk('b.txt', 60)], { ...opt(), maxTotalBytes: 100 });
    assert.equal(v.ok.length, 1);
    assert.match(v.rejected[0]!.reason, /message total over/);
    const many = Array.from({ length: MAX_FILES + 2 }, (_, i) => mk(`f${i}.txt`));
    const r = validate(many, { roots: [root], maxBytes: 100, maxTotalBytes: 1e6 });
    assert.equal(r.ok.length, MAX_FILES);
    assert.equal(r.rejected.length, 2);
    assert.match(r.rejected[0]!.reason, /more than 10 files/);
  });

  it('a root that does not exist accepts nothing', () => {
    const p = mk('a.txt');
    assert.equal(why(p, { roots: [path.join(root, 'nope')], maxBytes: 100 }), 'outside the allowed folders');
  });
});

describe('files.denyList', () => {
  it('follows symlinked entries and honours the given config dir', (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deny-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const realState = path.join(base, 'real-state');
    fs.mkdirSync(path.join(realState, 'chat'), { recursive: true });
    const link = path.join(base, 'state-link');
    try {
      fs.symlinkSync(realState, link, 'junction');
    } catch {
      return t.skip('symlinks not permitted here');
    }
    const cfg = path.join(base, 'custom-cfg');
    const d = denyList({ stateDir: link, configDir: cfg });
    assert.ok(d.includes(realState));
    assert.ok(d.includes(path.join(cfg, 'secrets.env')));
    const f = path.join(realState, 'chat', '1.json');
    fs.writeFileSync(f, 'x');
    const v = validate([f], { roots: [base], maxBytes: 100, deny: d });
    assert.equal(v.ok.length, 0);
    assert.match(v.rejected[0]!.reason, /secret/);
  });
});

describe('files.denyList: whole state folder except out/', () => {
  it('refuses files elsewhere in the state folder and allows out/; gz only in the gz folder', (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deny-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const state = path.join(base, 'state');
    const w = (rel: string): string => {
      const f = path.join(state, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'x');
      return f;
    };
    const deny = denyList({ stateDir: state, configDir: path.join(base, 'cfg') });
    const o = { roots: [base], maxBytes: 100, deny, gzDir: hubGzDir(state) };
    const v = validate(
      [w('notes.txt'), w('sub/dir/a.txt'), w('hub.json'), w('out/ok.txt'), w('out/gz/g-1/a.log.gz')],
      o,
    );
    assert.deepEqual(v.ok.map((f) => f.name).sort(), ['a.log.gz', 'ok.txt']);
    assert.equal(v.rejected.length, 3);
    assert.match(validate([w('out/other.gz')], o).rejected[0]!.reason, /type .gz not allowed/);
    assert.match(validate([w('out/gz/g-1/b.exe')], o).rejected[0]!.reason, /not allowed/);
  });
});

describe('files.validate: secret folders', () => {
  it('denies a secret-looking folder segment and credential folders', (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seg-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const w = (rel: string): string => {
      const f = path.join(root, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'x');
      return f;
    };
    const o = { roots: [root], maxBytes: 100 };
    for (const rel of [
      'my-secrets/notes.txt',
      'tokens/a/b.txt',
      '.aws/out.txt',
      '.kube/out.txt',
      '.azure/out.txt',
      '.docker/out.txt',
      '.config/gh/out.txt',
      'secrets/out.txt',
      // anchored patterns on a folder segment; path.join gives backslash paths on Windows
      'tls/server.pem/out.txt',
      'id.key/out.txt',
    ])
      assert.match(validate([w(rel)], o).rejected[0]?.reason ?? '', /secret/, rel);
    assert.equal(validate([w('fine/notes.txt')], o).ok.length, 1);
  });
});
