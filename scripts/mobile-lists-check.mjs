// Phone-width check for the top-bar controls: seeds a throwaway dev hub (port from PORT, default 18461, fake data, loopback only),
// checks every chip is fully on screen without swiping, taps every chip (PR chips, Schedules, TODOs, CPU, MEM) with touch emulation and fails if its sheet is missing, off-screen,
// wider than the viewport, has rows under 44px or lacks a working close button; also toggles a todo and cancels a schedule by tap.
// Needs playwright-core and Chrome (not part of make check). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/mobile-lists-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18461';
const shotDir = process.argv[2];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-'));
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
const tid = hub.snapshot().sessions[0].id;
for (const t of [
  'Rotate the flat-frame library',
  'Renew the observatory permit with a long reference number 2026-12-22',
])
  hub.todos.add(tid, t);
hub.todos.add('main', 'Back up the capture drive');
hub.schedules.add({
  kind: 'remind',
  threadId: tid,
  due: now + 3_600_000,
  text: 'Check the dome shutter after the rain',
});
hub.schedules.add({
  kind: 'session',
  threadId: 'main',
  due: now + 86_400_000,
  text: 'Nightly stack of the M31 frames',
});
const card = (state, tag, tone, n, title) => ({
  key: `acme/widgets#${n}`,
  url: `https://github.com/acme/widgets/pull/${n}`,
  repo: 'acme/widgets',
  number: n,
  title,
  state,
  tag,
  tone,
  detail: 'updated 6m',
  updatedAt: now - n * 60_000,
});
const cards = [
  card('ready', 'automated-review', 'g', 11, 'fix(web): stop long file names widening the phone layout'),
  card('reviewing', 'running 4m', 'b', 12, 'feat: sheet for every top-bar chip'),
  card('pending', 'queued', 'b', 13, 'docs: phone width rules'),
  card('editing', 'changes requested', 'y', 14, 'refactor: split the board script'),
  card('dismissed', 'dismissed', '', 15, 'build: bump the toolchain'),
];
hub.prFeed = { cards: () => cards };

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const fail = (m) => (bad++, console.log('FAIL', m));
const chipFor = (page, name) =>
  name === 'CPU' || name === 'MEM'
    ? page.locator('#top .hc', { hasText: name })
    : page.locator('#top .chip', { hasText: name }).first();
