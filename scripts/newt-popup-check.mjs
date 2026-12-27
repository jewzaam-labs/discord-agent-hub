// Find / new-thread popup check: throwaway dev hub (PORT, default 18467, fake data), headless Chrome, desktop and 390px phone.
// Outside press closes; Escape closes with focus outside the input; typing keeps it open. Not part of make check.
// Usage: PW_DIR=<dir containing node_modules/playwright-core> node scripts/newt-popup-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18467';
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'np-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state', quarantineRoot: dir + '/q' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const check = (name, ok) => {
  console.log(ok ? 'OK  ' : 'FAIL', name);
  if (!ok) bad++;
};
for (const [view, vp] of [
  ['desktop', { width: 1000, height: 700 }],
  ['phone', { width: 390, height: 800 }],
]) {
  const ctx = await browser.newContext({ viewport: vp, hasTouch: view === 'phone', isMobile: view === 'phone' });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: BASE + '/' }]);
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  const open = () => page.evaluate(() => document.querySelector('#newt').children.length > 0);
  const press = async (sel) => {
    const b = await page.locator(sel).first().boundingBox();
    if (view === 'phone') await page.touchscreen.tap(b.x + 3, b.y + 3);
    else await page.mouse.click(b.x + 3, b.y + 3);
  };
  const lh = () => press('#lh b');
  for (const [name, btn] of [
    ['search', '#findb'],
    ['new', '#newb'],
  ]) {
    const tag = `${view} ${name}`;
    await page.locator(btn).click();
    await page.waitForTimeout(100);
    check(tag + ' opens', await open());
    await lh();
    await page.waitForTimeout(100);
    check(tag + ' outside press closes', !(await open()));
    await page.locator(btn).click();
    await page.locator('#newt input').fill('x');
    await page.waitForTimeout(100);
    check(tag + ' typing keeps open', await open());
    await page.locator('#newt').click({ position: { x: 2, y: 2 } }); // inside popup, off the input
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    check(tag + ' Escape (focus off input) closes', !(await open()));
  }
  await ctx.close();
}
await browser.close();
await svc.stop();
console.log(bad ? bad + ' FAILED' : 'ALL OK');
process.exit(bad ? 1 : 0);
