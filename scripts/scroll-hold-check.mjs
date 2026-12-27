// Scroll-hold check: throwaway dev hub (PORT, default 18466, fake data), headless Chrome. A chat scrolled up must stay put while a voice
// recording updates its bubble ("N parts received") and the state publishes; a new reply sticks at the bottom only when already there.
// Not part of make check. Usage: PW_DIR=<dir containing node_modules/playwright-core> node scripts/scroll-hold-check.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18466';
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state', quarantineRoot: dir + '/q' }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const hub = svc.hub;
await hub.incoming({ threadId: 'main', text: '!new Long thread', origin: 'web' });
const id = hub.snapshot().sessions.find((s) => s.name === 'Long thread').id;
for (let i = 0; i < 60; i++)
  hub.addChat({ threadId: id, role: 'assistant', text: 'filler message ' + i + '\nsecond line' });
const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(200)]);
const post = (p, body) =>
  fetch(BASE + p, { method: 'POST', headers: { cookie: 'hub_session=' + tok, origin: BASE }, body }).then(
    (r) => r.status,
  );
const q = (k, x = '') => `/api/voice/${k}?threadId=${encodeURIComponent(id)}&rid=scrollrec${x}`;

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const check = (name, ok) => {
  console.log(ok ? 'OK  ' : 'FAIL', name);
  if (!ok) bad++;
};
const ctx = await browser.newContext({ viewport: { width: 1000, height: 700 } });
await ctx.addCookies([{ name: 'hub_session', value: tok, url: BASE + '/' }]);
const page = await ctx.newPage();
await page.goto(BASE + '/');
await page.locator('.s', { hasText: 'Long thread' }).first().click();
await page.waitForFunction(() => document.querySelectorAll('#msgs .msg').length >= 60);
const top = () => page.evaluate(() => document.querySelector('#msgs').scrollTop);
const jumpShown = () => page.evaluate(() => !document.querySelector('.jump').classList.contains('hidden'));
const settleMs = (ms) => page.waitForTimeout(ms);

// start the recording while at the bottom: the bubble appears and the chat follows it
check('start recording', (await post(q('start'), '')) === 200);
check('part first', (await post(q('part', '&n=9'), webm)) === 200); // the first part creates the voice bubble
await page.waitForFunction(() => document.body.textContent.includes('voice message'));
await settleMs(300);
// scroll up to read
await page.mouse.move(500, 300); // a real wheel: it also releases the "New" line pin
await page.mouse.wheel(0, 600);
await settleMs(300);
const before = await top();
check('scrolled up, jump button shown', before > 300 && (await jumpShown()));
// voice bubble updates (every part), heartbeats and the 10 s relative-time window: nothing may move the chat
for (let n = 0; n < 3; n++) {
  await page.evaluate(() => (window.__vb = document.querySelector('#msgs .msg.u'))); // the bubble is repainted on each update
  check('part ' + n, (await post(q('part', '&n=' + n), webm)) === 200);
  await page.waitForFunction(() => document.querySelector('#msgs .msg.u') !== window.__vb, null, {
    timeout: 8000,
  });
  check('heartbeat ' + n, (await post(q('start'), '')) === 200);
}
await settleMs(11_000);
check('voice updates leave scrollTop unchanged', (await top()) === before);
check('jump button still shown', await jumpShown());
// a new reply while scrolled up does not move the chat either
hub.addChat({ threadId: id, role: 'assistant', text: 'a late reply' });
await page.waitForFunction(() => document.body.textContent.includes('a late reply'));
await settleMs(300);
check('new reply while scrolled up: scrollTop unchanged, jump shown', (await top()) === before && (await jumpShown()));
// a new voice message (a second recording's first bubble) while scrolled up does not move the chat
const q2 = (k, x = '') => `/api/voice/${k}?threadId=${encodeURIComponent(id)}&rid=scrollrec2${x}`;
check('second recording part', (await post(q2('part', '&n=0'), webm)) === 200);
await page.waitForFunction(() => document.querySelectorAll('#msgs .msg.u').length >= 2);
await settleMs(300);
check(
  'new voice message while scrolled up: scrollTop unchanged, jump shown',
  (await top()) === before && (await jumpShown()),
);
// back at the bottom: a new reply and a voice update both stick
await page.locator('.jump').click();
await settleMs(300);
const atBottom = () =>
  page.evaluate(() => {
    const m = document.querySelector('#msgs');
    return m.scrollHeight - m.scrollTop - m.clientHeight < 5;
  });
check('jump goes to the bottom', await atBottom());
hub.addChat({ threadId: id, role: 'assistant', text: 'reply at the bottom\n'.repeat(5) });
await page.waitForFunction(() => document.body.textContent.includes('reply at the bottom'));
await settleMs(300);
check('new reply at the bottom sticks', await atBottom());
await page.evaluate(() => (window.__vb = document.querySelector('#msgs .msg.u')));
await post(q('part', '&n=3'), webm);
await page.waitForFunction(() => document.querySelector('#msgs .msg.u') !== window.__vb, null, {
  timeout: 8000,
});
await settleMs(300);
check('voice update at the bottom sticks', await atBottom());
const q3 = (k, x = '') => `/api/voice/${k}?threadId=${encodeURIComponent(id)}&rid=scrollrec3${x}`;
await post(q3('part', '&n=0'), webm);
await page.waitForFunction(() => document.querySelectorAll('#msgs .msg.u').length >= 3);
await settleMs(300);
check('new voice message at the bottom sticks', await atBottom());
await browser.close();
await svc.stop();
process.exit(bad ? 1 : 0);
