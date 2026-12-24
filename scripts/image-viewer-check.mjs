// Image-viewer check: a plain click on a chat image opens the in-app viewer with its own scale (independent of the tab zoom);
// a modified or middle click still opens the image in a new tab. Starts a throwaway dev hub (fake data, loopback only, never the
// real hub), seeds one thread with five patterned images (64x64, 300x200, 2400x1400, 8000x6000, 1200x12000) and asserts in headless Chrome:
//   Z  at emulated zoom 100/150/200% (deviceScaleFactor 1/1.5/2, CSS window 1280x720 as Chrome gives at that zoom): "100%" draws
//      natural size / dpr CSS px (1 image px = 1 screen px) for every image; Fit contains the whole image, never enlarges a small one
//   S  small images: 64x64 opens at 100% (not enlarged), +/- reach 800%, hard pixels (image-rendering: pixelated, only the two
//      source colours in a screenshot of the zoomed image) above 200%, smooth at or below
//   L  large images: 8000x6000 and 1200x12000 Fit shows all of it; 100% pans by drag to every edge and stops there; no frame
//      longer than 1 s while panning and zooming
//   C  click opens the dialog (role, aria-label, focus inside, no new tab, chat scroll and read markers unchanged); Ctrl-click and
//      middle click open a new tab and no dialog; Esc closes and focus returns to the thumbnail; the scroll position is unchanged
//   K  keys (+ - 0 1, arrows, Tab trap), wheel and Ctrl+wheel zoom around the cursor, double click toggles Fit/100%, drag pans
//   T  the labelled "Open in new tab" button (>= 100 px wide, in the toolbar) opens the raw image in a new tab, Download link
//   P  Settings (Owner popup) "Image scale" Fit / 100% / Last used decides what the viewer opens at
//   E  a failed image shows "Image could not be loaded" (cleared by the next load, links still work); three fingers down then one up keeps pinching
//   M  390 px phone with touch: tap opens, pinch (two CDP touches) zooms, drag pans, double tap toggles, tap outside closes,
//      toolbar buttons >= 44 px, no sideways page scroll
// Needs playwright-core and Chrome (not part of make check). Usage:
//   PW_DIR=<dir containing node_modules/playwright-core> node scripts/image-viewer-check.mjs [shotDir]
// Screenshots go to shotDir (default: nothing).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(path.join(process.env.PW_DIR ?? process.cwd(), 'x.js'))('playwright-core');
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = Number(process.env.PORT ?? '18490');
const shotDir = process.argv[2];

