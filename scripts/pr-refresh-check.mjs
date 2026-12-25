// PR refresh button check: a throwaway dev hub (PORT, default 18480; fake data, loopback only) with a real PrFeed over a stub PR list (served 1.5 s late).
// Seeds stale PRs, "merges" one in the stub, clicks the top-bar refresh button and exits 1 unless: the button spins and is disabled while the poll runs,
// the chip counts then drop, the button is enabled again, a click inside 5 s starts no new poll (throttled), and on a phone the button adds no row,
// no height and no sideways overflow to the top bar (when it does not fit the check says so and the Owner popup entry must exist instead).
// Needs playwright-core and Chrome (not part of make check). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/pr-refresh-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';
import { PrFeed } from '../src/service/prs.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18480';
const [shotDir] = process.argv.slice(2);
const DELAY = 1500;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-'));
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

const raw = (n, over = {}) => ({
  repo: 'jewzaam-labs/widgets',
  number: n,
  url: `https://github.com/jewzaam-labs/widgets/pull/${n}`,
  title: `Widget change ${n}`,
  author: 'agent',
  isDraft: false,
  headSha: 'a'.repeat(40),
  updatedAt: new Date(now - 600_000).toISOString(),
  reviewRequestedFrom: ['owner'],
  checks: [],
  agentReview: { sha: 'a'.repeat(40), findings: 0 }, // clean review of the head, owner asked: Ready
  ...over,
});
let list = [raw(1), raw(2), raw(3), raw(4, { isDraft: true }), raw(5, { agentReview: null })];
let fetches = 0;
const feed = new PrFeed({
  githubUser: 'owner',
  agentUser: 'agent',
  fetch: async () => (fetches++, await new Promise((r) => setTimeout(r, DELAY)), list),
});
hub.prFeed = feed;
await feed.poll();
hub.publish();
const staleAt = Date.now();

let bad = 0;
const fail = (m) => (bad++, console.log('FAIL ' + m));
const counts = (page) =>
  page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll('#top .chip')].map((c) => [
        c.querySelector('small')?.textContent,
        c.querySelector('b')?.textContent,
      ]),
    ),
  );
const shot = async (page, name) => {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({
    path: path.join(shotDir, name),
    clip: { x: 0, y: 0, width: page.viewportSize().width, height: 120 },
  });
};

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const open = async (w, h) => {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    deviceScaleFactor: 2,
    hasTouch: w < 600,
    isMobile: w < 600,
  });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('#top .chip', { state: 'attached' });
  return { ctx, page };
};

// ---- desktop ----
{
  const { ctx, page } = await open(1280, 800);
  await page.waitForFunction(() =>
    [...document.querySelectorAll('#top .chip small')].some((s) => s.textContent === 'Ready'),
  );
  const before = await counts(page);
  console.log('before', JSON.stringify(before));
  if (before.Ready !== '3') fail(`expected 3 Ready before, got ${before.Ready}`);
  const btn = page.locator('#prrefresh');
  if ((await btn.count()) !== 1) fail('no refresh button');
  const title = await btn.getAttribute('title');
  console.log('tooltip:', JSON.stringify(title));
  if (!/^Refresh pull requests\nUpdated \d\d:\d\d:\d\d/.test(title ?? ''))
    fail('tooltip does not read "Refresh pull requests / Updated hh:mm:ss"');
  const box = await btn.boundingBox();
  const chipBox = await page.locator('#top .chip').first().boundingBox();
  if (Math.abs(box.y + box.height / 2 - (chipBox.y + chipBox.height / 2)) > 1.5)
    fail('button not centred with the chips');
  const topH = await page.evaluate(() => document.getElementById('top').getBoundingClientRect().height);
  const topHNo = await page.evaluate(() => {
    const b = document.getElementById('prrefresh');
    b.style.display = 'none';
    const h = document.getElementById('top').getBoundingClientRect().height;
    b.style.display = '';
    return h;
  });
  console.log('desktop top bar height', topH, 'without button', topHNo);
  if (Math.abs(topH - topHNo) > 0.5) fail('button changes the desktop top bar height');
  await shot(page, 'desktop-topbar.png');

  list = list.filter((p) => p.number !== 2); // #2 is merged on GitHub
  const wait = 5200 - (Date.now() - staleAt);
  if (wait > 0) await page.waitForTimeout(wait); // past the 5 s gap since the seeding poll
  const f0 = fetches;
  await btn.click();
  await page.waitForSelector('#prrefresh.spin');
  if (!(await page.locator('#prrefresh').isDisabled())) fail('button not disabled while refreshing');
  await page.waitForTimeout(400);
  await shot(page, 'desktop-spinning.png');
  await page.locator('#prrefresh:not(.spin)').waitFor({ timeout: 10_000 });
  if (await page.locator('#prrefresh').isDisabled()) fail('button still disabled after the refresh');
  const after = await counts(page);
  console.log('after ', JSON.stringify(after), 'fetches', fetches - f0);
  if (after.Ready !== '2') fail(`expected 2 Ready after the merge, got ${after.Ready}`);
  if (fetches - f0 !== 1) fail(`expected 1 poll for the click, got ${fetches - f0}`);
  const t2 = await page.locator('#prrefresh').getAttribute('title');
  if (!/Updated \d\d:\d\d:\d\d/.test(t2 ?? '')) fail('tooltip lost its time');
  await shot(page, 'desktop-after.png');

  await page.locator('#prrefresh').click(); // inside 5 s of the last poll: no new poll
  await page.waitForTimeout(600);
  if (fetches - f0 !== 1) fail('a click within 5 s started another poll');
  console.log('throttled click started no poll: ok');
  await ctx.close();
}

// ---- phone: the button must not change the top bar ----
for (const [w, h] of [
  [390, 844],
  [360, 800],
]) {
  const { ctx, page } = await open(w, h);
  await page.waitForFunction(() =>
    [...document.querySelectorAll('#top .chip small')].some((s) => s.textContent === 'Ready'),
  );
  const m = await page.evaluate(() => {
    const top = document.getElementById('top');
    const b = document.getElementById('prrefresh');
    const read = () => ({ h: top.getBoundingClientRect().height, over: top.scrollWidth - top.clientWidth });
    const withBtn = { ...read(), shown: getComputedStyle(b).display !== 'none' };
    b.style.display = 'none';
    const without = read();
    b.style.display = '';
    return { withBtn, without };
  });
  console.log(`phone ${w}`, JSON.stringify(m));
  if (m.withBtn.shown && (Math.abs(m.withBtn.h - m.without.h) > 0.5 || (m.withBtn.over > 0 && m.without.over <= 0)))
    fail(`phone ${w}: the top-bar button changes the top bar (height or sideways scroll)`);
  if (!m.withBtn.shown) {
    // hidden in the top bar: the Owner popup carries it
    await page.locator('#me').click();
    const ent = page.locator('#pmenu .pent', { hasText: 'Refresh pull requests' });
    if ((await ent.count()) !== 1) fail(`phone ${w}: no Owner popup entry`);
    if (w === 390) await page.screenshot({ path: shotDir ? path.join(shotDir, 'phone-owner-popup.png') : undefined });
  }
  await ctx.close();
}
await browser.close();
await svc.stop();
console.log(bad ? `FAILED (${bad})` : 'pr refresh ok');
process.exit(bad ? 1 : 0);