for (const [w, h] of [
  [390, 844],
  [360, 800],
]) {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.s');
  await page.waitForSelector('#top .hc');
  const shot = async (n) => {
    if (!shotDir) return;
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, `${n}-${w}x${h}.png`) });
  };
  await shot('list');
  // no hidden swipe: every top-bar chip is fully inside the viewport, and the page does not scroll sideways
  const lay = await page.evaluate(() => {
    const chips = [...document.querySelectorAll('#top .chip:not(.use), #top .hc')].map((e) => {
      const r = e.getBoundingClientRect();
      return {
        t: e.textContent.trim().replace(/\s+/g, ' '),
        l: r.left,
        r: r.right,
        top: r.top,
        b: r.bottom,
        h: r.height,
      };
    });
    return {
      chips,
      iw: innerWidth,
      ih: innerHeight,
      sw: document.documentElement.scrollWidth,
      tsw: document.getElementById('top').scrollWidth,
    };
  });
  for (const c of lay.chips) {
    if (c.l < -0.5 || c.r > lay.iw + 0.5 || c.top < 0 || c.b > lay.ih)
      fail(`${w}x${h} chip "${c.t}" not fully visible ${JSON.stringify(c)}`);
    if (c.h < 44) fail(`${w}x${h} chip "${c.t}" under 44px high (${c.h})`);
  }
  if (lay.sw > lay.iw || lay.tsw > lay.iw)
    fail(`${w}x${h} page or top bar scrolls sideways ${lay.sw}/${lay.tsw}/${lay.iw}`);
  for (const n of ['Schedules', 'TODOs']) if (!lay.chips.some((c) => c.t.includes(n))) fail(`${w}x${h} no ${n} chip`);
  console.log(`${w}x${h} chips`, lay.chips.map((c) => `${c.t}@${Math.round(c.top)}`).join(' | '));
  for (const name of ['Dismissed', 'Editing', 'Pending', 'Reviewing', 'Ready', 'Schedules', 'TODOs', 'CPU', 'MEM']) {
    const chip = chipFor(page, name);
    await chip.tap();
    const pop = page.locator('#top .pop');
    try {
      await pop.waitFor({ state: 'visible', timeout: 3000 });
    } catch {
      fail(`${w}x${h} ${name}: no sheet after tap`);
      continue;
    }
    await page.waitForTimeout(400);
    const r = await page.evaluate(() => {
      const p = document.querySelector('#top .pop').getBoundingClientRect();
      const rows = [...document.querySelectorAll('#top .pop .sch, #top .pop .pc, #top .pop .hr, #top .pop .pclose')];
      const wide = [...document.querySelectorAll('#top .pop *')].filter(
        (e) => e.getBoundingClientRect().right > innerWidth + 0.5,
      );
      return {
        l: p.left,
        r: p.right,
        t: p.top,
        b: p.bottom,
        iw: innerWidth,
        ih: innerHeight,
        sw: document.documentElement.scrollWidth,
        short: rows.filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.className),
        wide: wide.length,
        close: !!document.querySelector('#top .pop .pclose'),
      };
    });
    if (r.l < -0.5 || r.r > r.iw + 0.5 || r.t < 0 || r.b > r.ih + 0.5)
      fail(`${w}x${h} ${name}: sheet off-screen ${JSON.stringify(r)}`);
    if (r.sw > r.iw || r.wide)
      fail(`${w}x${h} ${name}: page or sheet content wider than the screen ${JSON.stringify(r)}`);
    if (r.short.length) fail(`${w}x${h} ${name}: touch targets under 44px ${r.short}`);
    if (!r.close) fail(`${w}x${h} ${name}: no close button`);
    console.log(`${w}x${h}`, name, 'sheet', Math.round(r.t), '-', Math.round(r.b));
    if (['Schedules', 'TODOs', 'Ready'].includes(name)) await shot('sheet-' + name.toLowerCase());
    if (name === 'TODOs') {
      const open = () => hub.snapshot().todos.filter((x) => !x.done).length;
      const before = open();
      await page.locator('#top .pop .cb').first().tap();
      await page.waitForTimeout(600);
      if (open() !== before - 1) fail(`${w}x${h} todo tap did not complete it`);
      await shot('sheet-todos-toggled');
      await page.locator('#top .pop .phd input').check(); // show the last hour so the done one can be reopened
      await page.locator('#top .pop .cb', { hasText: '☑' }).first().tap();
      await page.waitForTimeout(600);
      if (open() !== before) fail(`${w}x${h} todo tap did not reopen it`);
    }
    if (name === 'Schedules') {
      const open = () => hub.snapshot().schedules.filter((x) => x.status === 'open').length;
      const before = open();
      await page.locator('#top .pop .sch .x').first().tap();
      await page.waitForTimeout(600);
      if (open() !== before - 1) fail(`${w}x${h} schedule cancel by tap did not work`);
      await page.locator('#top .pop .phd input').check();
      await page.locator('#top .pop .sch .rs').first().tap();
      await page.waitForTimeout(600);
      if (open() !== before) fail(`${w}x${h} schedule restore by tap did not work`);
    }
    // close with the X, then reopen and close by tapping the dimmed page
    await page.locator('#top .pop .pclose').tap();
    await page.waitForTimeout(200);
    if (await pop.count()) fail(`${w}x${h} ${name}: X did not close the sheet`);
    await chip.tap();
    await pop.waitFor({ state: 'visible', timeout: 3000 });
    await page.touchscreen.tap(w / 2, 40);
    await page.waitForTimeout(200);
    if (await pop.count()) fail(`${w}x${h} ${name}: tap outside did not close the sheet`);
  }
  await ctx.close();
}
await browser.close();
await svc.stop();
console.log(bad ? `${bad} problem(s)` : 'all sheets reachable and inside the screen');
process.exit(bad ? 1 : 0);
