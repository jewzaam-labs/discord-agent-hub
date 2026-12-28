// Wrap check: throwaway dev hub (PORT, default 18464), a 140-char todo and a 140-char schedule, headless Chrome on desktop and a 390px phone. Asserts the todos and
// schedules popups show the whole text (no overflow, more than one line) and saves screenshots to OUT. Not part of make check. Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> OUT=<dir> node scripts/todo-wrap-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18464';
const OUT = process.env.OUT ?? os.tmpdir();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const A = svc.hub.snapshot().sessions[0].id;
const LONG =
  '[agent] After weather-service#7, weather-exporter#8, timeOfDay#9 and the nightly-rollup-job land, rerun the whole flat-frame calibration end to end';
svc.hub.todos.add(A, LONG.slice(0, 140));
svc.hub.todos.add(A, 'short one');
svc.hub.schedules.add({
  kind: 'session',
  threadId: A,
  due: now + 3600e3,
  text: LONG.slice(0, 140),
  origin: 'agent',
  createdAt: now,
});
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
for (const [label, vp] of [
  ['desktop', { width: 1400, height: 800 }],
  ['phone', { width: 390, height: 800 }],
]) {
  const ctx = await browser.newContext({ viewport: vp });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  for (const kind of ['todo', 'sched']) {
    await page.goto(`http://127.0.0.1:${PORT}/`); // fresh page: an open popup covers the other chip
    await page.waitForSelector('.s');
    await page.locator('[data-rp="' + kind + ':' + A + '"]').click();
    const tx = page.locator('.sch.wr .tx', { hasText: 'After weather' }).first();
    await tx.waitFor();
    const m = await tx.evaluate((e) => ({
      sw: e.scrollWidth,
      cw: e.clientWidth,
      h: e.getBoundingClientRect().height,
      lh: parseFloat(getComputedStyle(e).lineHeight) || 16,
      t: e.textContent,
    }));
    const ok = m.sw <= m.cw && m.h > m.lh * 1.5 && m.t.length === 140;
    console.log(ok ? 'OK  ' : 'FAIL', kind, label, JSON.stringify(m));
    if (!ok) bad++;
    await page.screenshot({ path: `${OUT}/${kind}-wrap-${label}.png` });
  }
  await ctx.close();
}
await browser.close();
process.exit(bad ? 1 : 0);
