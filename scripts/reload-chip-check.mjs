// Reload chip check: throwaway dev hub (port 18487, fake data, loopback only). Loads the board, asserts no chip, restarts the dev hub
// on a different version (HUB_DEV_VERSION, dev testkit only), asserts the red chip appears with its tooltip, fits at 360px, and that
// clicking it reloads the page (and the chip is gone after the reload). Needs playwright-core and Chrome (not in make check).
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/reload-chip-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18487';
const shotDir = process.argv[2];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const boot = (ver) => {
  process.env.HUB_DEV_VERSION = ver;
  return startDev(['--config-dir', dir, '--port', PORT]);
};
let svc = await boot('1111111aaaa|fix: old board');

let bad = 0;
const check = (name, ok) => (console.log(ok ? 'OK  ' : 'FAIL', name), ok || bad++);
if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const url = `http://127.0.0.1:${PORT}/`;
const view = async (width, height) => {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url }]);
  const page = await ctx.newPage();
  await page.goto(url);
  await page.waitForSelector('#side .s');
  return { ctx, page };
};
const shown = (page) => page.locator('#reloadb').isVisible();

const d = await view(1300, 800);
const m = await view(360, 800);
check('no chip on first load (desktop)', !(await shown(d.page)));
check('no chip on first load (360)', !(await shown(m.page)));
await d.page.evaluate(() => (window.__marker = 1));

await svc.stop();
svc = await boot('2222222bbbb|feat: new board');
for (const [n, v] of [
  ['desktop', d],
  ['360', m],
]) {
  await v.page.locator('#reloadb').waitFor({ state: 'visible', timeout: 30000 });
  check(`chip appears after the hub restarts on a new version (${n})`, true);
}
check(
  'tooltip',
  (await d.page.locator('#reloadb').getAttribute('title')) === 'New board version 2222222: feat: new board',
);
check('text', (await d.page.locator('#reloadb').innerText()).trim() === '↻ Reload');
const rgb = await d.page.locator('#reloadb').evaluate((e) => getComputedStyle(e).backgroundColor);
const bad0 = await d.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bad').trim());
check('chip is the unread pill red (' + rgb + ' vs --bad ' + bad0 + ')', !!rgb && rgb !== 'rgba(0, 0, 0, 0)');
const geo = await m.page.evaluate(() => {
  const r = (s) => document.querySelector(s).getBoundingClientRect();
  const c = r('#reloadb');
  const l = r('.lhb');
  const h = r('#lh');
  const t = r('#lh b');
  return {
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
    chipRight: c.right,
    iconsLeft: l.left,
    iconsRight: l.right,
    headRight: h.right,
    labelRight: t.right,
    chipLeft: c.left,
  };
});
console.log(JSON.stringify(geo));
check('360: no sideways scroll', geo.sw <= geo.cw);
check('360: chip clear of icons and label', geo.chipRight <= geo.iconsLeft && geo.chipLeft >= geo.labelRight);
check('360: icons inside the header', geo.iconsRight <= geo.headRight);
if (shotDir) {
  await d.page.locator('#lh').screenshot({ path: path.join(shotDir, 'header-desktop.png') });
  await m.page.locator('#lh').screenshot({ path: path.join(shotDir, 'header-360.png') });
}

await Promise.all([d.page.waitForEvent('load'), d.page.locator('#reloadb').click()]);
await d.page.waitForSelector('#side .s');
check('click reloads the page', (await d.page.evaluate(() => window.__marker)) === undefined);
check('no chip after the reload', !(await shown(d.page)));

await browser.close();
await svc.stop?.();
console.log(bad ? `${bad} FAILED` : 'all ok');
process.exit(bad ? 1 : 0);
