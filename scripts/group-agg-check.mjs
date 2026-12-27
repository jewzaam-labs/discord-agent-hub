// Collapsed-group aggregate chips check: throwaway dev hub (port 18465), desktop + 390px phone. A collapsed group header shows the members' summed
// schedule, todo and PR chips, a click opens the aggregated popup without toggling the fold, an expanded header shows none. Not part of make check.
//   PW_DIR=<dir containing node_modules/playwright-core> OUT=<dir> node scripts/group-agg-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18465';
const OUT = process.env.OUT ?? os.tmpdir();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ga-'));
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
const [A, B] = hub.snapshot().sessions.map((s) => s.id);
hub.todos.add(A, 'Rotate the flat-frame library');
hub.todos.add(A, 'Sort the dark frames');
hub.todos.add(B, 'Back up the capture drive');
for (const [tid, text] of [
  [A, 'Check the dome shutter'],
  [B, 'Remind me about the permit'],
])
  hub.schedules.add({ kind: 'remind', threadId: tid, due: now + 3_600_000, text });
let n = 100;
const card = (threadId, state, title) => ({
  key: `acme/widgets#${++n}`,
  url: `https://github.com/acme/widgets/pull/${n}`,
  repo: 'acme/widgets',
  number: n,
  title,
  state,
  tag: 'automated-review',
  tone: 'g',
  detail: 'updated 6m',
  updatedAt: now - n * 60_000,
  threadId,
});
hub.prFeed = {
  cards: () => [
    card(A, 'ready', 'A ready 1'),
    card(A, 'ready', 'A ready 2'),
    card(B, 'ready', 'B ready 1'),
    card(B, 'pending', 'B pending'),
  ],
};
hub.setGroups([{ id: 'g1', name: 'Other', members: [A, B] }]);

let bad = 0;
const check = (name, ok) => (console.log(ok ? 'OK  ' : 'FAIL', name), ok || bad++);
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
for (const [label, vp] of [
  ['desktop', { width: 1400, height: 800 }],
  ['phone', { width: 390, height: 800 }],
]) {
  const ctx = await browser.newContext({ viewport: vp });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.gh');
  const gh = page.locator('.gh').first();
  const chips = () => gh.locator('button.rpc').allInnerTexts();
  if ((await gh.locator('.gc').innerText()) === '▾') await gh.click(); // collapse
  check(label + ': name not cut', await gh.locator('.gn').evaluate((e) => e.scrollWidth <= e.clientWidth));
  check(label + ': collapsed chips', (await chips()).join('|') === '⏰ 2|☑ 3|+1 pending|+3 ready');
  await gh.locator('[data-rp^="ready:"]').click();
  const pop = page.locator('.rowpop');
  await pop.waitFor();
  const head = await pop.innerText();
  check(
    label + ': popup head',
    head.toLowerCase().includes('other: ready (3)') && head.includes('A ready 1') && head.includes('B ready 1'),
  );
  check(label + ': click did not unfold', (await gh.locator('.gc').innerText()) === '▸');
  await page.screenshot({ path: `${OUT}/group-agg-${label}.png` });
  await page.keyboard.press('Escape');
  await pop.waitFor({ state: 'detached' });
  await gh.screenshot({ path: `${OUT}/group-agg-header-${label}.png` });
  await gh.locator('[data-rp^="todo:"]').click();
  check(label + ': todo popup', (await pop.innerText()).toLowerCase().includes('other: todos (3)'));
  await page.keyboard.press('Escape');
  await pop.waitFor({ state: 'detached' });
  await gh.locator('.gc').click(); // expand
  await page.locator('.gh .gc', { hasText: '▾' }).first().waitFor();
  check(label + ': expanded no chips', (await gh.locator('.gagg').count()) === 0);
  await ctx.close();
}
await browser.close();
process.exit(bad ? 1 : 0);
