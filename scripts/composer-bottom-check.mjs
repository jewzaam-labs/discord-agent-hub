// Composer-at-bottom check: throwaway dev hub (port 18481, fake data, loopback only). For an empty, a short, a long and a pinned thread, at 1300x800 and 360 wide,
// asserts the composer's bottom sits at the chat pane's bottom, the messages area fills the rest, and a long chat stays scrolled to the end.
// Needs playwright-core and Chrome (not in make check).
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/composer-bottom-check.mjs [shotDir] [tag]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18481';
const shotDir = process.argv[2];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-'));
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
const mk = async (name, n, pin) => {
  await hub.incoming({ threadId: 'main', text: '!new ' + name, origin: 'web' });
  const id = hub.snapshot().sessions.find((s) => s.name === name).id;
  for (let i = 0; i < n; i++)
    hub.addChat({
      threadId: id,
      role: i % 2 ? 'user' : 'assistant',
      text: `message ${i} ` + 'text '.repeat(n < 10 ? 2 : i % 7 ? 5 : 60),
    });
  if (pin) hub.setPin(id, hub.history(id).find((m) => m.role === 'assistant').id, true);
};
await mk('empty', 0);
await mk('few', 4);
await mk('long', 60);
await mk('pinned', 4, true);

let bad = 0;
const check = (name, ok) => (console.log(ok ? 'OK  ' : 'FAIL', name), ok || bad++);
if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
for (const [w, hgt] of [
  [1300, 800],
  [360, 740],
]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: hgt } });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('#side .s');
  for (const name of ['empty', 'few', 'long', 'pinned']) {
    // phones show the list and the chat as separate screens: reload to get the list back
    await page.goto(`http://127.0.0.1:${PORT}/`);
    await page.waitForSelector('#side .s');
    await page.locator('#side .s', { hasText: name }).first().click();
    await page.waitForSelector('#comp');
    await page.waitForTimeout(400);
    const r = await page.evaluate(() => {
      const c = document.getElementById('chat').getBoundingClientRect();
      const p = document.getElementById('comp').getBoundingClientRect();
      const m = document.getElementById('msgs');
      const bx = document.querySelector('#comp .box').getBoundingClientRect();
      return {
        boxGap: c.bottom - bx.bottom,
        msgsEnd: p.top - m.getBoundingClientRect().bottom,
        gap: c.bottom - p.bottom,
        msgsH: m.clientHeight,
        chatH: c.height,
        atEnd: m.scrollHeight - m.scrollTop - m.clientHeight,
      };
    });
    const tag = `${w}px ${name}`;
    check(`${tag}: composer at chat bottom (gap ${r.gap.toFixed(1)})`, Math.abs(r.gap) <= 3);
    check(`${tag}: composer box near chat bottom (${r.boxGap.toFixed(1)})`, r.boxGap < 30);
    check(`${tag}: messages area ends at composer (${r.msgsEnd.toFixed(1)})`, Math.abs(r.msgsEnd) <= 2);
    check(`${tag}: messages fill the pane (${r.msgsH} of ${r.chatH})`, r.msgsH > 150);
    if (name === 'long') {
      // a thread opened on its "New" line is not at the end; scroll there, then a new message must keep the view at the end
      await page.evaluate(() => {
        const m = document.getElementById('msgs');
        m.scrollTop = m.scrollHeight;
      });
      hub.addChat({
        threadId: hub.snapshot().sessions.find((x) => x.name === 'long').id,
        role: 'assistant',
        text: 'late message',
      });
      await page.waitForTimeout(500);
      const end = await page.evaluate(() => {
        const m = document.getElementById('msgs');
        return m.scrollHeight - m.scrollTop - m.clientHeight;
      });
      check(`${tag}: scrolls, and a new message keeps the end in view (${end})`, end < 5);
    }
    if (shotDir && w === 1300 && (name === 'few' || name === 'empty'))
      await page.locator('#chat').screenshot({ path: path.join(shotDir, `${process.argv[3] ?? 'after'}-${name}.png`) });
  }
  await ctx.close();
}
await browser.close();
await svc.stop?.();
console.log(bad ? `${bad} FAILED` : 'all ok');
process.exit(bad ? 1 : 0);
