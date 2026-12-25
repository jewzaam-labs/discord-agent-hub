// Row-chip popups check: seeds a throwaway dev hub (port 18463, fake data, loopback only), then on desktop and a 390px phone clicks each chip kind in
// the thread list and asserts the popup lists only that thread's items (counts match the chip), the thread selection does not change, outside click and
// Escape close it, and a card action and todo toggle work. Screenshots go to the optional shot dir. Needs playwright-core and Chrome (not in make check).
//   VIEW=desktop|phone (run both) PW_DIR=<dir containing node_modules/playwright-core> node scripts/row-popups-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT ?? '18463');
const shotDir = process.argv[2];

const { startDev } = await import(pathToFileURL(path.resolve('testkit/dev-main.ts')).href);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', String(PORT)]);
const hub = svc.hub;
const [A, B] = hub.snapshot().sessions.map((s) => s.id);
for (const t of ['Rotate the flat-frame library', 'Renew the observatory permit', 'Sort the dark frames'])
  hub.todos.add(A, t);
hub.todos.add(B, 'Back up the capture drive');
hub.todos.add('main', 'Order a new focuser');
for (const [tid, text] of [
  [A, 'Check the dome shutter after the rain'],
  [A, 'Stack the M31 frames'],
  [B, 'Remind me about the permit'],
  ['main', 'Nightly backup'],
])
  hub.schedules.add({ kind: 'remind', threadId: tid, due: now + 3_600_000, text });
let n = 100;
const card = (threadId, state, tag, tone, title) => {
  n++;
  return {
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
    threadId,
  };
};
const cards = [
  ...[1, 2, 3, 4, 5].map((i) => card(A, 'ready', 'automated-review', 'g', `fix(web): thread A ready PR ${i}`)),
  card(A, 'dismissed', 'no auto review', 'y', 'feat: thread A PR the review skips'),
  card(A, 'dismissed', 'dismissed', '', 'feat: thread A dismissed on purpose'),
  card(A, 'editing', 'changes requested', 'y', 'refactor: thread A editing'),
  card(B, 'ready', 'automated-review', 'g', 'fix: thread B ready PR 1'),
  card(B, 'ready', 'automated-review', 'g', 'fix: thread B ready PR 2'),
  card(B, 'pending', 'waiting', 'y', 'feat: thread B pending 1'),
  card(B, 'pending', 'waiting', 'y', 'feat: thread B pending 2'),
  card(A, 'pending', 'waiting', 'y', 'feat: thread A pending'),
  card(B, 'reviewing', 'running 4m', 'b', 'feat: thread B under review'),
  card(undefined, 'ready', 'automated-review', 'g', 'docs: PR without a thread'),
];
hub.prFeed = { cards: () => cards };