// ---- patterned palette PNGs (checkerboard of coloured cells, so position, scale and crispness show) ----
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
const PAL = [
  [200, 60, 60],
  [60, 170, 80],
  [70, 110, 220],
  [220, 190, 50],
  [170, 80, 200],
  [60, 190, 200],
];
function png(w, h, cell, colours = 6) {
  const rows = new Map();
  const bufs = [];
  for (let y = 0; y < h; y++) {
    const cy = Math.floor(y / cell);
    let row = rows.get(cy);
    if (!row) {
      row = Buffer.alloc(1 + w); // filter byte 0 + palette indices
      for (let x = 0; x < w; x++) row[1 + x] = (Math.floor(x / cell) + (colours === 2 ? 1 : 2) * cy) % colours;
      rows.set(cy, row);
    }
    bufs.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 3, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('PLTE', Buffer.from(PAL.flat())),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(bufs))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
// [w, h, cell, colours]: the 64x64 uses two colours in 8 px cells, so pixelated zoom has exactly two colours on screen
const IMGS = [
  [64, 64, 8, 2],
  [300, 200, 50, 6],
  [2400, 1400, 200, 6],
  [8000, 6000, 500, 6],
  [1200, 12000, 500, 6],
];

// ---- hub ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ivc-'));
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
const [A] = hub.snapshot().sessions.map((s) => s.id);
const up = path.join(qroot, 'hub-upload-' + A.replace(/\W/g, ''));
fs.mkdirSync(up, { recursive: true });
const files = IMGS.map(([w, h, c, n], i) => {
  const p = path.join(up, `img-${i}-${w}x${h}.png`);
  fs.writeFileSync(p, png(w, h, c, n));
  return { name: `img-${i}-${w}x${h}.png`, path: p };
});
const add = (text, fl) => hub.addChat({ threadId: A, role: 'assistant', text, ...(fl ? { files: fl } : {}) });
for (let i = 0; i < 14; i++) add(`Message ${i}. ` + 'Some text so the chat scrolls. '.repeat(4));
add('Five images:', files);
add('LAST MESSAGE.');
const list = hub.store.chat(A);
console.log('stored sizes', JSON.stringify(list.flatMap((m) => m.files ?? []).map((f) => [f.w, f.h])));
const readAll = () => hub.markRead(A, list.at(-1).id, true);

// ---- harness ----
const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
let bad = 0;
const fail = (m) => (bad++, console.log('FAIL', m));
const pass = (m) => console.log('ok  ', m);
const check = (c, m) => (c ? pass(m) : fail(m));
const near = (a, b, tol, m) =>
  check(Math.abs(a - b) <= tol, `${m} (${a.toFixed ? a.toFixed(2) : a} vs ${b}, tol ${tol})`);
const shot = async (page, name, clip) => {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, name + '.png'), ...(clip ? { clip } : {}) });
};
async function open(opts) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, ...opts });
  await ctx.addCookies([{ name: 'hub_session', value: tok, url: `http://127.0.0.1:${PORT}/` }]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('.s');
  await page
    .locator('.s .n', { hasText: /^demo session$/ })
    .first()
    .click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('#msgs .msg')].some((e) => /LAST MESSAGE/.test(e.textContent)),
  );
  await page.waitForFunction(
    () =>
      document.querySelectorAll('#msgs img').length === 5 &&
      [...document.querySelectorAll('#msgs img')].every((i) => i.complete),
  );
  return { ctx, page, errors };
}
const thumb = (page, n) => page.locator('#msgs a.thumb').nth(n);
const info = (page) =>
  page.evaluate(() => {
    const d = document.querySelector('.iv');
    if (!d) return null;
    const r = (e) => {
      const b = e.getBoundingClientRect();
      return { l: b.left, t: b.top, w: b.width, h: b.height, r: b.right, b: b.bottom };
    };
    const img = d.querySelector('.ivimg');
    return {
      read: d.querySelector('.ivread').textContent,
      count: d.querySelector('.ivcount').textContent,
      img: r(img),
      stage: r(d.querySelector('.ivstage')),
      nat: [img.naturalWidth, img.naturalHeight],
      pix: getComputedStyle(img).imageRendering,
      dpr: devicePixelRatio,
      ready: img.classList.contains('ready'),
    };
  });
async function openViewer(page, n) {
  await thumb(page, n).scrollIntoViewIfNeeded();
  await thumb(page, n).click();
  await page.waitForSelector('.iv .ivimg.ready', { timeout: 15000 });
  await page.waitForTimeout(150);
  return info(page);
}
const closeViewer = async (page) => (
  await page.keyboard.press('Escape'),
  page.waitForSelector('.iv', { state: 'detached' })
);
const press = async (page, k, n = 1) => {
  for (let i = 0; i < n; i++) await page.keyboard.press(k);
  await page.waitForTimeout(60);
  return info(page);
};
const btn = (page, label) => page.locator('.ivbar button', { hasText: label }).first();
const pct = (s) => Number(s.replace('%', '')) / 100;
const contained = (v) =>
  v.img.l >= v.stage.l - 1 && v.img.r <= v.stage.r + 1 && v.img.t >= v.stage.t - 1 && v.img.b <= v.stage.b + 1;

