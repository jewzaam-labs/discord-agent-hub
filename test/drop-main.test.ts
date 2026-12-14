import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { main, parseArgs } from '../src/drop/main.ts';

test('drop parseArgs: positional config path, shared logging flags, --dryrun', () => {
  assert.deepEqual(parseArgs([]), {});
  const a = parseArgs(['drop.json', '--debug', '--quiet', '--dryrun', '--log-file', 'd.log']);
  assert.equal(a.configPath, 'drop.json');
  assert.deepEqual([a.debug, a.quiet, a.dryrun], [true, true, true]);
  assert.ok(path.isAbsolute(a.logFile!));
  assert.equal(parseArgs(['-q']).quiet, true);
});

test('drop parseArgs rejects unknown flags, a second path and a missing value', () => {
  assert.throws(() => parseArgs(['--help']), /unknown argument/);
  assert.throws(() => parseArgs(['a.json', 'b.json']), /unexpected argument/);
  assert.throws(() => parseArgs(['--log-file']), /needs a value/);
});

test('drop --dryrun validates the config and creates no folders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-dry-'));
  try {
    const secret = path.join(dir, 'secret');
    fs.writeFileSync(secret, 'x'.repeat(40));
    const cfg = path.join(dir, 'drop.json');
    fs.writeFileSync(
      cfg,
      JSON.stringify({
        root: path.join(dir, 'root'),
        secretFile: secret,
        allowedOrigins: ['http://127.0.0.1:8443'],
        devInsecureLoopback: true,
        host: '127.0.0.1',
        port: 0,
      }),
    );
    const out: string[] = [];
    main({ configPath: cfg, dryrun: true }, undefined, (l) => out.push(l));
    assert.match(out[0]!, /^\[DRYRUN\] /);
    assert.ok(!fs.existsSync(path.join(dir, 'root')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
