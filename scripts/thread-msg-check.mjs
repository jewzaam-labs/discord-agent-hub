// Thread-message check: throwaway dev hub (PORT, default 18463), headless Chrome. Verifies the Owner-menu switch (desktop and phone) and saves screenshots to OUT. Not part of make check. Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> OUT=<dir> node scripts/thread-msg-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18463';
const OUT = process.env.OUT ?? os.tmpdir();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({
    sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: Date.now(), l: Date.now() }],
  }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const say = (threadId, text) => svc.hub.incoming({ threadId, text, origin: 'web' });
for (const n of ['Nightly build', 'Docs pass']) await say('main', '!new ' + n);

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const check = (name, ok) => {
  console.log(ok ? 'OK  ' : 'FAIL', name);
  if (!ok) bad++;
};
for (const [label, vp] of [
  ['desktop', { width: 1400, height: 800 }],
  ['phone', { width: 390, height: 800 }],
]) {
  const ctx = await browser.newContext({ viewport: vp });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.s');
  await page.click('#me');
  const on = () => page.locator('#pmenu .mh:has-text("Thread messages") + .seg button.on').allInnerTexts();
  check(label + ': switch shows On by default', (await on()).join() === 'On');
  await page.screenshot({ path: `${OUT}/threadmsg-owner-menu-${label}.png` });
  await page.locator('#pmenu .mh:has-text("Thread messages") + .seg button', { hasText: 'Off' }).click();
  await page.waitForFunction(() => true);
  for (let i = 0; i < 20 && svc.hub.snapshot().interThread; i++) await new Promise((r) => setTimeout(r, 100));
  check(label + ': Off reaches the hub', svc.hub.snapshot().interThread === false);
  svc.hub.setInterThread(true); // back on for the next view
  await ctx.close();
}
await browser.close();
await svc.stop();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
