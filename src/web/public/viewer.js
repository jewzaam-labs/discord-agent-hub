// In-app image viewer: a dialog over the board with its own scale, independent of the browser's page zoom (see imageview.js).
import {
  centred,
  clampPan,
  cssSize,
  limits,
  openingScale,
  pixelated,
  scaleLabel,
  stepScale,
  toggleScale,
  wheelFactor,
  zoomAt,
} from './imageview.js';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const TAP_MS = 500;
const DOUBLE_MS = 350;
const SLOP = 5; // px a pointer may move and still count as a tap

/**
 * Opens the viewer. items: [{ src, dl, name, w, h, el }] (the images of the thread, in order), index: the one to show,
 * mode: the owner's setting ('fit' | 'actual' | 'last'), last: 'fit' or the last scale used, onScale(v): called with 'fit' or a number
 * whenever the owner picks a scale. Returns close().
 */
export function openViewer({ items, index, mode, last, onScale }) {
  const bg = el('div', 'iv');
  bg.setAttribute('role', 'dialog');
  bg.setAttribute('aria-modal', 'true');
  const bar = el('div', 'ivbar');
  const name = el('span', 'ivname');
  const count = el('span', 'ivcount');
  const btn = (label, title, fn, cls) => {
    const b = el('button', 'ivb' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', fn);
    return b;
  };
  const prev = btn('‹', 'Previous image (Left arrow)', () => go(-1));
  const next = btn('›', 'Next image (Right arrow)', () => go(1));
  const fitB = btn('Fit', 'Fit the window (0)', () => setFit());
  const oneB = btn('100%', 'True size: one image pixel per screen pixel (1)', () => zoomTo(1, true));
  const outB = btn('−', 'Zoom out (-)', () => zoomTo(stepScale(view.s, -1)));
  const inB = btn('+', 'Zoom in (+)', () => zoomTo(stepScale(view.s, 1)));
  const readout = el('span', 'ivread');
  readout.setAttribute('aria-live', 'polite');
  const tab = el('a', 'ivb ivtab', 'Open in new tab ↗');
  tab.target = '_blank';
  tab.rel = 'noopener noreferrer';
  tab.title = 'Open the raw image in a new browser tab (it follows the tab zoom)';
  const dl = el('a', 'ivb', '⬇ Download');
  const x = btn('✕', 'Close (Esc)', () => close(), 'ivx');
  bar.append(name, count, prev, next, fitB, outB, readout, inB, oneB, tab, dl, x);
  const stage = el('div', 'ivstage');
  const img = el('img', 'ivimg');
  img.draggable = false;
  img.alt = '';
  const fail = el('div', 'ivfail'); // a failed fetch must not leave a blank dialog
  fail.setAttribute('role', 'status');
  stage.append(img, fail);
  bg.append(bar, stage);

  let i = index;
  let nat = { w: 1, h: 1 };
  let view = { s: 1, x: 0, y: 0 };
  let fitting = true;
  let sizeKnown = false; // false until the real size is known (stored w/h, else the loaded image): nat is a 1x1 placeholder
  let vw = 1;
  let vh = 1;
  const dpr = () => window.devicePixelRatio || 1;
  const lim = () => limits(nat.w, nat.h, vw, vh, dpr());

  function apply() {
    const z = cssSize(nat.w, nat.h, view.s, dpr());
    img.style.width = z.w + 'px';
    img.style.height = z.h + 'px';
    img.style.transform = `translate(${view.x}px, ${view.y}px)`;
    img.classList.toggle('pix', pixelated(view.s));
    stage.classList.toggle('big', z.w > vw + 1 || z.h > vh + 1);
    readout.textContent = scaleLabel(view.s);
    fitB.classList.toggle('on', fitting);
    oneB.classList.toggle('on', !fitting && Math.abs(view.s - 1) < 1e-6);
    const l = lim();
    outB.disabled = view.s <= l.min * 1.0001;
    inB.disabled = view.s >= l.max * 0.9999;
  }
  // the scale the owner just chose: Fit again when it is the smallest allowed one
  function pick() {
    fitting = view.s <= lim().min * 1.0001;
    last = fitting ? 'fit' : view.s;
    onScale(last);
  }
  function setFit(remember = true) {
    if (!sizeKnown) return; // Fit of a placeholder size would be remembered as the owner's choice
    fitting = true;
    view = centred(nat.w, nat.h, lim().min, vw, vh, dpr());
    if (remember) onScale((last = 'fit'));
    apply();
  }
  function zoomTo(s, snapCentre, px = vw / 2, py = vh / 2) {
    if (!sizeKnown) return;
    fitting = false;
    view = zoomAt(view, s, px, py, nat.w, nat.h, vw, vh, dpr());
    if (snapCentre) view = centred(nat.w, nat.h, view.s, vw, vh, dpr());
    pick();
    apply();
  }
  function layout() {
    vw = stage.clientWidth || 1;
    vh = stage.clientHeight || 1;
    if (fitting) setFit(false);
    else {
      const l = lim();
      const z = zoomAt(view, view.s, vw / 2, vh / 2, nat.w, nat.h, vw, vh, dpr());
      view = { ...z, s: Math.min(l.max, Math.max(l.min, view.s)) };
      apply();
    }
  }
  function show(n) {
    i = n;
    const it = items[i];
    sizeKnown = it.w > 0 && it.h > 0;
    nat = { w: sizeKnown ? it.w : 1, h: sizeKnown ? it.h : 1 };
    name.textContent = it.name;
    name.title = it.name;
    count.textContent = items.length > 1 ? i + 1 + ' / ' + items.length : '';
    prev.disabled = i === 0;
    next.disabled = i === items.length - 1;
    bg.setAttribute('aria-label', 'Image viewer: ' + it.name);
    tab.href = it.src;
    dl.href = it.dl;
    dl.setAttribute('download', it.name);
    img.alt = it.name;
    img.classList.remove('ready');
    fail.textContent = '';
    img.src = it.src;
    vw = stage.clientWidth || 1;
    vh = stage.clientHeight || 1;
    const s = openingScale(mode, last, lim());
    fitting = s <= lim().min * 1.0001;
    view = centred(nat.w, nat.h, s, vw, vh, dpr());
    apply();
  }
  const sized = () => {
    // the real size wins over the stored one (old records have none; an EXIF-rotated photo may differ)
    fail.textContent = '';
    img.classList.add('ready');
    if (!sizeKnown) {
      sizeKnown = true;
      if (img.naturalWidth) nat = { w: img.naturalWidth, h: img.naturalHeight };
      const s = openingScale(mode, last, lim());
      fitting = s <= lim().min * 1.0001;
      view = centred(nat.w, nat.h, s, vw, vh, dpr());
      apply();
    } else if (img.naturalWidth && (img.naturalWidth !== nat.w || img.naturalHeight !== nat.h)) {
      nat = { w: img.naturalWidth, h: img.naturalHeight };
      const wasFit = fitting;
      const s = wasFit ? lim().min : view.s;
      view = centred(nat.w, nat.h, Math.min(Math.max(s, lim().min), lim().max), vw, vh, dpr());
      apply();
    }
  };
  img.addEventListener('load', sized);
  img.addEventListener('error', () => {
    img.classList.remove('ready');
    fail.textContent = 'Image could not be loaded';
  });
  function go(d) {
    const n = i + d;
    if (n < 0 || n >= items.length) return;
    show(n);
  }

  // ----- mouse wheel (Ctrl or plain: zoom around the cursor; the browser's own Ctrl+wheel page zoom is blocked) -----
  stage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const r = stage.getBoundingClientRect();
      zoomTo(view.s * wheelFactor(e.deltaY, e.deltaMode), false, e.clientX - r.left, e.clientY - r.top);
    },
    { passive: false },
  );

  // ----- pointers: drag to pan, two fingers to pinch, tap on the backdrop closes, double tap/click toggles Fit/100% -----
  const ptrs = new Map();
  let g = null; // gesture: { x0, y0, t0, moved, lastTap }
  let lastTap = { t: 0, x: 0, y: 0 };
  const mid = () => {
    const [a, b] = [...ptrs.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) || 1 };
  };
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    stage.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    g = { x0: e.clientX, y0: e.clientY, t0: Date.now(), moved: ptrs.size > 1 || (g && g.moved) };
    if (ptrs.size >= 2) g.pm = mid(); // mid() uses the first two pointers
  });
  stage.addEventListener('pointermove', (e) => {
    const p = ptrs.get(e.pointerId);
    if (!p || !g) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (Math.hypot(e.clientX - g.x0, e.clientY - g.y0) > SLOP) g.moved = true;
    if (ptrs.size === 2 && sizeKnown) {
      const m = mid();
      g.pm ??= m;
      const r = stage.getBoundingClientRect();
      const z = zoomAt(view, (view.s * m.d) / g.pm.d, m.x - r.left, m.y - r.top, nat.w, nat.h, vw, vh, dpr());
      const zz = cssSize(nat.w, nat.h, z.s, dpr());
      view = { s: z.s, ...clampPan(z.x + m.x - g.pm.x, z.y + m.y - g.pm.y, zz.w, zz.h, vw, vh) };
      g.pm = m;
      pick();
      apply();
    } else if (g.moved) {
      const z = cssSize(nat.w, nat.h, view.s, dpr());
      view = { s: view.s, ...clampPan(view.x + dx, view.y + dy, z.w, z.h, vw, vh) };
      apply();
    }
  });
  const up = (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (g && ptrs.size === 2) g.pm = mid(); // pinch resumes from the two remaining pointers, no jump
    if (ptrs.size > 0 || !g) return;
    const tap = !g.moved && e.type === 'pointerup' && Date.now() - g.t0 < TAP_MS;
    g = null;
    if (!tap) return;
    const r = stage.getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    const onImg = e.clientX >= ir.left && e.clientX <= ir.right && e.clientY >= ir.top && e.clientY <= ir.bottom;
    if (!onImg) return close(); // tap outside the image
    const now = Date.now();
    if (now - lastTap.t < DOUBLE_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
      lastTap.t = 0;
      const l = lim();
      const s = toggleScale(view.s, l);
      if (s <= l.min * 1.0001) setFit();
      else zoomTo(s, false, e.clientX - r.left, e.clientY - r.top);
    } else lastTap = { t: now, x: e.clientX, y: e.clientY };
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);

  // ----- keyboard (captured: the board's own keys must not fire behind the dialog) -----
  const keys = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    let used = true;
    if (k === 'Escape') close();
    else if (k === '+' || k === '=') zoomTo(stepScale(view.s, 1));
    else if (k === '-' || k === '_') zoomTo(stepScale(view.s, -1));
    else if (k === '0') setFit();
    else if (k === '1') zoomTo(1, true);
    else if (k === 'ArrowLeft') go(-1);
    else if (k === 'ArrowRight') go(1);
    else if (k === 'Tab') {
      const f = [...bg.querySelectorAll('button, a[href]')].filter((n) => !n.disabled);
      const at = f.indexOf(document.activeElement);
      const to = e.shiftKey ? (at <= 0 ? f.length - 1 : at - 1) : at === f.length - 1 ? 0 : at + 1;
      f[to].focus();
    } else used = false;
    if (used) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  document.addEventListener('keydown', keys, true);
  const ro = new ResizeObserver(layout);

  // the board behind the dialog is inert (no focus, no clicks, hidden from screen readers) until it closes
  const inerted = [...document.body.children].filter((c) => !c.inert);
  for (const c of inerted) c.inert = true;
  document.body.append(bg);
  ro.observe(stage);
  show(i);
  fitB.focus({ preventScroll: true });

  function close() {
    document.removeEventListener('keydown', keys, true);
    ro.disconnect();
    bg.remove();
    for (const c of inerted) c.inert = false;
    // the chat may have been redrawn meanwhile: find the same thumbnail again
    const it = items[i]; // the thumbnail of the image shown last
    const back = it.el.isConnected
      ? it.el
      : [...document.querySelectorAll('a.thumb')].find((a) => a.getAttribute('href') === it.src);
    if (back) back.focus({ preventScroll: true });
  }
  return close;
}
