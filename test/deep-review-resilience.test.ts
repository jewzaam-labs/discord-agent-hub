import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Auth } from '../src/web/auth.ts';
import { parseSettings, validateSettings } from '../src/web/public/settings.js';

test('an unreadable session store does not stop the start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  try {
    const logs: unknown[][] = [];
    // a directory in place of the file: readFileSync fails with EISDIR, not ENOENT
    const auth = new Auth({
      notifier: { postRequest: async (r) => r.id, deleteRequest: async () => {}, notify: async () => {} },
      store: dir,
      log: recordingLogger(logs),
    });
    assert.equal(auth.validate('x'), null);
    assert.ok(
      logs.some((l) => /session store unreadable/.test(String(l[0]))),
      JSON.stringify(logs),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings: a non-string width is refused', () => {
  assert.equal(validateSettings({ width: ['narrow'] }), null);
  assert.equal(typeof parseSettings(JSON.stringify({ width: ['narrow'] })).width, 'string');
});
