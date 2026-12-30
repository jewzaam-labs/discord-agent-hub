import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSettings, validateSettings } from '../src/web/public/settings.js';

test('settings: a non-string width is refused', () => {
  assert.equal(validateSettings({ width: ['narrow'] }), null);
  assert.equal(typeof parseSettings(JSON.stringify({ width: ['narrow'] })).width, 'string');
});
