// Question card check: in the Ready list an agent/question PR is a red card (red tag, border and tint), a normal one stays green, and the thread row
// has no separate question chip (both count in +N ready). The question card lists first. Throwaway dev hub (PORT, default 18490). Not part of make check.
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
const prs = [card(1, 'automated-review', 'g'), card(2, 'question', 'r')];
const snap = hub.snapshot.bind(hub);
hub.snapshot = () => {
  const s = snap();
  for (const x of s.sessions) if (x.id === id) Object.assign(x, { model: 'sonnet', contextPercent: 20 });
  s.prs = prs.map((c) => ({ ...c, threadName: 'x' }));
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
const chips = await row.locator('.m .tag.rpc').evaluateAll((els) => els.map((e) => e.textContent));
let bad = 0;
const check = (ok, msg) => {
  if (!ok) bad++;
  console.log((ok ? 'ok   ' : 'FAIL ') + msg);
};
check(
  chips.join('|') === '+2 ready',
  'the row counts both in one "+2 ready", no question chip (' + chips.join(' | ') + ')',
);
await page.locator('#top .chip.green').click();
const cards = page.locator('#top .pop .pc');
await cards.nth(1).waitFor();
const look = await cards.evaluateAll((els) =>
  els.map((e) => {
    const cs = getComputedStyle(e);
    const tag = getComputedStyle(e.querySelector('.tag'));
    return {
      t: e.querySelector('.tag').textContent,
      bg: cs.backgroundColor,
      bd: cs.borderLeftColor,
      tg: tag.backgroundColor,
    };
  }),
);
check(
  look[0] && look[0].t === 'question',
  'question card lists first (order: ' + look.map((x) => x.t).join(', ') + ')',
);
const [rd, qn] = [look.find((x) => x.t === 'automated-review'), look.find((x) => x.t === 'question')];
const chan = (c) =>
  c
    .match(/[0-9]+/g)
    .slice(0, 3)
    .map(Number);
const red = (c) => chan(c)[0] > chan(c)[1] && chan(c)[0] > chan(c)[2];
const green = (c) => chan(c)[1] > chan(c)[0] && chan(c)[1] > chan(c)[2];
check(rd && green(rd.bd) && green(rd.tg), 'normal ready card is green (border and tag)');
check(
  qn && red(qn.bd) && red(qn.tg) && red(qn.bg) && !green(qn.bd),
  'question card is red (border, tag, tint), not green',
);
if (shotDir) {
  fs.mkdirSync(shotDir, { recursive: true });
  await page.locator('#top .pop').screenshot({ path: path.join(shotDir, 'list.png') });
}
await browser.close();
await svc.stop?.();
process.exit(bad ? 1 : 0);
