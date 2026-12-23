// Phone-width check for Schedules and TODOs: seeds throwaway dev hubs (this checkout on PORT, default 18461; the main checkout on PORT+1 as the
// baseline; fake data, loopback only), asserts the phone top bar is unchanged from main (no Dismissed/Schedules/TODOs/CPU/MEM, same height),
// then with touch emulation opens the Owner popup, taps Schedules and TODOs and fails if the bottom sheet is missing, off-screen, wider than the
// viewport, has rows under 44px or lacks a working close button (X and tap outside); also toggles a todo and cancels/restores a schedule by tap.
// Needs playwright-core and Chrome (not part of make check). MAIN_DIR = a checkout of main (default: the repo root above .worktrees). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/mobile-lists-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT ?? '18461');
const MAIN_DIR = process.env.MAIN_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const shotDir = process.argv[2];

async function boot(root, port) {
  const { startDev } = await import(pathToFileURL(path.join(root, 'testkit/dev-main.ts')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-'));
  fs.mkdirSync(dir + '/state/out', { recursive: true });
  fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
  const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  fs.writeFileSync(
    dir + '/state/sessions.json',
    JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
  );
  const svc = await startDev(['--config-dir', dir, '--port', String(port)]);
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
  return { svc, hub, tok, port };
}

const VIEWS = [
  [390, 844],
  [360, 800],
];
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const fail = (m) => (bad++, console.log('FAIL', m));
const phonePage = async (b, w, h) => {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  await ctx.addCookies([{ name: 'hub_session', value: b.tok, url: `http://127.0.0.1:${b.port}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${b.port}/`);
  await page.waitForSelector('.s');
  await page.waitForSelector('#top .chip.rdy, #top .chip:not(.dism)');
  return { ctx, page };
};
const topInfo = (page) =>
  page.evaluate(() => {
    const vis = (sel) => [...document.querySelectorAll(sel)].some((e) => e.getClientRects().length);
    return {
      h: document.getElementById('top').getBoundingClientRect().height,
      dism: vis('#top .chip.dism'),
      sg: vis('#top .sg'),
      host: vis('#top .host'),
      chips: [...document.querySelectorAll('#top .chip')]
        .filter((e) => e.getClientRects().length)
        .map((e) => {
          const r = e.getBoundingClientRect();
          return `${e.textContent.trim().replace(/\s+/g, ' ')}@${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)}x${Math.round(r.height)}`;
        })
        .join(' | '),
    };
  });

// baseline: the phone top bar on main
const mainBoot = await boot(MAIN_DIR, PORT + 1);
const base = {};
for (const [w, h] of VIEWS) {
  const { ctx, page } = await phonePage(mainBoot, w, h);
  base[w] = await topInfo(page);
  await ctx.close();
}
await mainBoot.svc.stop();

const b = await boot(process.cwd(), PORT);
const hub = b.hub;
for (const [w, h] of VIEWS) {
  const { ctx, page } = await phonePage(b, w, h);
  const shot = async (n) => {
    if (!shotDir) return;
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, `${n}-${w}x${h}.png`) });
  };
  await shot('list');
  // the top bar is exactly main's: same height and chips, nothing re-shown
  const t = await topInfo(page);
  if (t.dism || t.sg || t.host) fail(`${w} top bar shows dismissed/schedules/todos/host ${JSON.stringify(t)}`);
  if (t.h !== base[w].h || t.chips !== base[w].chips)
    fail(`${w} top bar differs from main: ${t.h} ${t.chips} vs ${base[w].h} ${base[w].chips}`);
  console.log(`${w}x${h} top bar`, t.h, 'px (main', base[w].h, ')', t.chips);

  for (const [name, kind] of [
    ['Schedules', 'sched'],
    ['TODOs', 'todo'],
  ]) {
    const pop = page.locator('#top .pop');
    const openMenu = async () => {
      await page.locator('#me').tap();
      await page.locator('#pmenu .pent', { hasText: name }).waitFor({ state: 'visible', timeout: 3000 });
    };
    await openMenu();
    const ents = await page.locator('#pmenu .pent').allTextContents();
    console.log(`${w}x${h} owner menu entries`, ents.join(' | '));
    if (ents.length !== 2) fail(`${w} owner menu entries: ${ents}`);
    if (kind === 'sched') await shot('owner-menu');
    await page.locator('#pmenu .pent', { hasText: name }).tap();
    try {
      await pop.waitFor({ state: 'visible', timeout: 3000 });
    } catch {
      fail(`${w}x${h} ${name}: no sheet after tap`);
      continue;
    }
    await page.waitForTimeout(400);
    if (await page.locator('#pmenu .pent').count()) fail(`${w}x${h} ${name}: owner menu still open`);
    const r = await page.evaluate(() => {
      const p = document.querySelector('#top .pop').getBoundingClientRect();
      const rows = [...document.querySelectorAll('#top .pop .sch, #top .pop .pclose')];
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
    if (r.b - r.t > r.ih * 0.75 + 1) fail(`${w}x${h} ${name}: sheet taller than 75%`);
    if (r.sw > r.iw || r.wide) fail(`${w}x${h} ${name}: content wider than the screen ${JSON.stringify(r)}`);
    if (r.short.length) fail(`${w}x${h} ${name}: touch targets under 44px ${r.short}`);
    if (!r.close) fail(`${w}x${h} ${name}: no close button`);
    console.log(`${w}x${h}`, name, 'sheet', Math.round(r.t), '-', Math.round(r.b));
    await shot('sheet-' + kind);
    if (kind === 'todo') {
      const open = () => hub.snapshot().todos.filter((x) => !x.done).length;
      const before = open();
      await page.locator('#top .pop .cb').first().tap();
      await page.waitForTimeout(600);
      if (open() !== before - 1) fail(`${w}x${h} todo tap did not complete it`);
      await page.locator('#top .pop .phd input').check(); // show the last hour so the done one can be reopened
      await page.locator('#top .pop .cb', { hasText: '☑' }).first().tap();
      await page.waitForTimeout(600);
      if (open() !== before) fail(`${w}x${h} todo tap did not reopen it`);
    } else {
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
    await openMenu();
    await page.locator('#pmenu .pent', { hasText: name }).tap();
    await pop.waitFor({ state: 'visible', timeout: 3000 });
    await page.touchscreen.tap(w / 2, 40);
    await page.waitForTimeout(200);
    if (await pop.count()) fail(`${w}x${h} ${name}: tap outside did not close the sheet`);
  }
  await ctx.close();
}
await browser.close();
await b.svc.stop();
console.log(
  bad ? `${bad} problem(s)` : 'top bar unchanged; both sheets reachable from the Owner menu and inside the screen',
);
process.exit(bad ? 1 : 0);
