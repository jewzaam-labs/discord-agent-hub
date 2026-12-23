// Chip-height regression check for the thread list: seeds a throwaway dev hub (PORT, default 18463; fake data, loopback only) with rows that carry
// different chip mixes (model only, model + ready, model + bg + review, model + alarm + todo + edit + ready + unread, in a group, selected, and the
// Hub (main) row), opens the list on desktop and at 390 px, and exits 1 if any chip's height differs from the first chip's by more than 1px or if
// chips in a row are not vertically centred on each other. Needs playwright-core and Chrome (not part of make check). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/chip-height-check.mjs [shotDir] [tag]
// With shotDir it writes <tag>-desktop.png and <tag>-390.png (3x) of the list.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { startDev } from '../testkit/dev-main.ts';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = process.env.PORT ?? '18463';
const [shotDir, tag = 'shot'] = process.argv.slice(2);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-'));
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
for (const n of [
  'Model only',
  'Model and ready',
  'Model bg review',
  'Code reviews',
  'Grouped plain',
  'Grouped ready',
]) {
  await hub.incoming({ threadId: 'main', text: '!new ' + n, origin: 'web' });
  ids[n] = hub.snapshot().sessions.find((s) => s.name === n).id;
}
hub.setGroups([{ id: 'g1', name: 'discord-agent-hub', members: [ids['Grouped plain'], ids['Grouped ready']] }]);
hub.addChat({ threadId: ids['Code reviews'], role: 'assistant', text: 'unread reply' });
hub.todos.add('main', 'Back up the capture drive');
hub.schedules.add({ kind: 'remind', threadId: 'main', due: now + 3_600_000, text: 'Check the dome' });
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
  ...(threadId ? { threadId } : {}),
});
const cards = [
  ...[1, 2, 3, 4, 5, 6].map((n) => card('ready', n, ids['Model and ready'])),
  card('reviewing', 7, ids['Model bg review']),
  ...[8, 9, 10, 11].map((n) => card('editing', n, ids['Code reviews'])),
  ...[12, 13].map((n) => card('ready', n, ids['Code reviews'])),
  card('ready', 14, ids['Grouped ready']),
  card('ready', 15), // no thread: the Hub (main) row
  card('editing', 16),
];
// the dev hub has no runner mirror or PR feed: overlay the chips on the snapshot the board reads
const snap = hub.snapshot.bind(hub);
const over = {
  'Model only': { model: 'sonnet', contextPercent: 6 },
  'Model and ready': { model: 'fable', contextPercent: 29 },
  'Model bg review': { model: 'opus', contextPercent: 53, background: 1 },
  'Code reviews': { model: 'fable', contextPercent: 48, scheduleCount: 1, todoCount: 1 },
  'Grouped plain': { model: 'sonnet', contextPercent: 25 },
  'Grouped ready': { model: 'sonnet', contextPercent: 53 },
};
hub.snapshot = () => {
  const s = snap();
  for (const x of s.sessions) Object.assign(x, over[x.name] ?? {});
  s.prs = cards.map((c) => (c.threadId ? { ...c, threadName: 'x' } : c));
  return s;
};
hub.publish?.();

const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
for (const [w, h, name] of [
  [1280, 900, 'desktop'],
  [390, 844, '390'],
]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 3 });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.s .m .tag');
  await page.waitForFunction(() => document.querySelectorAll('.s').length >= 7);
  if (w > 600) await page.locator('.s', { hasText: 'Model bg review' }).click(); // the selected row
  await page.waitForTimeout(500);
  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('.s')].map((r) => ({
      name: r.querySelector('.n').textContent,
      chips: [...r.querySelectorAll('.m > *')]
        .filter((c) => c.getClientRects().length)
        .map((c) => {
          const b = c.getBoundingClientRect();
          return { t: c.textContent, h: b.height, mid: b.top + b.height / 2 };
        }),
    })),
  );
  for (const r of rows) {
    const [ref, ...rest] = r.chips;
    console.log(name, r.name.padEnd(16), r.chips.map((c) => `${c.t.trim()}:${c.h.toFixed(1)}`).join(' | '));
    for (const c of rest) {
      if (Math.abs(c.h - ref.h) > 1)
        (bad++, console.log(`FAIL ${name} ${r.name}: "${c.t}" ${c.h} vs "${ref.t}" ${ref.h}`));
      if (Math.abs(c.mid - ref.mid) > 1)
        (bad++, console.log(`FAIL ${name} ${r.name}: "${c.t}" not centred (${c.mid} vs ${ref.mid})`));
    }
  }
  if (shotDir) {
    fs.mkdirSync(shotDir, { recursive: true });
    await page.locator('#side').screenshot({ path: path.join(shotDir, `${tag}-${name}.png`) });
  }
  await ctx.close();
}
await browser.close();
await svc.stop();
console.log(bad ? `FAILED (${bad})` : 'chip heights ok');
process.exit(bad ? 1 : 0);