// ================= Z: 100% is true pixels at every zoom; Fit contains =================
for (const z of [1, 1.5, 2]) {
  const { ctx, page } = await open({ deviceScaleFactor: z });
  readAll();
  for (let n = 0; n < IMGS.length; n++) {
    const [w, h] = IMGS[n];
    const v = await openViewer(page, n);
    const tag = `Z ${Math.round(z * 100)}% ${w}x${h}`;
    check(v.nat[0] === w && v.nat[1] === h, `${tag}: natural size ${v.nat}`);
    // Fit: whole image inside the stage, never above 100%
    check(contained(v), `${tag}: Fit shows the whole image`);
    check(pct(v.read) <= 1.0001, `${tag}: Fit readout ${v.read} is not above 100%`);
    if ((w * 1) / z <= v.stage.w && h / z <= v.stage.h)
      near(v.img.w * z, w, 1.5, `${tag}: small image at Fit is true size (not enlarged)`);
    else
      check(
        Math.abs(v.img.w - v.stage.w) < 1.5 || Math.abs(v.img.h - v.stage.h) < 1.5,
        `${tag}: Fit touches the window on one axis`,
      );
    const f = await press(page, '1');
    near(f.img.w * z, w, 1.5, `${tag}: 100% = natural width in device px`);
    near(f.img.h * z, h, 1.5, `${tag}: 100% = natural height in device px`);
    check(f.read === '100%', `${tag}: readout ${f.read}`);
    await closeViewer(page);
  }
  await ctx.close();
}

