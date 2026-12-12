import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configDir, loadConfig, loadToken, parseConfig, parseToken } from '../src/config.ts';

const ids = {
  applicationId: '1'.repeat(18),
  guildId: '2'.repeat(18),
  mainChannelId: '3'.repeat(19),
  userId: '4'.repeat(18),
};

test('configDir: APPDATA on Windows, XDG or ~/.config elsewhere', () => {
  assert.equal(
    configDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32', 'x'),
    'C:\\Users\\u\\AppData\\Roaming\\discord-agent-hub',
  );
  assert.throws(() => configDir({}, 'win32', 'x'), /APPDATA/);
  assert.equal(configDir({ XDG_CONFIG_HOME: '/x/cfg' }, 'linux', '/home/u'), '/x/cfg/discord-agent-hub');
  assert.equal(configDir({}, 'linux', '/home/u'), '/home/u/.config/discord-agent-hub');
});

test('parseConfig accepts snowflake strings and strips a BOM', () => {
  assert.deepEqual(parseConfig('\uFEFF' + JSON.stringify({ ...ids, extra: 1 })), ids);
});

test('parseConfig names every bad key', () => {
  assert.throws(() => parseConfig(JSON.stringify({ ...ids, guildId: 123, userId: 'abc' })), /guildId, userId/);
  assert.throws(() => parseConfig('null'), /JSON object/);
});

test('parseToken reads DISCORD_BOT_TOKEN only', () => {
  assert.equal(parseToken('\uFEFFOTHER=1\nDISCORD_BOT_TOKEN= a.b.c \n'), 'a.b.c');
  assert.equal(parseToken('OTHER=1\n'), undefined);
});

test('loadConfig and loadToken read the folder and report missing files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cfg-'));
  try {
    assert.throws(() => loadToken(dir), /no secrets.env/);
    fs.writeFileSync(path.join(dir, 'secrets.env'), 'X=1\n');
    assert.throws(() => loadToken(dir), /no DISCORD_BOT_TOKEN/);
    fs.writeFileSync(path.join(dir, 'secrets.env'), 'DISCORD_BOT_TOKEN=t.o.k\n');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(ids));
    assert.equal(loadToken(dir), 't.o.k');
    assert.deepEqual(loadConfig(dir), ids);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
