// Quota-hold check: throwaway dev hub (PORT, default 18462, fake data and a fake quota file), headless Chrome. Verifies the per-thread quota
// condition on the board (row icon, row menu choice, disabled resume) and saves screenshots to OUT. Not part of make check. Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> OUT=<dir> node scripts/quota-hold-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18462';
const OUT = process.env.OUT ?? os.tmpdir();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qh-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
const now = Date.now();
// 5-hour window: 80% used after 30% of the time (over); 7-day window: 30% used after 57% (green)
const quotaJson = JSON.stringify({
  percentLeft: 70,
  resetsAt: now + 3 * 86_400_000,
  windowHours: 168,
  fiveHour: { percentLeft: 20, resetsAt: now + 3.5 * 3_600_000, windowHours: 5 },
});
fs.writeFileSync(dir + '/quota.json', quotaJson);
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state', quotaFile: dir + '/quota.json' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const say = (threadId, text) => svc.hub.incoming({ threadId, text, origin: 'web' });
for (const n of ['Nightly build', 'Docs pass', 'Review helper']) await say('main', '!new ' + n);
const id = (n) => svc.hub.snapshot().sessions.find((s) => s.name === n).id;
const held = id('Nightly build'),
  manual = id('Docs pass'),
  both = id('Review helper');
await say(held, '!quota 5h');
await say(held, 'run the nightly build');
await say(held, 'and tell me when it is done');
await say(manual, '!pause');
await say(manual, 'draft the changelog');
await say(both, '!quota both');
await say(both, '!pause');
await say(both, 'summarise the open PRs');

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
  const row = (n) => page.locator('.s', { hasText: n }).first();
  // row menu with the choice: Never (Docs pass), 5h alone (Nightly build), 5h + 7d (Review helper)
  const menuShot = async (thread, name, want) => {
    await row(thread).click({ button: 'right' });
    await page.waitForSelector('.ctx:not(.hidden) .seg');
    const on = await page.locator('.ctx .seg button.on').allInnerTexts();
    check(`${label}: ${name} menu marks ${want.join(' + ')}`, on.join('|') === want.map((w) => '✓ ' + w).join('|'));
    await page.screenshot({ path: `${OUT}/quota-hold-menu-${name}-${label}.png` });
    return page.locator('.ctx .seg button').allInnerTexts();
  };
  check(label + ': three buttons', (await menuShot('Docs pass', 'never', ['Never'])).length === 3);
  await page.keyboard.press('Escape');
  await menuShot('Nightly build', '5h', ['5h']);
  await page.keyboard.press('Escape');
  await menuShot('Review helper', 'both', ['5h', '7d']);
  await page.keyboard.press('Escape');
  check(label + ': yellow pause icon on held row', (await row('Nightly build').locator('.dot.qh').count()) === 1);
  check(label + ': icon only on the two quota-held rows', (await page.locator('.dot.qh').count()) === 2);
  await page.screenshot({ path: `${OUT}/quota-hold-list-${label}.png` });
  // the menu stays open across quota clicks: Never -> 5h -> 5h + 7d in one visit
  await row('Docs pass').click({ button: 'right' });
  await page.waitForSelector('.ctx:not(.hidden) .seg');
  await page.locator('.ctx .seg button', { hasText: '5h' }).click();
  await page.locator('.ctx .seg button', { hasText: '7d' }).click();
  const stayOn = await page.locator('.ctx .seg button.on').allInnerTexts();
  check(label + ': menu stays open after quota clicks', await page.locator('.ctx:not(.hidden) .seg').isVisible());
  check(label + ': 5h and 7d both selected in the open menu', stayOn.join('|') === '✓ 5h|✓ 7d');
  if (label === 'desktop') await page.screenshot({ path: `${OUT}/quota-menu-stays-open.png` });
  // a failed send reverts the optimistic redraw
  await page.route('**/api/send', (rt) =>
    rt.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }),
  );
  await page.locator('.ctx .seg button', { hasText: 'Never' }).click();
  await page.waitForResponse((r) => r.url().includes('/api/send'));
  await page.waitForFunction(() => document.querySelector('.ctx .seg button.on')?.textContent === '✓ 5h');
  check(
    label + ': failed send reverts the quota buttons',
    (await page.locator('.ctx .seg button.on').allInnerTexts()).join('|') === '✓ 5h|✓ 7d',
  );
  await page.unroute('**/api/send');
  await page.keyboard.press('Escape');
  await say(manual, '!quota never'); // the hub is shared by the next viewport
  // greyed resume on the paused + quota-held thread
  await row('Review helper').click();
  await page.waitForSelector('#comp .ib');
  const btn = page.locator('#comp .ib', { hasText: '▶' });
  check(label + ': resume disabled', await btn.isDisabled());
  const line = await page.locator('#comp').locator('xpath=..').innerText();
  check(
    label + ': one status line',
    line.includes('⏳ Held for quota (5h & 7d) · ⏸ Paused: messages are queued (1 held)'),
  );
  await page.screenshot({ path: `${OUT}/quota-hold-resume-${label}.png` });
  // plan without a 5-hour window: no 5h button, 7d state still right
  fs.writeFileSync(
    dir + '/quota.json',
    JSON.stringify({ percentLeft: 70, resetsAt: now + 3 * 86_400_000, windowHours: 168 }),
  );
  await page.reload();
  await page.waitForSelector('.s');
  const btns = await menuShot('Review helper', 'no5h', ['7d']);
  check(label + ': 5h button hidden without a 5-hour window', btns.join('|') === 'Never|✓ 7d');
  await ctx.close();
  fs.writeFileSync(dir + '/quota.json', quotaJson);
}
await browser.close();
await svc.stop();
process.exit(bad ? 1 : 0);
