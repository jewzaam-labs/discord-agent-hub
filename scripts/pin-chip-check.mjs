// Pin chip check: throwaway dev hub (port 18485, fake data, loopback only). Collapses the Pinned section of thread A, opens thread B,
// clicks A's pin chip and asserts A is open with Pinned expanded; a plain row click on A with Pinned collapsed keeps it collapsed.
// Needs playwright-core and Chrome (not in make check).
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/pin-chip-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18485';
const shotDir = process.argv[2];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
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
await hub.incoming({ threadId: 'main', text: '!new chip alpha', origin: 'web' });
await hub.incoming({ threadId: 'main', text: '!new chip beta', origin: 'web' });
const A = hub.snapshot().sessions.find((s) => s.name === 'chip alpha').id;
hub.addChat({ threadId: A, role: 'assistant', text: 'Pinned text for alpha.' });
hub.setPin(A, hub.history(A).find((m) => m.role === 'assistant').id, true);

let bad = 0;
const check = (name, ok) => (console.log(ok ? 'OK  ' : 'FAIL', name), ok || bad++);
if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 } });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`);
await page.waitForSelector('#side .s');
const rowA = page.locator('#side .s', { hasText: 'chip alpha' });
const rowB = page.locator('#side .s', { hasText: 'chip beta' });
const folded = async () =>
  (await page.locator('#pins .pn.fix').count()) === 0 && (await page.locator('#pins .pn').count()) === 1;
const shot = async (n) => shotDir && (await page.locator('#pins').screenshot({ path: path.join(shotDir, n) }));
await rowA.click();
await page.locator('#pins .gh').click(); // collapse Pinned in A
check('setup: Pinned collapsed in A', await folded());
await rowB.click();
// plain row click on A keeps it collapsed
await rowA.click();
check('plain row click keeps Pinned collapsed', await folded());
await shot('before-chip-click.png');
await rowB.click();
await rowA.locator('.pnc').click();
await page.waitForSelector('#pins .pn.fix');
check('chip click opens A', (await page.locator('#side .s.sel', { hasText: 'chip alpha' }).count()) === 1);
check('chip click expands Pinned', !(await folded()));
await shot('after-chip-click.png');
await ctx.close();
await browser.close();
await svc.stop?.();
console.log(bad ? `${bad} FAILED` : 'all ok');
process.exit(bad ? 1 : 0);
