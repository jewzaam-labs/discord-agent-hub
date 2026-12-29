// Fired-alarm check: throwaway dev hub (port 18477, fake data, loopback only). Fires owner reminders (kind remind) and a session item, then asserts and
// photographs: the ringing chip and pin-count chip on the second row (right-justified: bell then pin; the unread count is a small red pill right after the name on line 1), the bg count as a green ⚙ chip after the model, PR labels (+N, green "+N ready") with
// full-word aria-labels, a collapsed group summing them, the pinned section with an alarm above a NEWER pin, and Clear. Desktop and 390px.
// Needs playwright-core and Chrome (not in make check).
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/alarm-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18477';
const shotDir = process.argv[2];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-'));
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
const ids = {};
for (const n of ['pinned messages design', 'review loop: web board', 'schedule fixes', 'Grouped one', 'Grouped two']) {
  await hub.incoming({ threadId: 'main', text: '!new ' + n, origin: 'web' });
  ids[n] = hub.snapshot().sessions.find((s) => s.name === n).id;
}
const [P, R, S, G1, G2] = Object.values(ids);
hub.setGroups([{ id: 'g1', name: 'Hub work', members: [G1, G2] }]);
// pins: an old pin, then a NEWER pin than the alarm will be
hub.addChat({ threadId: P, role: 'assistant', text: 'Run **make check** before saying done.' });
hub.addChat({ threadId: P, role: 'assistant', text: 'Staging DB is ops-stg on the Pi.' });
for (const m of hub.history(P)) if (m.role === 'assistant') hub.setPin(P, m.id, true);
hub.addChat({ threadId: S, role: 'assistant', text: 'unread reply' });
hub.setPin(S, hub.history(S).find((m) => m.role === 'assistant').id, true); // S row shows unread + bell + pin
// the timer may be mid-tick (tick() then returns at once): tick a few times
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await hub.schedules.tick();
    await new Promise((r) => setTimeout(r, 300));
  }
};
hub.setDiscordUp(true); // reminders wait for Discord
const due = now - 1000;
for (const [tid, text] of [
  [P, 'Check the Pi backup finished and the restore drill ran.'],
  [P, 'Renew the `observatory` permit'],
  [S, 'Stand up'],
  [G1, 'Group member reminder one'],
  [G2, 'Group member reminder two'],
])
  hub.schedules.add({ kind: 'remind', threadId: tid, due, text });
hub.schedules.add({ kind: 'session', threadId: R, due, text: 'wake-up is not an alarm' });
await settle();
hub.addChat({ threadId: G1, role: 'assistant', text: 'pin me' });
hub.setPin(G1, hub.history(G1).find((m) => m.role === 'assistant').id, true);
const card = (state, n, threadId) => ({
  key: `acme/widgets#${n}`,
  url: `https://github.com/acme/widgets/pull/${n}`,
  repo: 'acme/widgets',
  number: n,
  title: 'pr ' + n,
  state,
  tag: 'x',
  tone: 'g',
  detail: '',
  updatedAt: now,
  threadId,
});
hub.prFeed = {
  cards: () => [
    card('ready', 1, P),
    card('ready', 2, P),
    card('pending', 3, P),
    card('reviewing', 4, R),
    card('editing', 5, G1),
  ],
};
const snap = hub.snapshot.bind(hub);
hub.snapshot = () => {
  const s = snap();
  for (const x of s.sessions)
    if (x.id === P)
      Object.assign(x, { background: 2, model: 'opus', contextPercent: 31, scheduleCount: 3, todoCount: 3 });
  return s;
};
hub.publish?.();

