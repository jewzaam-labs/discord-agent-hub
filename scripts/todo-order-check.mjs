// Command-reply order check: `!todo` (and `!todo add`) typed in the board stays above later messages, also after a chat reload. Not part of make check.
// Usage: PW_DIR=<dir containing node_modules/playwright-core> node scripts/todo-order-check.mjs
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state', quarantineRoot: dir + '/q' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const hub = svc.hub;
await hub.incoming({ threadId: 'main', text: '!new Todo thread', origin: 'web' });
const id = hub.snapshot().sessions.find((s) => s.name === 'Todo thread').id;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const check = (name, ok) => {
  console.log(ok ? 'OK  ' : 'FAIL', name);
  if (!ok) bad++;
};
const ctx = await browser.newContext({ viewport: { width: 1000, height: 700 } });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: BASE + '/' }]);
const page = await ctx.newPage();
await page.goto(BASE + '/');
await page.locator('.s', { hasText: 'Todo thread' }).first().click();
await hub.incoming({ threadId: id, text: '!todo add buy milk', origin: 'web' });
await page.fill('#ta, textarea', '!todo');
await page.keyboard.press('Enter');
await page.waitForFunction(
  () => document.body.textContent.includes('buy milk') && document.body.textContent.includes('☐'),
);
await page.waitForTimeout(1100);
await page.fill('#ta, textarea', 'owner after');
await page.keyboard.press('Enter');
await page.waitForFunction(() => document.body.textContent.includes('owner after'));
hub.addChat({ threadId: id, role: 'assistant', text: 'agent after' });
await page.waitForFunction(() => document.body.textContent.includes('agent after'));
const order = () =>
  page.evaluate(() => {
    const t = [...document.querySelectorAll('#msgs > *')].map((e) => e.textContent);
    const at = (s) => t.findIndex((x) => x.includes(s));
    return at('☐') >= 0 && at('☐') < at('owner after') && at('owner after') < at('agent after');
  });
check('todo reply above later messages', await order());
await page.reload();
await page.locator('.s', { hasText: 'Todo thread' }).first().click();
await page.waitForFunction(() => document.body.textContent.includes('agent after'));
check('same order after reload', await order());
await browser.close();
await svc.stop();
process.exit(bad ? 1 : 0);
