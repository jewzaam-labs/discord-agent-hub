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
  'A very long thread name that cannot fit on one line and is truncated',
]) {
  await hub.incoming({ threadId: 'main', text: '!new ' + n, origin: 'web' });
  ids[n] = hub.snapshot().sessions.find((s) => s.name === n).id;
}
const LONG = Object.keys(ids).find((k) => k.startsWith('A very long'));
hub.setGroups([
  { id: 'g1', name: 'discord-agent-hub', members: [ids['Grouped plain'], ids['Grouped ready'], ids[LONG]] },
]);
hub.addChat({ threadId: ids['Code reviews'], role: 'assistant', text: 'unread reply' });
hub.addChat({ threadId: ids[LONG], role: 'assistant', text: 'unread long' }); // long name + unread: the name is cut before the pill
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
  card('pending', 17, ids['Code reviews']),
  card('pending', 18, ids['Code reviews']),
  card('pending', 19, ids['Grouped ready']),
  card('pending', 20),
  card('editing', 21, ids[LONG]),
  card('pending', 22, ids[LONG]),
  card('reviewing', 23, ids[LONG]),
  card('ready', 24, ids[LONG]),
];
// the dev hub has no runner mirror or PR feed: overlay the chips on the snapshot the board reads
const snap = hub.snapshot.bind(hub);
const over = {
  'Model only': { model: 'sonnet', contextPercent: 6 },
  'Model and ready': { model: 'fable', contextPercent: 29 },
  'Model bg review': { model: 'opus', contextPercent: 53, background: 1 },
  'Code reviews': { model: 'fable', contextPercent: 48, scheduleCount: 1, todoCount: 1 },
  'Grouped plain': { model: 'sonnet', contextPercent: 25 },
  'Grouped ready': { model: 'sonnet', contextPercent: 53, scheduleCount: 2 },
  [LONG]: { model: 'opus', contextPercent: 12, scheduleCount: 3, todoCount: 12 },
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
  [360, 844, '360'],
]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 3 });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.s .m .tag');
  await page.waitForFunction(() => document.querySelectorAll('.s').length >= 8);
  if (w > 600) await page.locator('.s', { hasText: 'Model bg review' }).click(); // the selected row
  await page.waitForTimeout(500);
  const rows = await page.evaluate(() => {
    const box = (c) => {
      const b = c.getBoundingClientRect();
      return { t: c.textContent, h: b.height, mid: b.top + b.height / 2, l: b.left, r: b.right };
    };
    const vis = (c) => c.getClientRects().length;
    return [...document.querySelectorAll('.s')].map((r) => {
      const n = r.querySelector('.n').getBoundingClientRect();
      const nel = r.querySelector('.n');
      return {
        name: nel.textContent,
        nameBox: { l: n.left, r: n.right, mid: n.top + n.height / 2, cut: nel.scrollWidth > nel.clientWidth },
        pill: (() => {
          const u = r.querySelector('.tr > .n + .upill:not(.hidden)');
          if (!u) return null;
          const b = u.getBoundingClientRect();
          const rl = [...r.querySelectorAll('.tr > .tag')].map((c) => c.getBoundingClientRect().left);
          u.style.display = 'none'; // layout without the pill: right chips must not move
          const rl2 = [...r.querySelectorAll('.tr > .tag')].map((c) => c.getBoundingClientRect().left);
          u.style.display = '';
          return {
            l: b.left,
            r: b.right,
            mid: b.top + b.height / 2,
            h: b.height,
            moved: rl.join() !== rl2.join(),
            t: u.textContent,
          };
        })(),
        title: [...r.querySelectorAll('.tr > .tag')].filter(vis).map(box),
        titleRight: r.querySelector('.tr').getBoundingClientRect().right,
        chips: [...r.querySelectorAll('.m > :not(.mr), .m > .mr > *')].filter(vis).map(box),
        pend: !!r.querySelector('.m [data-rp^="pending:"].y'),
        overflow: r.scrollWidth > r.clientWidth,
      };
    });
  });
  const readyTxt = await page.locator('#side [data-rp^="ready:"]').allInnerTexts();
  if (!readyTxt.length || !readyTxt.every((t) => /^\+\d+ ready$/.test(t.trim())))
    (bad++, console.log(`FAIL ${name}: green labels are not "+N ready": ${readyTxt}`));
  const docW = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  if (docW[0] > docW[1]) (bad++, console.log(`FAIL ${name}: page scrolls sideways ${docW}`));
  const need = (ok, msg) => ok || (bad++, console.log(`FAIL ${name} ${msg}`));
  for (const r of rows) {
    // title row: alarm/todo chips sit right-justified on the name's line, never over the name, same height as the other chips
    const refH = (r.chips[0] ?? r.title[0])?.h;
    for (const c of r.title) {
      need(Math.abs(c.h - refH) <= 1, `${r.name}: title chip "${c.t}" ${c.h} vs ${refH}`);
      need(c.l >= r.nameBox.r - 0.5, `${r.name}: chip "${c.t}" overlaps the name`);
      need(Math.abs(c.mid - r.nameBox.mid) <= 2, `${r.name}: chip "${c.t}" is not on the title row`);
    }
    if (r.title.length) {
      need(Math.abs(r.title.at(-1).r - r.titleRight) <= 1, `${r.name}: title chips are not at the right edge`);
      console.log(name, r.name.slice(0, 16).padEnd(16), 'title row:', r.title.map((c) => c.t.trim()).join(' | '));
    }
    need(!r.overflow, `${r.name}: row overflows`);
    if (r.pill) {
      // red pill directly after the name on line 1: never cut, never over a chip, right chips do not move
      need(
        Math.abs(r.pill.l - r.nameBox.r) <= 8 && r.pill.l >= r.nameBox.r - 0.5,
        `${r.name}: pill is not right after the name`,
      );
      need(Math.abs(r.pill.mid - r.nameBox.mid) <= 2, `${r.name}: pill is not on the title row`);
      need(!r.pill.moved, `${r.name}: right chips move when the pill is shown`);
      need(!r.title.length || r.pill.r <= r.title[0].l + 0.5, `${r.name}: pill overlaps the chips`);
      need(/^\d+$/.test(r.pill.t), `${r.name}: pill text "${r.pill.t}" is not a bare number`);
    }
    if (r.name.startsWith('A very long')) {
      need(r.nameBox.cut, 'long name is not truncated');
      need(
        r.pill && r.pill.r <= r.titleRight + 0.5 && r.pill.r <= (r.title[0]?.l ?? Infinity) + 0.5,
        'long row: pill cut off or over the chips',
      );
      need(r.pend, 'long row has no yellow pending label');
    }
    const [ref, ...rest] = r.chips;
    if (!ref) continue;
    console.log(name, r.name.padEnd(16), r.chips.map((c) => `${c.t.trim()}:${c.h.toFixed(1)}`).join(' | '));
    for (const c of rest) {
      if (Math.abs(c.h - ref.h) > 1)
        (bad++, console.log(`FAIL ${name} ${r.name}: "${c.t}" ${c.h} vs "${ref.t}" ${ref.h}`));
      if (Math.abs(c.mid - ref.mid) > 1 && Math.abs(c.mid - ref.mid) < ref.h)
        // a chip on a wrapped line is not compared
        (bad++, console.log(`FAIL ${name} ${r.name}: "${c.t}" not centred (${c.mid} vs ${ref.mid})`));
    }
  }
  if (shotDir) {
    fs.mkdirSync(shotDir, { recursive: true });
    await page.locator('#side').screenshot({ path: path.join(shotDir, `${tag}-${name}.png`) });
    // one crop per row kind: all PR labels, alarm+todo with a truncated name, the Hub row, a grouped row
    for (const [file, text] of [
      ['all-pr-labels', 'Code reviews'],
      ['title-chips-long-name', 'A very long'],
      ['hub-row', 'Hub (main)'],
      ['grouped-row', 'Grouped ready'],
    ])
      await page
        .locator('#side .s', { hasText: text })
        .first()
        .screenshot({ path: path.join(shotDir, `${file}-${name}.png`) });
  }
  await ctx.close();
}
await browser.close();
await svc.stop();
console.log(bad ? `FAILED (${bad})` : 'chip heights ok');
process.exit(bad ? 1 : 0);
