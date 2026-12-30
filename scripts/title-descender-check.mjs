// Title descender check: a thread title in the board list must not lose the bottom of g/p/y to overflow:hidden, and the fix must not change row height.
// Throwaway dev hub (PORT, default 18491). Not part of make check.
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/title-descender-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18491';
const [shotDir, tag = 'run'] = process.argv.slice(2);
const TITLE = 'weather-service for google sheets';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
await svc.hub.incoming({ threadId: 'main', text: '!new ' + TITLE, origin: 'web' });
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const check = (ok, msg) => {
  if (!ok) bad++;
  console.log((ok ? 'ok   ' : 'FAIL ') + msg);
};
// Segoe UI (this machine's system-ui) fits at line-height 1.25, but a phone font whose ink exceeds the line box clips. Stand in for it with a
// tighter line-height (1.15) injected here: the old CSS clips, the fix (padding-bottom) must not. Row height is compared with the fix neutralised.
for (const [label, width] of [
  ['desktop', 1280],
  ['360', 360],
]) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 3 });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  const row = page.locator('#side .s', { hasText: TITLE }).first();
  await row.locator('.n').waitFor();
  await page.addStyleTag({ content: `.s .n { line-height: 1.15 !important }` });
  await row.scrollIntoViewIfNeeded();
  const n = row.locator('.n');
  const bb = await n.boundingBox();
  const clip = { x: bb.x, y: bb.y, width: bb.width, height: bb.height + 8 }; // 8px below the title box: room for descenders
  const shot = () => page.screenshot({ clip });
  const h = (await row.boundingBox()).height;
  const clipped = await shot();
  await n.evaluate((e) => (e.style.overflow = 'visible'));
  const free = await shot();
  await n.evaluate((e) => (e.style.cssText = 'padding-bottom:0;margin-bottom:0'));
  const old = (await row.boundingBox()).height;
  await n.evaluate((e) => (e.style.cssText = ''));
  console.log(label, JSON.stringify({ h, old, w: bb.width, hh: bb.height }));
  check(
    bb.height > 0 && clipped.equals(free),
    `${label}: descenders not clipped (title box == overflow:visible render)`,
  );
  check(Math.abs(h - old) < 0.01, `${label}: row height unchanged (${h} vs old ${old})`);
  if (shotDir) {
    fs.mkdirSync(shotDir, { recursive: true });
    await row.screenshot({ path: path.join(shotDir, `${tag}-${label}.jpg`), type: 'jpeg', quality: 80 });
  }
  await ctx.close();
}
await browser.close();
await svc.stop?.();
process.exit(bad ? 1 : 0);
