// Voice chip check: seeds a throwaway dev hub (PORT, default 18464; fake data, loopback only; a fake transcriber that waits for a gate file) and
// drives the recording API like the browser does. Asserts the microphone chip on the thread row: 1 when a recording starts, 1 transcribing after
// finish, +1 when a second recording starts, back down as each one is delivered or stopped, the same on the Hub (main) row, chip heights equal to the
// alarm/checkbox chips, chip left of them on the title row, no sideways scroll, on desktop and at 390 px. Needs playwright-core and Chrome (not part
// of make check). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/voice-chip-check.mjs [shotDir]
// With shotDir it writes 3x crops: voice-1-transcribing, voice-2-transcribing-recording, voice-long-name, voice-grouped (-desktop / -390).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18464';
const [shotDir] = process.argv.slice(2);
const BASE = `http://127.0.0.1:${PORT}`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
// the fake transcriber prints once <recording folder>/../gate-<rid> exists (the check creates it)
fs.writeFileSync(
  dir + '/slow.mjs',
  `import fs from 'node:fs';import path from 'node:path';
const d = process.argv[2]; const g = path.join(path.dirname(d), 'gate-' + path.basename(d));
while (!fs.existsSync(g)) await new Promise((r) => setTimeout(r, 100));
console.log('hello from the fake transcriber');`,
);
fs.writeFileSync(
  dir + '/config.json',
  JSON.stringify({
    stateDir: dir + '/state',
    quarantineRoot: dir + '/q',
    transcribeCommand: ['node', dir + '/slow.mjs', '{file}'],
  }),
);
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const now = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: now, l: now }] }),
);
const svc = await startDev(['--config-dir', dir, '--port', PORT]);
const hub = svc.hub;
const LONG = 'A very long thread name that cannot fit on one line and is truncated';
const ids = {};
for (const n of ['Voice one', 'Grouped voice', LONG]) {
  await hub.incoming({ threadId: 'main', text: '!new ' + n, origin: 'web' });
  ids[n] = hub.snapshot().sessions.find((s) => s.name === n).id;
}
hub.setGroups([{ id: 'g1', name: 'discord-agent-hub', members: [ids['Grouped voice'], ids[LONG]] }]);
for (const n of ['Voice one', LONG]) {
  hub.todos.add(ids[n], 'a todo');
  hub.schedules.add({ kind: 'remind', threadId: ids[n], due: now + 3_600_000, text: 'later' });
}

const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(200)]);
const post = (p, body) =>
  fetch(BASE + p, { method: 'POST', headers: { cookie: 'hub_session=' + tok, origin: BASE }, body }).then(
    (r) => r.status,
  );
