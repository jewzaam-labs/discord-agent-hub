// Image-scroll check: images that load after a thread is opened must not push the end of the chat out of view.
// Starts a throwaway dev hub (fake data, loopback only, never the real hub), seeds two threads with 6 images of different sizes (served
// 500-1500 ms late through route interception) and text after them, and asserts in headless Chrome:
//   A  images with known size, all read: last message fully visible right after selection and after all images loaded
//   B  as A, the user scrolled up 300 px before the images load: scrollTop does not change
//   C  images without a stored size (old records): bottom stays in view while they load
//   D  as C, scrolled up 300 px: what the user reads does not move (within 2 px)
//   E  "New" line above the last two messages, all images above it and without size: the line stays in view
//   F  switching threads quickly: the second one ends at its bottom
//   G  window resize after load: still at the bottom
//   M  A and C at 390 px (touch)
// Needs playwright-core and Chrome (not part of make check). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/image-scroll-check.mjs [shotDir] [tag]
// Screenshots (end of thread after the images loaded, desktop and 390 px) go to shotDir as <tag>-desktop.png and <tag>-390.png.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT ?? '18470');
const shotDir = process.argv[2];
const tag = process.argv[3] ?? 'run';

// ---- fake images: solid-colour PNGs (a few hundred bytes each) ----
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
function png(w, h, [r, g, b]) {
  const row = Buffer.alloc(1 + w * 3);
  for (let x = 0; x < w; x++) row.set([r, g, b], 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const SIZES = [
  [600, 400, [200, 80, 80]],
  [300, 900, [80, 200, 80]],
  [800, 200, [80, 80, 200]],
  [200, 200, [200, 200, 80]],
  [1200, 700, [200, 80, 200]],
  [500, 500, [80, 200, 200]],
];

// ---- hub ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isc-'));
fs.mkdirSync(dir + '/state/out', { recursive: true });
const qroot = path.join(dir, 'quarantine');
fs.mkdirSync(qroot);
fs.writeFileSync(dir + '/config.json', JSON.stringify({ stateDir: dir + '/state', quarantineRoot: qroot }));
const tok = 'devtoken-' + crypto.randomBytes(8).toString('hex');
const t0 = Date.now();
fs.writeFileSync(
  dir + '/state/sessions.json',
  JSON.stringify({ sessions: [{ h: crypto.createHash('sha256').update(tok).digest('hex'), c: t0, l: t0 }] }),
);
const { startDev } = await import(pathToFileURL(path.resolve('testkit/dev-main.ts')).href);
const svc = await startDev(['--config-dir', dir, '--port', String(PORT)]);
const hub = svc.hub;
const [A, B] = hub.snapshot().sessions.map((s) => s.id);
const filler = (n) =>
  `Message ${n}. ` + 'The settings are saved in each persons browser, not on the server. '.repeat(2);

function seed(tid, sized) {
  const up = path.join(qroot, 'hub-upload-' + tid.replace(/\W/g, ''));
  fs.mkdirSync(up, { recursive: true });
  const files = SIZES.map(([w, h, c], i) => {
    const p = path.join(up, `shot-${i}.png`);
    fs.writeFileSync(p, png(w, h, c));
    return { name: `shot-${i}.png`, path: p };
  });
  const add = (text, fl) => hub.addChat({ threadId: tid, role: 'assistant', text, ...(fl ? { files: fl } : {}) });
  for (let i = 0; i < 12; i++) add(filler(i)); // enough text to scroll even before an image has loaded
  const ids = [];
  ids.push(add('Images one to three:', files.slice(0, 3)).id);
  ids.push(add('Images four to six:', files.slice(3)).id);
  add(filler(99));
  add('LAST MESSAGE: the end of the conversation.');
  const list = hub.store.chat(tid);
  if (!sized) for (const m of list) for (const f of m.files ?? []) (delete f.w, delete f.h);
  return list;
}
const listA = seed(A, true);
const listB = seed(B, false);
const stored = (list) => list.flatMap((m) => m.files ?? []);
console.log(
  'stored sizes A',
  JSON.stringify(stored(listA).map((f) => [f.w, f.h])),
  'B',
  JSON.stringify(stored(listB).map((f) => [f.w, f.h])),
);
const readAll = (tid, list) => hub.markRead(tid, list.at(-1).id, true);

// ---- browser ----
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const fail = (m) => (bad++, console.log('FAIL', m));
const pass = (m) => console.log('ok  ', m);
async function open(w, h, mobile) {
  const ctx = await browser.newContext({
    viewport: { width: w, height: h },
    deviceScaleFactor: mobile ? 3 : 1,
    ...(mobile ? { hasTouch: true, isMobile: true } : {}),
  });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  let n = 0;
  await page.route('**/api/file/**', async (route) => {
    const res = await route.fetch();
    await new Promise((r) => setTimeout(r, 500 + ((n++ * 211) % 1001))); // 500-1500 ms
    await route.fulfill({ response: res });
  });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.s');
  return { ctx, page };
}
const NAME = { [A]: /^demo session$/, [B]: /second demo session/ };
const select = async (page, tid) => {
  await page.locator('.s .n', { hasText: NAME[tid] }).first().click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('#msgs .msg')].some((e) => /LAST MESSAGE/.test(e.textContent)),
  );
};
const imagesDone = (page) =>
  page.waitForFunction(
    () => {
      const imgs = [...document.querySelectorAll('#msgs img')];
      return imgs.length === 6 && imgs.every((i) => i.complete && i.naturalWidth > 0);
    },
    null,
    { timeout: 15000 },
  );