// ================= C, K, T, S, L at 150% emulation =================
{
  const { ctx, page, errors } = await open({ deviceScaleFactor: 1.5 });
  readAll();
  const pages = [];
  ctx.on('page', (p) => pages.push(p));
  const msgs = page.locator('#msgs');
  await msgs.evaluate((e) => (e.scrollTop -= 200));
  await thumb(page, 2).scrollIntoViewIfNeeded();
  const sc0 = await msgs.evaluate((e) => e.scrollTop);
  const prefs0 = JSON.stringify(hub.prefs().read);
  const url0 = page.url();

  // C: plain click -> dialog
  let v = await openViewer(page, 2);
  const dlg = await page.evaluate(() => {
    const d = document.querySelector('.iv');
    return {
      role: d.getAttribute('role'),
      modal: d.getAttribute('aria-modal'),
      label: d.getAttribute('aria-label'),
      inside: d.contains(document.activeElement),
      inertMain: document.getElementById('main').inert,
    };
  });
  check(
    dlg.role === 'dialog' && dlg.modal === 'true' && /img-2/.test(dlg.label),
    `C dialog role/aria: ${JSON.stringify(dlg)}`,
  );
  check(dlg.inside && dlg.inertMain, 'C focus is inside the dialog and the board behind is inert');
  check(pages.length === 0 && page.url() === url0, 'C plain click opens no new tab');
  check(v.count === '3 / 5', `C counter ${v.count}`);
  await shot(page, 'viewer-fit-2400x1400-at-150');
  // Tab trap
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('Tab');
    seen.add(
      await page.evaluate(() => (document.querySelector('.iv').contains(document.activeElement) ? 'in' : 'OUT')),
    );
  }
  check(seen.size === 1 && seen.has('in'), 'C Tab never leaves the dialog');
  // K: keys
  v = await press(page, '+');

  v = await press(page, '1');
  check(v.read === '100%', 'K key 1 = 100%');
  const before = pct(v.read);
  v = await press(page, '+');
  check(pct(v.read) > before, `K + zooms in (${v.read})`);
  v = await press(page, '-', 3);
  check(pct(v.read) < before, `K - zooms out (${v.read})`);
  v = await press(page, '0');
  check(contained(v), `K key 0 = Fit (${v.read})`);
  v = await press(page, 'ArrowRight');
  check(v.count === '4 / 5' && v.nat[0] !== 2400, 'K ArrowRight shows the next image');
  await page.waitForSelector('.iv .ivimg.ready');
  v = await press(page, 'ArrowLeft', 2);
  check(v.count === '2 / 5', `K ArrowLeft x2 = ${v.count}`);
  v = await press(page, 'ArrowLeft', 3);
  check(v.count === '1 / 5', 'K ArrowLeft stops at the first image');
  await closeViewer(page);
  const foc = await page.evaluate(() => document.activeElement === document.querySelectorAll('#msgs a.thumb')[0]);
  check(foc, 'C focus returns to the thumbnail of the image shown last on Esc');
  check((await msgs.evaluate((e) => e.scrollTop)) === sc0, 'C chat scroll position unchanged after the viewer closed');
  check(JSON.stringify(hub.prefs().read) === prefs0, 'C read markers unchanged');
  // close by X and by tap outside (mouse)
  await openViewer(page, 1);
  await btn(page, '✕').click();
  await page.waitForSelector('.iv', { state: 'detached' });
  pass('C X button closes');
  v = await openViewer(page, 1);
  await page.mouse.click(v.stage.l + 15, v.stage.b - 15); // backdrop, outside the 300x200 image
  await page.waitForSelector('.iv', { state: 'detached' });
  pass('C click outside the image closes');
  // Ctrl-click and middle click: new tab, no dialog
  await thumb(page, 1).click({ modifiers: ['Control'] });
  await page.waitForTimeout(800);
  check(
    pages.length === 1 && /\/api\/file\//.test(pages[0].url()) && !(await page.$('.iv')),
    `C Ctrl-click opens a new tab (${pages.length}) and no viewer`,
  );
  await thumb(page, 1).click({ button: 'middle' });
  await page.waitForTimeout(800);
  check(pages.length === 2 && !(await page.$('.iv')), `C middle click opens a new tab (${pages.length}) and no viewer`);
  for (const p of pages) await p.close();
  pages.length = 0;

  // S: small image
  v = await openViewer(page, 0);
  near(v.img.w * 1.5, 64, 1, 'S 64x64 opens at true size, not enlarged');
  check(v.read === '100%' && v.pix !== 'pixelated', `S opens at ${v.read}, ${v.pix}`);
  v = await press(page, '+', 3); // 195%
  check(v.pix !== 'pixelated', `S ${v.read} still smooth (not above 200%)`);
  v = await press(page, '+');
  check(pct(v.read) > 2 && v.pix === 'pixelated', `S ${v.read} is pixelated`);
  v = await press(page, '+', 20);
  check(v.read === '800%', `S + reaches 800% (${v.read})`);
  near(v.img.w * 1.5, 512, 1.5, 'S 800% = 512 device px wide');
  await page.waitForTimeout(150);
  const crisp = await page.evaluate(
    async (b64) => {
      const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))]));
      const c = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
      c.drawImage(bmp, 0, 0);
      const d = c.getImageData(0, 0, bmp.width, bmp.height).data;
      const set = new Set();
      for (let i = 0; i < d.length; i += 4) set.add(d[i] + ',' + d[i + 1] + ',' + d[i + 2]);
      return set.size;
    },
    (
      await page.screenshot({ clip: { x: v.img.l + 2, y: v.img.t + 2, width: v.img.w - 4, height: v.img.h - 4 } })
    ).toString('base64'),
  );
  check(crisp === 2, `S zoomed 64x64 on screen has only its 2 source colours (${crisp}): crisp pixels`);
  await shot(page, 'viewer-small-64px-800pct-pixelated-at-150');
  await shot(page, 'viewer-toolbar-at-150', { x: 0, y: 0, width: 1280, height: 56 });
  v = await press(page, '-', 40);
  check(v.read === '100%', `S - stops at Fit/100% for a small image (${v.read})`);
  await closeViewer(page);
  v = await openViewer(page, 1);
  near(v.img.w * 1.5, 300, 1, 'S 300x200 opens at true size, not enlarged');
  await closeViewer(page);

  // L: large images
  for (const [n, name] of [
    [3, '8000x6000'],
    [4, '1200x12000'],
  ]) {
    const t1 = Date.now();
    v = await openViewer(page, n);
    check(contained(v), `L ${name} Fit shows the whole image (${v.read}); opened in ${Date.now() - t1} ms`);
    await shot(page, `viewer-large-${name}-fit-at-150`);
    await page.evaluate(() => {
      window.__gap = 0;
      let last = performance.now();
      const tick = (t) => {
        window.__gap = Math.max(window.__gap, t - last);
        last = t;
        window.__raf = requestAnimationFrame(tick);
      };
      window.__raf = requestAnimationFrame(tick);
    });
    v = await press(page, '1');
    near(v.img.w * 1.5, IMGS[n][0], 1.5, `L ${name} 100% = natural width`);
    // drag to the bottom-right limit, then to the top-left limit
    const cx = (v.stage.l + v.stage.r) / 2;
    const cy = (v.stage.t + v.stage.b) / 2;
    const drag = async (dx, dy) => {
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      for (let i = 1; i <= 25; i++) await page.mouse.move(cx + (dx * i) / 25, cy + (dy * i) / 25);
      await page.mouse.up();
    };
    const wide = v.img.w > v.stage.w + 1;
    for (let k = 0; k < 3; k++) await drag(-6000, -6000);
    v = await info(page);
    if (wide) near(v.img.r, v.stage.r, 1.5, `L ${name} dragged to the end: right edge stops at the window`);
    else
      near(
        v.img.l + v.img.w / 2,
        (v.stage.l + v.stage.r) / 2,
        1.5,
        `L ${name} narrower than the window: stays centred`,
      );
    near(v.img.b, v.stage.b, 1.5, `L ${name} dragged to the end: bottom edge stops at the window`);
    await page.evaluate(() => (window.__gap = 0)); // the screenshot itself is not a frame of the viewer
    await shot(page, `viewer-large-${name}-100pct-panned-at-150`);
    await page.evaluate(() => (window.__gap = 0));
    for (let k = 0; k < 3; k++) await drag(6000, 6000);
    v = await info(page);
    if (wide) near(v.img.l, v.stage.l, 1.5, `L ${name} dragged back: left edge stops at the window`);
    near(v.img.t, v.stage.t, 1.5, `L ${name} dragged back: top edge stops at the window`);
    for (let i = 0; i < 8; i++) {
      await page.mouse.move(cx, cy);
      await page.mouse.wheel(0, -120);
    }
    for (let i = 0; i < 8; i++) await page.mouse.wheel(0, 240);
    await page.waitForTimeout(200);
    const gap = await page.evaluate(() => (cancelAnimationFrame(window.__raf), window.__gap));
    check(gap < 1000, `L ${name} longest frame while panning and zooming ${Math.round(gap)} ms (< 1000)`);
    await closeViewer(page);
  }

  // K: wheel + Ctrl wheel zoom around the cursor, double click, drag pan (2400x1400 at 150%: Fit is below 100%)
  v = await openViewer(page, 2);
  const fitRead = v.read;
  await page.mouse.dblclick(v.stage.l + 300, v.stage.t + 200);
  await page.waitForTimeout(100);
  v = await info(page);
  check(v.read === '100%', `K double click goes from Fit (${fitRead}) to 100%`);
  await page.mouse.dblclick(v.stage.l + 300, v.stage.t + 200);
  await page.waitForTimeout(100);
  v = await info(page);
  check(v.read === fitRead, `K double click goes back to Fit (${v.read})`);
  // zoom around the cursor: the image point under the cursor stays under it
  v = await press(page, '1');
  const px = v.stage.l + 900;
  const py = v.stage.t + 150;
  const imgPt = (vv) => ({ x: (px - vv.img.l) / vv.img.w, y: (py - vv.img.t) / vv.img.h });
  const p0 = imgPt(v);
  await page.mouse.move(px, py);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -300);
  await page.keyboard.up('Control');
  await page.waitForTimeout(100);
  let v2 = await info(page);
  check(pct(v2.read) > 1, `K Ctrl+wheel zooms in (${v2.read}); browser zoom unchanged (dpr ${v2.dpr})`);
  near(imgPt(v2).x, p0.x, 0.004, 'K Ctrl+wheel keeps the image point under the cursor (x)');
  near(imgPt(v2).y, p0.y, 0.004, 'K Ctrl+wheel keeps the image point under the cursor (y)');
  const z2 = pct(v2.read);
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(100);
  v2 = await info(page);
  check(pct(v2.read) > z2, `K plain wheel zooms in (${v2.read})`);
  near(imgPt(v2).x, p0.x, 0.004, 'K plain wheel keeps the point under the cursor');
  await closeViewer(page);

  // T: open in new tab button
  v = await openViewer(page, 3);
  const tabBtn = page.locator('.ivbar a', { hasText: 'Open in new tab' });
  const tb = await tabBtn.boundingBox();
  check(
    tb && tb.width >= 100 && tb.height >= 30 && tb.y < 60,
    `T labelled "Open in new tab" button in the toolbar (${Math.round(tb?.width)}x${Math.round(tb?.height)})`,
  );
  const np = ctx.waitForEvent('page');
  await tabBtn.click();
  const tabPage = await np;
  await tabPage.waitForLoadState();
  check(
    /\/api\/file\/.*\/3$/.test(tabPage.url()) && (await page.$('.iv')) !== null,
    `T button opened the raw image in a new tab (${tabPage.url().replace(/.*\/api/, '/api')}) and the viewer stays`,
  );
  await tabPage.close();
  const dlHref = await page.locator('.ivbar a', { hasText: 'Download' }).getAttribute('href');
  check(/\?dl=1$/.test(dlHref), 'T Download link forces a download');
  await closeViewer(page);

  // P: Settings
  await page.locator('#me').click();
  await page.waitForSelector('#pmenu .seg');
  const labels = await page.locator('#pmenu .mh').allTextContents();
  check(labels.includes('Image scale'), `P Owner popup has "Image scale" (${labels.join(' | ')})`);
  await shot(page, 'settings-image-scale-at-150');
  const seg = page.locator('#pmenu .seg').nth(1);
  check(
    (await seg.locator('button').allTextContents()).join() === 'Fit,100%,Last used',
    'P options Fit, 100%, Last used',
  );
  await seg.locator('button', { hasText: '100%' }).click();
  await page.mouse.click(5, 300);
  await page.waitForTimeout(700); // the save is debounced 400 ms
  check(hub.prefs().settings?.imageScale === 'actual', 'P the hub stored imageScale = actual');
  v = await openViewer(page, 3);
  check(v.read === '100%', `P 100% setting opens an 8000x6000 image at ${v.read}`);
  await closeViewer(page);
  await page.locator('#me').click();
  await page.locator('#pmenu .seg').nth(1).locator('button', { hasText: 'Last used' }).click();
  await page.mouse.click(5, 300);
  v = await openViewer(page, 2);
  await press(page, '+', 2);
  const used = (await info(page)).read;
  await closeViewer(page);
  v = await openViewer(page, 2);
  check(v.read === used, `P Last used reopens at ${used} (got ${v.read})`);
  v = await press(page, '0');
  await closeViewer(page);
  v = await openViewer(page, 2);
  check(contained(v), 'P Last used remembers Fit too');
  await closeViewer(page);
  await page.locator('#me').click();
  await page.locator('#pmenu .seg').nth(1).locator('button', { hasText: 'Fit' }).click();
  await page.mouse.click(5, 300);
  // P2: an item without stored size (old record) still opens at the owner's scale once the real size is known
  const nosize = () =>
    page.evaluate(() =>
      document.querySelectorAll('#msgs a.thumb').forEach((t) => (delete t.dataset.w, delete t.dataset.h)),
    );
  const setMode = async (label) => {
    await page.locator('#me').click();
    await page.locator('#pmenu .seg').nth(1).locator('button', { hasText: label }).click();
    await page.mouse.click(5, 300);
    await page.waitForTimeout(700);
  };
  await setMode('100%');
  await nosize();
  v = await openViewer(page, 3);
  check(v.read === '100%', `P2 no stored size, 100% setting ends at ${v.read}`);
  near(v.img.w, v.nat[0] / v.dpr, 1, 'P2 no stored size, 100% draws true pixels');
  await closeViewer(page);
  await setMode('Last used');
  v = await openViewer(page, 3);
  await press(page, '+', 2);
  const used2 = (await info(page)).read;
  await closeViewer(page);
  await nosize();
  v = await openViewer(page, 3);
  check(v.read === used2 && used2 !== '100%', `P2 no stored size, Last used ends at ${used2} (got ${v.read})`);
  await closeViewer(page);
  await setMode('Fit');

  await page.waitForTimeout(600);
  check(errors.length === 0, `no page errors ${errors.join(' | ')}`);
  await ctx.close();
}

