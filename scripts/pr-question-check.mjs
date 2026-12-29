// Question chip check: a row with one ready and one question PR shows a green "+1 ready" and a separate red "+1 question" right after it,
// at the same height; the collapsed group header sums them the same way. Throwaway dev hub (PORT, default 18490). Not part of make check.
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/pr-question-check.mjs [shotDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18490';
const [shotDir] = process.argv.slice(2);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-'));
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
await hub.incoming({ threadId: 'main', text: '!new Question row', origin: 'web' });
const id = hub.snapshot().sessions.find((s) => s.name === 'Question row').id;
const card = (n, tag, tone) => ({
  key: `acme/widgets#${n}`,
  url: `https://github.com/acme/widgets/pull/${n}`,
  repo: 'acme/widgets',
  number: n,
  title: 'pr ' + n,
  state: 'ready',
  tag,
  tone,
  detail: '',
  updatedAt: now,
  threadId: id,
});
const cards = [card(1, 'automated-review', 'g'), card(2, 'question', 'r')];
const snap = hub.snapshot.bind(hub);
hub.snapshot = () => {
  const s = snap();
  for (const x of s.sessions) if (x.id === id) Object.assign(x, { model: 'sonnet', contextPercent: 20 });
  s.prs = cards.map((c) => ({ ...c, threadName: 'x' }));
  return s;
};
hub.publish?.();
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 3 });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`);
const row = page.locator('.s', { hasText: 'Question row' });
await row.locator('.m .tag.rpc').first().waitFor();
const chips = await row.locator('.m .tag.rpc').evaluateAll((els) =>
  els.map((e) => ({
    t: e.textContent,
    c: e.className,
    h: e.getBoundingClientRect().height,
    bg: getComputedStyle(e).backgroundColor,
  })),
);
const ready = chips.findIndex((c) => c.t === '+1 ready');
const q = chips.findIndex((c) => c.t === '+1 question');
let bad = 0;
const check = (ok, msg) => {
  if (!ok) bad++;
  console.log((ok ? 'ok   ' : 'FAIL ') + msg);
};
check(ready >= 0 && q === ready + 1, `"+1 ready" then "+1 question" (${chips.map((c) => c.t).join(' | ')})`);
check(
  q >= 0 && chips[q].c.split(' ').includes('r') && !chips[ready].c.split(' ').includes('r'),
  'question chip red, ready chip not',
);
check(q >= 0 && Math.abs(chips[q].h - chips[ready].h) < 1, 'same chip height');
await row.locator('.m .tag.rpc', { hasText: '+1 question' }).click();
check((await page.locator('.rowpop .pc.r').count()) === 1, 'question popup lists the red card');
if (shotDir) {
  fs.mkdirSync(shotDir, { recursive: true });
  await row.locator('.m .tag.rpc', { hasText: '+1 question' }).click(); // close popup
  await row.screenshot({ path: path.join(shotDir, 'row-ready-question.png') });
}
await browser.close();
await svc.stop?.();
process.exit(bad ? 1 : 0);