const metrics = (page) =>
  page.evaluate(() => {
    const box = document.getElementById('msgs');
    const last = [...box.querySelectorAll('.msg')].find((e) => /LAST MESSAGE/.test(e.textContent));
    const lr = last.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    return {
      gap: box.scrollHeight - box.scrollTop - box.clientHeight,
      top: box.scrollTop,
      lastVisible: lr.top >= br.top - 1 && lr.bottom <= br.bottom + 1,
      imgs: [...box.querySelectorAll('img')].filter((i) => i.complete && i.naturalWidth > 0).length,
    };
  });
const atBottom = async (label, page) => {
  const m = await metrics(page);
  if (m.gap > 2 || !m.lastVisible)
    fail(
      `${label}: not at the bottom (gap ${m.gap.toFixed(1)}, last message visible ${m.lastVisible}, ${m.imgs}/6 images loaded)`,
    );
  else pass(`${label}: at the bottom (gap ${m.gap.toFixed(1)}, ${m.imgs}/6 images loaded)`);
};
const shot = async (page, name) => {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, `${tag}-${name}.png`) });
};

async function bottomCase(label, tid, list, w, h, mobile, snap) {
  readAll(tid, list);
  const { ctx, page } = await open(w, h, mobile);
  await select(page, tid);
  await atBottom(`${label} right after selection`, page);
  await imagesDone(page);
  await page.waitForTimeout(400);
  await atBottom(`${label} after all images loaded`, page);
  if (snap) await shot(page, snap);
  await ctx.close();
}

await bottomCase('A sized, desktop', A, listA, 1280, 800, false, 'desktop');
await bottomCase('C unsized, desktop', B, listB, 1280, 800, false);
await bottomCase('M sized, 390', A, listA, 390, 844, true, '390');
await bottomCase('M unsized, 390', B, listB, 390, 844, true);

// B / D: the user scrolled up 300 px before the images arrive
for (const [label, tid, list, strict] of [
  ['B sized, scrolled up', A, listA, true],
  ['D unsized, scrolled up', B, listB, false],
]) {
  readAll(tid, list);
  const { ctx, page } = await open(1280, 800, false);
  await select(page, tid);
  await page.evaluate(() => {
    const box = document.getElementById('msgs');
    box.scrollTop -= 300;
    // the first message fully in view: what the owner is reading
    window.__ref = [...box.querySelectorAll('.msg')].find(
      (e) => e.getBoundingClientRect().top >= box.getBoundingClientRect().top,
    );
    window.__off = () => window.__ref.getBoundingClientRect().top - box.getBoundingClientRect().top;
  });
  await page.waitForTimeout(100);
  const before = await page.evaluate(() => ({ top: document.getElementById('msgs').scrollTop, off: window.__off() }));
  await imagesDone(page);
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => ({ top: document.getElementById('msgs').scrollTop, off: window.__off() }));
  const moved = strict ? Math.abs(after.top - before.top) : Math.abs(after.off - before.off);
  if (moved > 2)
    fail(`${label}: the view moved ${moved.toFixed(1)} px (${JSON.stringify(before)} -> ${JSON.stringify(after)})`);
  else pass(`${label}: view did not move (${moved.toFixed(1)} px)`);
  await ctx.close();
}

// E: the "New" line, images above it
{
  hub.markRead(B, listB.at(-3).id, true);
  const { ctx, page } = await open(1280, 800, false);
  await select(page, B);
  const vis = () =>
    page.evaluate(() => {
      const d = document.querySelector('#msgs .newline');
      if (!d) return null;
      const r = d.getBoundingClientRect();
      const b = document.getElementById('msgs').getBoundingClientRect();
      return { top: r.top - b.top, ok: r.top >= b.top - 1 && r.bottom <= b.bottom + 1 };
    });
  const v0 = await vis();
  await imagesDone(page);
  await page.waitForTimeout(400);
  const v1 = await vis();
  if (!v1 || !v1.ok) fail(`E New line out of view after images loaded ${JSON.stringify(v0)} -> ${JSON.stringify(v1)}`);
  else pass(`E New line in view after images loaded ${JSON.stringify(v0)} -> ${JSON.stringify(v1)}`);
  await ctx.close();
}

// F: quick switch, G: resize
{
  readAll(A, listA);
  readAll(B, listB);
  const { ctx, page } = await open(1280, 800, false);
  await page.locator('.s .n', { hasText: NAME[A] }).first().click();
  await select(page, B);
  await imagesDone(page);
  await page.waitForTimeout(400);
  await atBottom('F quick switch A then B, after images', page);
  await page.setViewportSize({ width: 700, height: 600 });
  await page.waitForTimeout(400);
  await atBottom('G after resize to 700x600', page);
  await ctx.close();
}

console.log(bad ? `${bad} problem(s)` : 'the end of the chat stays in view while images load');
// closing can hang on the dev hub's open sockets: the verdict is printed, so leave by force
process.exit(bad ? 1 : 0);
