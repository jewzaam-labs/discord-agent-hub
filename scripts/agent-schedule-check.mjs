// Screenshot of the Schedules popover with an agent-set item: throwaway dev hub, headless Chrome. Not part of make check. Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> OUT=<dir> node scripts/agent-schedule-check.mjs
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'as-'));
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
await say('main', '!new Nightly build');
const id = svc.hub.snapshot().sessions.find((s) => s.name === 'Nightly build').id;
await say(id, '!in 2h owner reminder to review');
fs.mkdirSync(dir + '/state/inject', { recursive: true });
fs.writeFileSync(
  dir + '/state/inject/a.json',
  JSON.stringify({
    op: 'schedule-add',
    threadId: id,
    due: Date.now() + 600_000,
    sentAt: Date.now(),
    text: 'check the build result',
  }),
);
await new Promise((r) => setTimeout(r, 32_000)); // the hub polls the inject folder every 30 s
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1400, height: 800 } });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`);
await page.waitForSelector('.s');
await page.locator('.chip', { hasText: 'Schedules' }).click();
await page.waitForSelector('.sch .ag');
await page.screenshot({ path: `${OUT}/agent-schedule-desktop.png` });
console.log('tags:', await page.locator('.sch .ag').count(), 'rows:', await page.locator('.sch').count());
await browser.close();
await svc.stop();
