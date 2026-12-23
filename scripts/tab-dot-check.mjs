// Tab-dot check: throwaway dev hub (PORT, default 18461, fake data), headless Chrome. Verifies the link rel=icon href is a
// data URL with a red pixel in the upper right while a thread has unread messages, and the plain /favicon.svg when none.
// Chrome headless draws no tab strip, so this checks the link element, not the tab. Not part of make check. Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/tab-dot-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18461';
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
await svc.hub.incoming({ threadId: 'main', text: '!new Quiet one', origin: 'web' });
await svc.hub.incoming({ threadId: 'main', text: '!new Chatty one', origin: 'web' });
const snap = () => svc.hub.snapshot().sessions;
const quiet = snap().find((s) => s.name === 'Quiet one').id;
const chatty = snap().find((s) => s.name === 'Chatty one').id;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`);
await page.waitForSelector('.s');
const href = () => page.evaluate(() => document.querySelector('link[rel="icon"]').getAttribute('href'));
// red pixel in the upper right 25% x 25% of the decoded icon, and none in the lower left
const red = (url) =>
  page.evaluate(async (u) => {
    const img = new Image();
    img.src = u;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const x = c.getContext('2d');
    x.drawImage(img, 0, 0, 64, 64);
    const has = (x0, y0) => {
      const d = x.getImageData(x0, y0, 16, 16).data;
      for (let i = 0; i < d.length; i += 4)
        if (d[i] > 200 && d[i + 1] < 80 && d[i + 2] < 80 && d[i + 3] > 200) return true;
      return false;
    };
    return { topRight: has(48, 0), bottomLeft: has(0, 48) };
  }, url);
let bad = 0;
const check = (name, ok) => {
  console.log(ok ? 'OK  ' : 'FAIL', name);
  if (!ok) bad++;
};
// new and seeded threads start unread until opened: open all so nothing is unread
for (let i = 0, n = await page.locator('.s').count(); i < n; i++) await page.locator('.s').nth(i).click();
await page.locator('.s', { hasText: 'Quiet one' }).first().click();
await page.waitForFunction(
  () => document.querySelector('link[rel="icon"]').getAttribute('href') === '/favicon.svg',
  null,
  { timeout: 10000 },
);
check('plain icon when nothing unread', true);
// open Quiet one so it is being read, then an unread message arrives in Chatty one
svc.hub.addChat({ threadId: chatty, role: 'assistant', text: 'hello', origin: 'web' });
await page.waitForFunction(() => document.querySelector('link[rel="icon"]').href.startsWith('data:image/png'), null, {
  timeout: 10000,
});
const r = await red(await href());
check('data URL with red pixel upper right', r.topRight && !r.bottomLeft);
// read it: open Chatty one (visible tab marks it read)
await page.locator('.s', { hasText: 'Chatty one' }).first().click();
await page.waitForTimeout(1500);
console.log('DBG', JSON.stringify(svc.hub.snapshot().unread), await href());
await page.waitForFunction(
  () => document.querySelector('link[rel="icon"]').getAttribute('href') === '/favicon.svg',
  null,
  {
    timeout: 10000,
  },
);
check('plain icon again when nothing unread', true);
void quiet;
await browser.close();
await svc.stop();
process.exit(bad ? 1 : 0);
