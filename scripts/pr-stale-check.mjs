// PR feed error indicator check: a throwaway dev hub (PORT, default 18481; fake data, loopback only) with a real PrFeed over a stub feed that
// fails (HTTP 502) twice and then succeeds. Exits 1 unless: the refresh button is normal while the feed is fine, turns the muted red of
// owner variant B (#d9726b text, rgba(217,114,107,.35) border) after the failures with a tooltip that says what failed, since when, how many
// polls, where the chips' data is from, when the next try is and that a click refreshes; the chips stay; one click after the stub recovers
// clears it; on a phone (390 px) the top bar does not change and the Owner menu entry is red with the explanation as its second line.
// Needs playwright-core and Chrome (not part of make check). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/pr-stale-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';
import { PrFeed } from '../src/service/prs.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18481';
const [shotDir] = process.argv.slice(2);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prs-'));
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
  repo: 'acme/widgets',
  number: n,
  url: `https://github.com/acme/widgets/pull/${n}`,
  title: `Widget change ${n}`,
  author: 'agent',
  isDraft: false,
  headSha: 'a'.repeat(40),
  updatedAt: new Date(now - 600_000).toISOString(),
  reviewRequestedFrom: ['owner'],
  checks: [],
  agentReview: { sha: 'a'.repeat(40), findings: 0 },
  ...over,
});
const list = [raw(1), raw(2), raw(3, { isDraft: true }), raw(4, { agentReview: null })];
let failing = false;
const feed = new PrFeed({
  githubUser: 'owner',
  agentUser: 'agent',
  fetch: async () => {
    if (failing) throw new Error('gh failed: gh: HTTP 502');
    return list;
  },
});
hub.prFeed = feed;
let lastPoll = Date.now();
const poll = async () => ((lastPoll = Date.now()), await feed.poll(), hub.publish());
const gap = (page) => page.waitForTimeout(Math.max(0, 5200 - (Date.now() - lastPoll))); // the refresh button starts no poll within 5 s of the last
await poll();

let bad = 0;
const fail = (m) => (bad++, console.log('FAIL ' + m));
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
  await page.waitForFunction(() =>
    [...document.querySelectorAll('#top .chip small')].some((s) => s.textContent === 'Ready'),
  );
  return { ctx, page };
};
const shot = async (page, name, full) => {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  const p = path.join(shotDir, name);
  if (full) await page.screenshot({ path: p });
  else await page.screenshot({ path: p, clip: { x: 0, y: 0, width: page.viewportSize().width, height: 120 } });
  console.log('shot', p);
};
const look = (page) =>
  page.evaluate(() => {
    const b = document.getElementById('prrefresh');
    const s = getComputedStyle(b);
    return {
      bad: b.classList.contains('bad'),
      color: s.color,
      border: s.borderTopColor,
      bg: s.backgroundImage + ' ' + s.backgroundColor,
      title: b.title,
      chips: document.querySelectorAll('#top .chip').length,
      topH: document.getElementById('top').getBoundingClientRect().height,
    };
  });

// ---- desktop ----
let freshTopH;
{
  const { ctx, page } = await open(1280, 800);
  const ok = await look(page);
  console.log('fresh', JSON.stringify({ ...ok, bg: undefined }));
  freshTopH = ok.topH;
  if (ok.bad) fail('button is red while the feed is fine');
  if (ok.color !== 'rgb(139, 147, 161)') fail('base colour changed: ' + ok.color);
  if (!/^Refresh pull requests\nUpdated \d\d:\d\d:\d\d$/.test(ok.title)) fail('healthy tooltip changed: ' + ok.title);
  await shot(page, 'desktop-fresh.png');

  failing = true;
  await poll();
  await poll();
  await page.waitForSelector('#prrefresh.bad', { timeout: 5000 });
  const err = await look(page);
  console.log('error ', JSON.stringify(err));
  if (err.color !== 'rgb(217, 114, 107)') fail('error colour ' + err.color);
  if (err.border !== 'rgba(217, 114, 107, 0.35)') fail('error border ' + err.border);
  if (!/rgba\(217, 114, 107, 0\.08\)/.test(err.bg)) fail('error background ' + err.bg);
  for (const re of [
    /^Refresh pull requests\n/,
    /GitHub returned 502/,
    /Failing since \d\d:\d\d:\d\d, 2 failed polls\./,
    /The chips show data from \d\d:\d\d:\d\d\./,
    /The hub keeps retrying: next try in \d+ s\./,
    /Click to refresh now\./,
  ])
    if (!re.test(err.title)) fail(`tooltip lacks ${re}: ${JSON.stringify(err.title)}`);
  if (err.chips !== ok.chips) fail('chips changed on failure');
  if (Math.abs(err.topH - ok.topH) > 0.5) fail('top bar height changed');
  await page.locator('#prrefresh').hover();
  await page.waitForTimeout(200);
  await shot(page, 'desktop-error.png');

  failing = false;
  await gap(page);
  await page.locator('#prrefresh').click();
  await page.waitForSelector('#prrefresh:not(.bad):not(.spin)', { timeout: 10_000 });
  const back = await look(page);
  if (back.bad || !/Updated/.test(back.title)) fail('indicator not cleared by the next success: ' + back.title);
  console.log('cleared after one success: ok');
  await ctx.close();
}

// ---- phone: top bar unchanged, the Owner entry says it ----
{
  failing = true;
  await new Promise((r) => setTimeout(r, 5200));
  await poll();
  await poll();
  const { ctx, page } = await open(390, 844);
  const h = (await look(page)).topH;
  if (Math.abs(h - freshTopH) > 0.5 && Math.abs(h - 56) > 0)
    console.log('phone top bar height', h, '(desktop fresh', freshTopH + ')');
  await page.locator('#me').click();
  const ent = page.locator('#pmenu .pent.bad', { hasText: 'Refresh pull requests' });
  if ((await ent.count()) !== 1) fail('phone: no red Owner entry');
  else {
    const info = await ent.evaluate((e) => ({
      color: getComputedStyle(e).color,
      why: e.querySelector('.why')?.textContent ?? '',
      visible: !!e.querySelector('.why')?.getBoundingClientRect().height,
    }));
    console.log('phone entry', JSON.stringify(info));
    if (info.color !== 'rgb(217, 114, 107)') fail('phone entry colour ' + info.color);
    if (!/GitHub returned 502/.test(info.why) || !/Click to refresh now/.test(info.why) || !info.visible)
      fail('phone entry explanation missing or hidden: ' + info.why);
  }
  await shot(page, 'phone-owner-menu-error.png', true);
  await ctx.close();
  failing = false;
  await new Promise((r) => setTimeout(r, 5200));
  await poll();
  const c2 = await open(390, 844);
  const topOk = (await look(c2.page)).topH;
  if (Math.abs(topOk - h) > 0.5) fail(`phone top bar differs between fresh (${topOk}) and error (${h})`);
  await c2.page.locator('#me').click();
  if ((await c2.page.locator('#pmenu .pent.bad').count()) !== 0) fail('phone entry still red when fine');
  await shot(c2.page, 'phone-owner-menu-fresh.png', true);
  await c2.ctx.close();
}
await browser.close();
await svc.stop();
console.log(bad ? `FAILED (${bad})` : 'pr stale ok');
process.exit(bad ? 1 : 0);