let bad = 0;
const check = (name, ok) => (console.log(ok ? 'OK  ' : 'FAIL', name), ok || bad++);
if (hub.prefs().alarms?.[R]) check('session item is not an alarm', false);
check(
  'alarms stored: P2 S1 G1 1 G2 1',
  hub.prefs().alarms[P].length === 2 && hub.prefs().alarms[S].length === 1 && hub.prefs().alarms[G1].length === 1,
);
if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
for (const [label, vp, opts] of [
  ['desktop', { width: 1300, height: 800 }, {}],
  ['phone', { width: 390, height: 844 }, { deviceScaleFactor: 2 }],
]) {
  const ctx = await browser.newContext({ viewport: vp, ...opts });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('#side .s');
  const shot = async (name, loc = page) =>
    shotDir && (await loc.screenshot({ path: path.join(shotDir, `${name}-${label}.png`) }));
  const row = (name) => page.locator('#side .s', { hasText: name });
  const prow = row('pinned messages design');
  await page.waitForSelector('#side [data-rp^="alarm:"]');
  const ring = prow.locator('.m [data-rp^="alarm:"]');
  check(
    label + ': ring chip on second line, count 2',
    (await ring.innerText()).trim() === '🔔 2' && (await prow.locator('.tr [data-rp^="alarm:"]').count()) === 0,
  );
  check(
    label + ': 18px chip height',
    Math.abs((await ring.boundingBox()).height - (await prow.locator('.m .tag').first().boundingBox()).height) <= 1,
  );
  const order = await prow
    .locator('.m > *:not(.hidden), .m .mr > *:not(.hidden)')
    .evaluateAll((els) => els.map((e) => e.dataset.rp ?? e.className));
  check(
    label + ': ring before pin chip',
    order.findIndex((x) => x.startsWith('alarm:')) < order.findIndex((x) => x.includes('pnc')),
  );
  const sorder = await row('schedule fixes')
    .locator('.m .mr > *:not(.hidden)')
    .evaluateAll((els) => els.map((e) => e.dataset.rp ?? e.className));
  check(
    label + ': right group is ring chip then pin chip, no unread bubble in it',
    sorder.length === 2 && sorder[0].startsWith('alarm:') && sorder[1].includes('pnc'),
  );
  const srow = row('schedule fixes');
  const pill = srow.locator('.tr > .n + .upill');
  check(
    label + ': unread pill directly after the name on line 1, number only, labelled',
    /^\d+$/.test(await pill.innerText()) &&
      (await pill.getAttribute('aria-label')) === (await pill.innerText()) + ' unread messages' &&
      (await pill.getAttribute('title')) === (await pill.innerText()) + ' unread messages' &&
      (await srow.locator('.n.un').count()) === 1 &&
      (await srow.locator('.m .upill, .m .ub').count()) === 0,
  );
  check(
    label + ': pill hidden exactly when the name is not bold (read)',
    (await prow.locator('.upill.hidden').count()) === ((await prow.locator('.n.un').count()) ? 0 : 1),
  );
  const lastX = () => srow.locator('.m > .mr').evaluate((e) => e.getBoundingClientRect().right);
  const chipX = () => srow.locator('.tr > .tag').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left));
  const [x1, c1] = [await lastX(), await chipX()];
  await pill.evaluate((e) => (e.style.display = 'none'));
  check(
    label + ': chips do not move with or without the pill',
    x1 === (await lastX()) && c1.join() === (await chipX()).join(),
  );
  await pill.evaluate((e) => (e.style.display = ''));
  check(
    label + ': PR labels: green says "+2 ready", others +N, word aria',
    (await prow.locator('.m [data-rp^="ready:"]').innerText()) === '+2 ready' &&
      /2 ready pull requests/.test(await prow.locator('.m [data-rp^="ready:"]').getAttribute('aria-label')),
  );
  check(
    label + ': bg count chip after model, none under dot',
    (await prow.locator('.m .tag.bgc').innerText()) === '⚙ 2' &&
      (await prow.locator('.m .tag.bgc').getAttribute('aria-label')) === '2 background tasks' &&
      (await prow.locator('.dw > *').count()) === 1 &&
      !(await prow.innerText()).includes('bg'),
  );
  check(
    label + ': no chip on rows without alarms',
    (await row('review loop').locator('[data-rp^="alarm:"]').count()) === 0,
  );
  check(label + ': no sideways scroll', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const gh = page.locator('.gh').first();
  if ((await gh.locator('.gc').innerText()) === '▾') await gh.click();
  check(
    label + ': collapsed group header: unread pill right after the name and count',
    (await gh.locator('.gl > .gn + .ub.neutral + .upill').count()) === 1 &&
      (await gh.locator('.upill').innerText()) === (await gh.locator('.upill').getAttribute('title')).split(' ')[0] &&
      /threads? with unread messages$/.test(await gh.locator('.upill').getAttribute('title')),
  );
  check(
    label + ': collapsed group sums alarms 2',
    (await gh.locator('[data-rp^="alarm:"]').innerText()).trim() === '🔔 2',
  );
  await shot('list', page.locator('#side'));
  await gh.locator('[data-rp^="alarm:"]').click();
  await page.locator('.rowpop').waitFor();
  check(label + ': group popup lists 2 alarms', (await page.locator('.rowpop .sch').count()) === 2);
  await shot('group-popup');
  await page.keyboard.press('Escape');
  await prow.locator('.n').click(); // the row centre can land on a chip
  await page.waitForSelector('#pins .pn');
  const items = await page.locator('#pins .pi').evaluateAll((els) => els.map((e) => e.classList.contains('al')));
  check(label + ': alarms first, then pins', items.join() === 'true,true,false,false');
  check(
    label + ': header count 4 + bubble',
    (await page.locator('#pins .gh .ub').innerText()) === '4' &&
      (await page.locator('#pins .abub').innerText()) === '2 alarms',
  );
  check(
    label + ': alarm text rendered, no Jump/Unpin',
    (await page.locator('#pins .al .pa').count()) === 2 &&
      (await page.locator('#pins .al').first().innerText()).includes('Check the Pi backup'),
  );
  await shot('pinned', page.locator('#chat'));
  await page.locator('#pins .al .clr').first().click();
  await page.waitForFunction(() => document.querySelectorAll('#pins .al').length === 1);
  check(label + ': clear removes it, chip count 1', (await ring.innerText()).trim() === '🔔 1');
  await shot('after-clear', page.locator('#chat'));
  await page.locator('#pins .al .clr').first().click();
  await page.waitForFunction(() => document.querySelectorAll('#pins .al').length === 0);
  check(
    label + ': no alarms left: chip gone, pins stay',
    (await prow.locator('[data-rp^="alarm:"]').count()) === 0 && (await page.locator('#pins .pi').count()) === 2,
  );
  // restore for the next view
  hub.schedules.add({
    kind: 'remind',
    threadId: P,
    due: Date.now() - 1000,
    text: 'Check the Pi backup finished and the restore drill ran.',
  });
  hub.schedules.add({ kind: 'remind', threadId: P, due: Date.now() - 1000, text: 'Renew the `observatory` permit' });
  await settle();
  await ctx.close();
}
await browser.close();
await svc.stop?.();
console.log(bad ? `${bad} FAILED` : 'all ok');
process.exit(bad ? 1 : 0);