const q = (k, t, rid, x = '') => `/api/voice/${k}?threadId=${encodeURIComponent(t)}&rid=${rid}${x}`;
const gateFile = (t, rid) => {
  const base = path.join(svc.hub.settings.quarantineRoot, `hub-voice-${t}`);
  fs.writeFileSync(path.join(base, 'gate-' + rid), '');
};

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const need = (ok, msg) => ok || (bad++, console.log('FAIL ' + msg));
for (const [w, hgt, name] of [
  [1280, 900, 'desktop'],
  [390, 844, '390'],
]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: hgt }, deviceScaleFactor: 3 });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: BASE + '/' }]);
  const page = await ctx.newPage();
  await page.goto(BASE + '/');
  await page.waitForFunction(() => document.querySelectorAll('.s').length >= 4);
  const row = (n) => page.locator('#side .s', { hasText: n }).first();
  const chip = (n) => row(n).locator('.vc');
  // the chip's text, or '' when hidden
  const count = async (n) => ((await chip(n).count()) ? (await chip(n).textContent()).replace('🎙', '').trim() : '');
  const expect = async (n, want, label) => {
    try {
      await page.waitForFunction(
        ([n, want]) => {
          const r = [...document.querySelectorAll('#side .s')].find((x) => x.textContent.includes(n));
          const c = r && r.querySelector('.vc');
          return (c ? c.textContent.replace('🎙', '').trim() : '') === want;
        },
        [n, want],
        { timeout: 8000 },
      );
    } catch {
      need(false, `${name} ${n.slice(0, 12)}: chip is "${await count(n)}", wanted "${want}"`);
      return;
    }
    if (label)
      need(
        (await chip(n).getAttribute('aria-label')).startsWith(label),
        `${name}: aria-label ${await chip(n).getAttribute('aria-label')}`,
      );
    console.log(name, n.slice(0, 14).padEnd(14), 'chip:', want || '(hidden)', label ?? '');
  };
  const A = 'a' + name.padEnd(5, 'x'),
    B = 'b' + name.padEnd(5, 'x'),
    M = 'm' + name.padEnd(5, 'x');
  const one = ids['Voice one'];
  await expect('Voice one', '');

  need((await post(q('start', one, A), '')) === 200, 'start A');
  await expect('Voice one', '1', '1 recording now');
  need((await post(q('start', one, A), '')) === 200, 'heartbeat A');
  need((await post(q('part', one, A, '&n=0'), webm)) === 200, 'part A');
  await expect('Voice one', '1');
  need((await post(q('finish', one, A, '&parts=1'), '')) === 202, 'finish A');
  await expect('Voice one', '1', '1 voice message transcribing');
  const dot = await row('Voice one').locator('.dot').getAttribute('class');
  need(/running/.test(dot), `${name}: dot is "${dot}" while transcribing`);
  if (shotDir) await shot(row('Voice one'), `voice-1-transcribing-${name}`);

  need((await post(q('start', one, B), '')) === 200, 'start B');
  await expect('Voice one', '2', '1 voice message transcribing, 1 recording now');
  if (shotDir) await shot(row('Voice one'), `voice-2-transcribing-recording-${name}`);

  // the long and the grouped rows, the Hub row too
  await post(q('start', ids[LONG], 'l' + name.padEnd(5, 'x')), '');
  await post(q('start', ids['Grouped voice'], 'g' + name.padEnd(5, 'x')), '');
  await post(q('start', 'main', M), '');
  await expect(LONG, '1');
  await expect('Grouped voice', '1');
  await expect('Hub (main)', '1');
  if (shotDir) {
    await shot(row(LONG), `voice-long-name-${name}`);
    await shot(row('Grouped voice'), `voice-grouped-${name}`);
    await shot(row('Hub (main)'), `voice-hub-${name}`);
    await shot(page.locator('#side'), `voice-list-${name}`);
  }
  // layout: equal heights, voice chip left of the alarm/checkbox chips, on the title row, no overlap, no sideways scroll
  const lay = await page.evaluate(() =>
    [...document.querySelectorAll('#side .s')].map((r) => {
      const n = r.querySelector('.n');
      const nb = n.getBoundingClientRect();
      const t = [...r.querySelectorAll('.tr > :not(.n)')].map((c) => {
        const b = c.getBoundingClientRect();
        return { c: c.className, h: b.height, l: b.left, r: b.right, mid: b.top + b.height / 2 };
      });
      return {
        name: n.textContent,
        nr: nb.right,
        nmid: nb.top + nb.height / 2,
        cut: n.scrollWidth > n.clientWidth,
        t,
        ov: r.scrollWidth > r.clientWidth,
      };
    }),
  );
  for (const r of lay) {
    const v = r.t.findIndex((c) => /\bvc\b/.test(c.c));
    if (v < 0) continue;
    need(v === 0, `${name} ${r.name.slice(0, 12)}: voice chip is not the first title chip`);
    for (const c of r.t) {
      need(Math.abs(c.h - r.t[v].h) <= 1, `${name} ${r.name.slice(0, 12)}: chip height ${c.h} vs ${r.t[v].h}`);
      need(Math.abs(c.mid - r.nmid) <= 2, `${name} ${r.name.slice(0, 12)}: chip off the title row`);
      need(c.l >= r.nr - 0.5, `${name} ${r.name.slice(0, 12)}: chip overlaps the name`);
    }
    need(
      r.t.every((c, i) => i === 0 || c.l >= r.t[i - 1].r - 0.5),
      `${name} ${r.name.slice(0, 12)}: chips overlap`,
    );
    need(!r.ov, `${name} ${r.name.slice(0, 12)}: row overflows`);
    if (r.name.startsWith('A very long')) need(r.cut, `${name}: long name is not truncated`);
  }
  const dw = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  need(dw[0] <= dw[1], `${name}: page scrolls sideways ${dw}`);

  // transitions down: A delivered, B stopped, the rest stopped
  gateFile(one, A);
  await expect('Voice one', '1', '1 recording now');
  need((await post(q('stop', one, B), '')) === 200, 'stop B');
  await expect('Voice one', '');
  const dot2 = await row('Voice one').locator('.dot').getAttribute('class');
  need(!/running/.test(dot2), `${name}: dot is "${dot2}" after the last recording`);
  await post(q('stop', ids[LONG], 'l' + name.padEnd(5, 'x')), '');
  await post(q('drop', ids['Grouped voice'], 'g' + name.padEnd(5, 'x')), '');
  await post(q('stop', 'main', M), '');
  await expect(LONG, '');
  await expect('Grouped voice', '');
  await expect('Hub (main)', '');
  await ctx.close();

  async function shot(loc, file) {
    fs.mkdirSync(shotDir, { recursive: true });
    await loc.screenshot({ path: path.join(shotDir, file + '.png') });
  }
}
await browser.close();
await svc.stop();
console.log(bad ? `FAILED (${bad})` : 'voice chip ok');
process.exit(bad ? 1 : 0);