// ================= M: phone, touch =================
{
  const { ctx, page, errors } = await open({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  readAll();
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, pts) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
  const msgs = page.locator('#msgs');
  await msgs.evaluate((e) => (e.scrollTop -= 150));
  await thumb(page, 3).scrollIntoViewIfNeeded();
  const sc0 = await msgs.evaluate((e) => e.scrollTop);
  await thumb(page, 3).tap();
  await page.waitForSelector('.iv .ivimg.ready', { timeout: 15000 });
  await page.waitForTimeout(200);
  let v = await info(page);
  check(contained(v), `M tap opens the viewer at Fit (${v.read})`);
  await shot(page, 'viewer-phone-390-fit');
  const sizes = await page.evaluate(() =>
    [...document.querySelectorAll('.ivbar button, .ivbar a')].map((b) => [
      b.textContent.trim().slice(0, 8),
      Math.round(b.getBoundingClientRect().width),
      Math.round(b.getBoundingClientRect().height),
    ]),
  );
  check(
    sizes.every(([, w, h]) => w >= 43 && h >= 43),
    `M toolbar buttons are at least 44 px ${JSON.stringify(sizes.filter(([, w, h]) => w < 43 || h < 43))}`,
  );
  check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'M no sideways page scroll');
  // pinch out around the centre
  const cx = (v.stage.l + v.stage.r) / 2;
  const cy = (v.stage.t + v.stage.b) / 2;
  const f0 = pct(v.read);
  await touch('touchStart', [
    [cx - 40, cy],
    [cx + 40, cy],
  ]);
  for (let i = 1; i <= 10; i++)
    await touch('touchMove', [
      [cx - 40 - i * 12, cy],
      [cx + 40 + i * 12, cy],
    ]);
  await touch('touchEnd', []);
  await page.waitForTimeout(150);
  v = await info(page);
  check(pct(v.read) > f0 * 2, `M pinch out zooms in (${Math.round(f0 * 100)}% -> ${v.read})`);
  const z1 = v.read;
  await touch('touchStart', [
    [cx - 140, cy],
    [cx + 140, cy],
  ]);
  for (let i = 1; i <= 10; i++)
    await touch('touchMove', [
      [cx - 140 + i * 8, cy],
      [cx + 140 - i * 8, cy],
    ]);
  await touch('touchEnd', []);
  await page.waitForTimeout(150);
  v = await info(page);
  check(pct(v.read) < pct(z1), `M pinch in zooms out (${z1} -> ${v.read})`);
  // drag pans
  await touch('touchStart', [[cx, cy]]);
  const l0 = (await info(page)).img.l;
  for (let i = 1; i <= 10; i++) await touch('touchMove', [[cx - i * 10, cy]]);
  await touch('touchEnd', []);
  await page.waitForTimeout(100);
  const l1 = (await info(page)).img.l;
  check(l1 < l0 - 50, `M one-finger drag pans (${Math.round(l0)} -> ${Math.round(l1)})`);
  await shot(page, 'viewer-phone-390-zoomed');
  // double tap toggles Fit
  await page.keyboard.press('0');
  const tapAt = async (x, y) => {
    await touch('touchStart', [[x, y]]);
    await touch('touchEnd', []);
  };
  await tapAt(cx, cy);
  await page.waitForTimeout(80);
  await tapAt(cx, cy);
  await page.waitForTimeout(150);
  v = await info(page);
  check(v.read === '100%', `M double tap goes from Fit to 100% (${v.read})`);
  await tapAt(cx, cy);
  await page.waitForTimeout(80);
  await tapAt(cx, cy);
  await page.waitForTimeout(150);
  v = await info(page);
  check(contained(v), `M double tap goes back to Fit (${v.read})`);
  await page.locator('.iv').waitFor();
  await btn(page, '✕').tap();
  await page.waitForSelector('.iv', { state: 'detached' });
  check((await msgs.evaluate((e) => e.scrollTop)) === sc0, 'M chat scroll unchanged after closing');
  // tap outside the image on a small one
  await thumb(page, 1).scrollIntoViewIfNeeded();
  await thumb(page, 1).tap();
  await page.waitForSelector('.iv .ivimg.ready');
  v = await info(page);
  await shot(page, 'viewer-phone-390-small-300x200');
  await tapAt(v.stage.l + 12, v.stage.b - 12);
  await page.waitForSelector('.iv', { state: 'detached', timeout: 3000 });
  pass('M tap outside the image closes');
  check(errors.length === 0, `no page errors ${errors.join(' | ')}`);
  await ctx.close();
}

