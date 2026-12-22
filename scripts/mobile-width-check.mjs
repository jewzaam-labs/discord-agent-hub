// Phone-width regression check: seeds a throwaway dev hub (port from PORT, default 18460, fake data, loopback only),
// opens a thread full of wide content in headless Chrome at phone sizes and fails if the page is wider than the screen.
// Needs playwright-core and Chrome (not part of make check). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/mobile-width-check.mjs [shotDir] [tag]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18460';
const [shotDir, tag = 'shot'] = process.argv.slice(2);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const out = fs.realpathSync(dir + '/state/out');
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
fs.writeFileSync(out + '/a-rather-long-screenshot-file-name-for-the-chip-2026-12-22.png', png);
fs.writeFileSync(out + '/report-with-a-really-long-file-name-that-keeps-going-and-going.pdf', '%PDF-1.1');
fs.writeFileSync(out + '/b.zip', 'PK');
const fl = fs
  .readdirSync(out)
  .map((n) => ({ name: n, path: path.join(out, n), size: fs.statSync(path.join(out, n)).size }));

const URL200 =
  'https://github.com/thelenorith/discord-agent-hub/pull/76/files?diff=split&w=1&' + 'utm_source=phone-'.repeat(9);
const LONG = 'x'.repeat(120) + 'ABCDEFGHIJ'.repeat(6);
const text = [
  'The throttle fix is pushed to #76 (head `3c178e7`). All three review threads are resolved and the PR is ready again.',
  '',
  '- **Tests:** a new test covers one join and one log line across repeated requests, a rerun when a part arrives, and a new log after 61 seconds.',
  '- **Docs:** `docs/operations.md` and `src/web/public/board.css` changed, plus a very long inline code span `' +
    'abcdefghij'.repeat(8) +
    '` here.',
  '- **Link:** ' + URL200,
  '',
  LONG,
  '',
  '```',
  'const veryLongLine = "' + 'long code line '.repeat(10) + '";',
  'second line',
  '```',
  '',
  '| Column one | Column two | Column three | Column four | Column five |',
  '| --- | --- | --- | --- | --- |',
  '| value number one | value number two | value number three | value number four | value five |',
  '',
  'Done.',
].join('\n');

const svc = await startDev(['--config-dir', dir, '--port', PORT]);
await svc.hub.incoming({ threadId: 'main', text: '!new Wide thread', origin: 'web' });
const id = svc.hub.snapshot().sessions.find((s) => s.name === 'Wide thread').id;
svc.hub.addChat({ threadId: id, role: 'user', text: 'see ' + URL200 });
svc.hub.addChat({ threadId: id, role: 'assistant', text, files: fl });
svc.hub.addChat({ threadId: id, role: 'user', text: LONG });

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
// sizes: phone, phone with the soft keyboard up (short viewport), a narrow desktop window, desktop
for (const [w, h, mobile] of [
  [360, 800, true],
  [412, 915, true],
  [412, 500, true],
  [360, 450, true],
  [1280, 800, false],
]) {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    deviceScaleFactor: 3,
    hasTouch: mobile,
    isMobile: mobile,
  });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.s');
  await page.locator('.s', { hasText: 'Wide thread' }).first().click();
  await page.waitForSelector('#msgs .msg');
  await page.waitForTimeout(500);
  const r = await page.evaluate(() => {
    const de = document.documentElement;
    const wide = [...document.querySelectorAll('body *')]
      .filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5 && e.getBoundingClientRect().width > 0)
      .filter((e) => !e.closest('.hidden') && getComputedStyle(e).position !== 'fixed')
      .slice(0, 12)
      .map(
        (e) =>
          (e.id ? '#' + e.id : e.tagName.toLowerCase()) +
          (e.className && e.className.baseVal === undefined
            ? '.' + String(e.className).trim().replace(/\s+/g, '.')
            : '') +
          ' right=' +
          Math.round(e.getBoundingClientRect().right),
      );
    const send = document.querySelector('#send, #comp .pri');
    return {
      scrollW: de.scrollWidth,
      clientW: de.clientWidth,
      bodyScrollW: document.body.scrollWidth,
      innerW: innerWidth,
      sendRight: send && Math.round(send.getBoundingClientRect().right),
      wide,
    };
  });
  const ok = r.scrollW <= r.clientW && r.bodyScrollW <= r.innerW && r.wide.length === 0;
  if (!ok) bad++;
  console.log(`${w}x${h}`, ok ? 'OK' : 'WIDE', JSON.stringify(r));
  if (shotDir && h <= 500) {
    fs.mkdirSync(shotDir, { recursive: true });
    await page.evaluate(() => (document.getElementById('msgs').scrollTop = 1e6));
    await page.screenshot({ path: path.join(shotDir, `${tag}-${w}x${h}-bottom.png`) });
    await page.evaluate(() => (document.getElementById('msgs').scrollTop = 0));
    await page.screenshot({ path: path.join(shotDir, `${tag}-${w}x${h}-top.png`) });
  }
  if (shotDir && w === 1280) await page.screenshot({ path: path.join(shotDir, `${tag}-desktop.png`) });
  await ctx.close();
}
await browser.close();
await svc.stop();
process.exit(bad ? 1 : 0);
