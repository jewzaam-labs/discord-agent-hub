import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

// Discord was removed from the hub: no import of discord.js and no bot token anywhere in the shipped code.
test('src/ and testkit/ never import discord.js or mention DISCORD_BOT_TOKEN', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? files(p) : /\.(ts|js|mjs)$/.test(e.name) ? [p] : [];
    });
  const bad = ['src', 'testkit']
    .flatMap((d) => files(path.join(root, d)))
    .filter((f) => /discord\.js|DISCORD_BOT_TOKEN/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(bad, []);
});
