// Pin body selection check: throwaway dev hub (port 18479, fake data, loopback only). Opens a thread with an expanded pin, clicks and drag-selects
// text in the pin body and asserts the pin stays expanded with the text selected; then clicks the pin header and asserts it collapses.
// Needs playwright-core and Chrome (not in make check).
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/pin-select-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18479';
const shotDir = process.argv[2];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const hub = svc.hub;
await hub.incoming({ threadId: 'main', text: '!new pin select', origin: 'web' });
const T = hub.snapshot().sessions.find((s) => s.name === 'pin select').id;
hub.addChat({ threadId: T, role: 'assistant', text: 'Staging DB host is ops-stg.example and the port is 5433.' });
hub.setPin(T, hub.history(T).find((m) => m.role === 'assistant').id, true);

let bad = 0;
const check = (name, ok) => (console.log(ok ? 'OK  ' : 'FAIL', name), ok || bad++);
if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 } });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`);
await page.waitForSelector('#side .s');
await page.locator('#side .s', { hasText: 'pin select' }).click();
const pin = page.locator('.pi.pr').first();
await pin.locator('.pb').waitFor();
// a plain click in the body
await pin.locator('.pb').click();
check('body click keeps the pin expanded', (await page.locator('.pi.pr .pb').count()) === 1);
// drag-select across the body text
const box = await page.locator('.pi.pr .pb').boundingBox();
await page.mouse.move(box.x + 4, box.y + box.height / 2);
await page.mouse.down();
await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 8 });
await page.mouse.up();
const sel = await page.evaluate(() => String(getSelection()));
check('drag selects body text', sel.includes('ops-stg'));
check('drag keeps the pin expanded', (await page.locator('.pi.pr .pb').count()) === 1);
if (shotDir)
  await page
    .locator('.pi.pr')
    .first()
    .screenshot({ path: path.join(shotDir, 'pin-selected.png') });
// the header still toggles
await page.locator('.pi.pr .ph b').first().click();
check('header click collapses the pin', (await page.locator('.pi.pr .pb').count()) === 0);
await page.locator('.pi.pr .ph b').first().click();
check('header click expands it again', (await page.locator('.pi.pr .pb').count()) === 1);
await ctx.close();
await browser.close();
await svc.stop?.();
console.log(bad ? `${bad} FAILED` : 'all ok');
process.exit(bad ? 1 : 0);