// ================= E: a failed image shows a message; touch gestures survive a changing pointer set =================
{
  const { ctx, page, errors } = await open({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  readAll();
  const bad1 = await thumb(page, 1).getAttribute('href');
  let broken = true;
  await page.route(
    (u) => u.pathname + u.search === new URL(bad1, u).pathname + new URL(bad1, u).search,
    (r) => (broken ? r.abort() : r.continue()),
  );
  await thumb(page, 1).scrollIntoViewIfNeeded();
  await thumb(page, 1).tap();
  await page.waitForSelector('.iv .ivfail:not(:empty)', { timeout: 15000 });
  check(
    (await page.locator('.iv .ivfail').textContent()) === 'Image could not be loaded',
    'E a failed image shows "Image could not be loaded"',
  );
  check(
    (await page.locator('.ivbar a', { hasText: 'Open in new tab' }).getAttribute('href')) === bad1 &&
      (await page.locator('.ivbar a', { hasText: 'Download' }).getAttribute('href')) !== null,
    'E Open in new tab and Download links still point at the image',
  );
  await page.keyboard.press('ArrowRight'); // the next image loads: the message goes
  await page.waitForSelector('.iv .ivimg.ready', { timeout: 15000 });
  check((await page.locator('.iv .ivfail').textContent()) === '', 'E a following successful load clears the message');
  await page.keyboard.press('ArrowLeft'); // back to the broken one: the message returns
  await page.waitForSelector('.iv .ivfail:not(:empty)', { timeout: 15000 });
  broken = false;
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await page.waitForSelector('.iv .ivimg.ready', { timeout: 15000 });
  check((await page.locator('.iv .ivfail').textContent()) === '', 'E a retry that loads clears the message');
  // three fingers down, one lifts, the other two keep pinching (g.pm must exist)
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, pts) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y, id]) => ({ x, y, id })) });
  let v = await info(page);
  const cx = (v.stage.l + v.stage.r) / 2;
  const cy = (v.stage.t + v.stage.b) / 2;
  const f0 = pct(v.read);
  await touch('touchStart', [
    [cx - 40, cy, 0],
    [cx + 40, cy, 1],
    [cx, cy + 60, 2],
  ]);
  await touch('touchEnd', [[cx, cy + 60, 2]]); // finger 2 lifts
  for (let i = 1; i <= 10; i++)
    await touch('touchMove', [
      [cx - 40 - i * 6, cy, 0],
      [cx + 40 + i * 6, cy, 1],
    ]);
  await touch('touchEnd', []);
  await page.waitForTimeout(150);
  v = await info(page);
  check(
    pct(v.read) > f0 * 1.5,
    `E three fingers down, one up: the two left still pinch (${Math.round(f0 * 100)}% -> ${v.read})`,
  );
  check(errors.length === 0, `no page errors ${errors.join(' | ')}`);
  await ctx.close();
}

console.log(bad ? `${bad} problem(s)` : 'image viewer: all checks passed');
process.exit(bad ? 1 : 0);