let bad = 0;
const fail = (m) => (bad++, console.log('FAIL', m));
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const VIEWS = [
  ['desktop', { width: 1400, height: 900 }, {}],
  ['phone', { width: 390, height: 844 }, { deviceScaleFactor: 3, hasTouch: true, isMobile: true }],
];
// the checks change the data (late PR, completed todo): each view needs a fresh hub, so run once per VIEW=desktop|phone
for (const [vn, viewport, opts] of VIEWS.filter((v) => !process.env.VIEW || v[0] === process.env.VIEW)) {
  const ctx = await browser.newContext({ viewport, ...opts });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('#side button.rpc');
  const shot = async (name) => {
    if (!shotDir) return;
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, `${name}-${vn}.png`) });
  };
  const click = (el) => (opts.hasTouch ? el.tap() : el.click());
  const sel = () => page.evaluate(() => document.querySelector('#side .s.sel')?.textContent ?? '');
  const row = (id) => page.locator('#side .s', { has: page.locator(`[data-rp$=":${id}"]`) });
  const chip = (kind, id) => page.locator(`#side [data-rp="${kind}:${id}"]`);
  const pop = page.locator('.rowpop');
  const topReady = Number(
    await page.locator('#top .chip.g b, #top .chip:has(small:text("Ready")) b').first().textContent(),
  );
  console.log(vn, 'top-bar Ready', topReady);

  // chip heights stay 18px; chips are keyboard buttons with an aria-label
  const hs = await page
    .locator('#side button.rpc')
    .evaluateAll((els) => els.map((e) => [e.getBoundingClientRect().height, e.getAttribute('aria-label')]));
  const tagH = await page
    .locator('#side .s .m .tag:not(button)')
    .first()
    .evaluate((e) => e.getBoundingClientRect().height);
  for (const [h, a] of hs)
    if (Math.abs(h - tagH) > 0.6 || !a) fail(`${vn} chip height ${h} vs tag ${tagH} or no aria-label (${a})`);

  // pending label is yellow, and the labels follow the top-bar order edit, pending, review, ready
  const order = await page.evaluate((id) => {
    const r = [...document.querySelectorAll(`#side [data-rp$=":${id}"]`)].map((e) => e.dataset.rp.split(':')[0]);
    return r.filter((k) => ['editing', 'pending', 'reviewing', 'ready'].includes(k)).join(',');
  }, B);
  if (order !== 'pending,reviewing,ready') fail(`${vn} label order for B is ${order}`);
  if (!(await chip('pending', B).evaluate((e) => e.classList.contains('y')))) fail(`${vn} pending label is not yellow`);

  const before = await sel();
  const cases = [
    ['ready', A, 5, 'Ready'],
    ['editing', A, 1, 'Editing'],
    ['ready', B, 2, 'Ready'],
    ['pending', B, 2, 'Pending'],
    ['pending', A, 1, 'Pending'],
    ['reviewing', B, 1, 'Reviewing'],
    ['sched', A, 2, 'Schedules'],
    ['todo', A, 3, 'TODOs'],
    ['todo', 'main', 1, 'TODOs'],
    ['ready', 'main', 1, 'Ready'],
  ];
  for (const [kind, id, count, label] of cases) {
    const c = chip(kind, id);
    const shown = (await c.textContent()).trim();
    if (!new RegExp('\\b' + count + '\\b').test(shown))
      fail(`${vn} ${kind}:${id} chip says "${shown}", expected ${count}`);
    await click(c);
    await pop.waitFor({ state: 'visible', timeout: 3000 });
    const head = (await pop.locator('.phd b').first().textContent()).trim();
    const items = await pop.locator(kind === 'sched' || kind === 'todo' ? '.sch' : '.pc').count();
    if (items !== count) fail(`${vn} ${kind}:${id} popup has ${items} items, chip says ${count}`);
    if (!head.endsWith(`${label} (${count})`)) fail(`${vn} ${kind}:${id} header "${head}"`);
    if ((await sel()) !== before) fail(`${vn} ${kind}:${id} click changed the selected thread`);
    const box = await pop.boundingBox();
    if (box.x < -1 || box.x + box.width > viewport.width + 1)
      fail(`${vn} ${kind}:${id} popup off-screen ${JSON.stringify(box)}`);
    if (kind === 'ready' && id === A) {
      const other = await pop.locator('.pc b').allTextContents();
      if (new Set(other).size !== count) fail(`${vn} ready:A duplicate cards`);
      if (topReady <= count) fail(`${vn} top-bar Ready ${topReady} should exceed ${count}`);
      if (
        (await pop.locator('.pc', { hasText: 'thread B' }).count()) ||
        (await pop.locator('.pc', { hasText: 'without a thread' }).count())
      )
        fail(`${vn} ready:A shows other threads' PRs`);
      await shot('ready-popup');
    }
    if (kind === 'todo' && id === A) await shot('todo-popup');
    if (kind === 'sched' && id === A) await shot('schedule-popup');
    if (kind === 'ready' && id === 'main') await shot('hub-main-popup');
    // a second click on the same chip closes (on a phone the panel covers the chip: the X does)
    await click(opts.hasTouch ? pop.locator('.pclose') : c);
    await page.waitForTimeout(150);
    if (await pop.count()) fail(`${vn} ${kind}:${id} second click did not close`);
  }

  // outside click and Escape close
  await click(chip('ready', B));
  await pop.waitFor({ state: 'visible' });
  await page.mouse.click(viewport.width - 5, viewport.height - 5);
  await page.waitForTimeout(150);
  if (await pop.count()) fail(`${vn} outside click did not close`);
  await click(chip('ready', B));
  await pop.waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  if (await pop.count()) fail(`${vn} Escape did not close`);

  // stays correct on a feed update: add a ready PR for B while open
  await click(chip('ready', B));
  await pop.waitFor({ state: 'visible' });
  cards.push(card(B, 'ready', 'automated-review', 'g', 'fix: thread B ready PR 3 (late)'));
  hub.todos.add('main', 'poke the feed'); // any state change pushes
  await page.evaluate(() => fetch('/api/state').catch(() => 0));
  await page
    .waitForFunction(() => document.querySelectorAll('.rowpop .pc').length === 3, null, { timeout: 40000 })
    .catch(() => fail(`${vn} popup did not pick up a feed update (${'pc'})`));
  await page.keyboard.press('Escape');

  // card action: Manual popup: the no-auto-review card has no action, the dismissed card has Restore
  const tpop = page.locator('#top .pop');
  const manual = page.locator('#top .chip:has(small:text("Manual"))');
  if (opts.isMobile) {
    // the phone top bar hides Manual like it hid Dismissed
    if (await manual.first().isVisible()) fail(`${vn} Manual chip visible on phone`);
  } else if (!(await manual.count())) fail(`${vn} no Manual chip in the top bar`);
  else {
    await click(manual.first());
    await tpop.waitFor({ state: 'visible' });
    const mc = tpop.locator('.pc', { hasText: 'the review skips' });
    if (!(await mc.count())) fail(`${vn} no-auto-review card missing in Manual`);
    else if (await mc.locator('.x, .rs').count()) fail(`${vn} no-auto-review card has an action button`);
    await shot('manual-popup');
    const dc = tpop.locator('.pc', { hasText: 'dismissed on purpose' });
    if (!(await dc.count())) fail(`${vn} dismissed card missing in Manual`);
    else if (!/restore/i.test((await dc.locator('.rs').allInnerTexts()).join(' ')))
      fail(`${vn} dismissed card has no Restore`);
    await page.keyboard.press('Escape');
  }

  // todo toggle from the row popup
  const open = () => hub.snapshot().todos.filter((x) => !x.done && x.threadId === A).length;
  const t0 = open();
  await click(chip('todo', A));
  await pop.waitFor({ state: 'visible' });
  await click(pop.locator('.cb').first());
  await page.waitForTimeout(800);
  if (open() !== t0 - 1) fail(`${vn} todo toggle did not complete the todo`);
  await ctx.close();
}
await browser.close();
await svc.stop();
console.log(bad ? `${bad} FAILED` : 'row-popups OK');
process.exit(bad ? 1 : 0);
