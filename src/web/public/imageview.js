// Pure scale and pan maths of the image viewer (no DOM, so node --test can import it).
//
// Zoom compensation: the viewer ignores the browser's page zoom by working in DEVICE pixels. Chrome sets
// window.devicePixelRatio = OS scale x page zoom (150% zoom on a 100% display: 1.5), and one CSS px is dpr device pixels.
// So "100%" (scale 1) is drawn dpr-compensated: CSS size = natural size / dpr, i.e. one image pixel on one screen pixel,
// whatever the tab zoom. No other signal is needed: window.outerWidth / innerWidth also reflects the zoom but is off by the
// window frame and docked DevTools, and cannot tell page zoom from OS scale. Limit: dpr does not separate OS scale from page
// zoom, so on a 125% display at 100% page zoom "100%" is true device pixels (smaller than a 1:1 CSS image); pinch zoom
// (visualViewport.scale) does not change dpr and is not compensated.
export const MAX_SCALE = 8; // 800%
export const MAX_CSS = 30000; // never lay out an image wider or taller than this many CSS px (huge layers freeze the tab)
export const PIXELATED_ABOVE = 2; // crisp pixels above 200%
export const STEP = 1.25;

const num = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);

/** Largest scale that shows the whole image in the stage; never above 100% (a small image is not enlarged). */
export function fitScale(w, h, vw, vh, dpr) {
  w = num(w, 1);
  h = num(h, 1);
  return Math.min(1, (num(vw, 1) * num(dpr, 1)) / w, (num(vh, 1) * num(dpr, 1)) / h);
}

/** { min, max } scale limits: nothing below Fit, 800% unless that would lay the image out past MAX_CSS px. */
export function limits(w, h, vw, vh, dpr) {
  const min = fitScale(w, h, vw, vh, dpr);
  const cap = (MAX_CSS * num(dpr, 1)) / Math.max(num(w, 1), num(h, 1));
  return { min, max: Math.max(min, Math.min(MAX_SCALE, cap)) };
}

export const clampScale = (s, lim) => Math.min(lim.max, Math.max(lim.min, num(s, lim.min)));

/** The image's size in CSS px at a scale. */
export const cssSize = (w, h, s, dpr) => ({ w: (num(w, 1) * s) / num(dpr, 1), h: (num(h, 1) * s) / num(dpr, 1) });

/** One axis: an image smaller than the stage is centred, a larger one never leaves a gap at either edge. */
export function clampAxis(pos, size, stage) {
  return size <= stage ? (stage - size) / 2 : Math.min(0, Math.max(stage - size, pos));
}

/** Position (top-left of the image in the stage) kept inside the pan limits. */
export const clampPan = (x, y, iw, ih, vw, vh) => ({ x: clampAxis(x, iw, vw), y: clampAxis(y, ih, vh) });

/** View at a scale, centred. view = { s, x, y } with x, y the image's top-left in stage CSS px. */
export function centred(w, h, s, vw, vh, dpr) {
  const z = cssSize(w, h, s, dpr);
  return { s, ...clampPan((vw - z.w) / 2, (vh - z.h) / 2, z.w, z.h, vw, vh) };
}

/** Zoom to scale ns keeping the image point under the stage point (px, py) in place. */
export function zoomAt(view, ns, px, py, w, h, vw, vh, dpr) {
  const s = clampScale(ns, limits(w, h, vw, vh, dpr));
  const r = s / view.s;
  const z = cssSize(w, h, s, dpr);
  return { s, ...clampPan(px - (px - view.x) * r, py - (py - view.y) * r, z.w, z.h, vw, vh) };
}

/** Next scale for the +/- keys and buttons: one STEP, landing exactly on 100% when it would pass it. */
export function stepScale(s, dir) {
  const n = s * Math.pow(STEP, dir);
  return (s < 1 && n > 1) || (s > 1 && n < 1) ? 1 : n;
}

/** Zoom factor of one wheel event (pixel, line or page deltas), bounded so a fast flick cannot jump the whole range. */
export function wheelFactor(deltaY, deltaMode) {
  const px = (deltaMode === 1 ? 16 : deltaMode === 2 ? 100 : 1) * num(Math.abs(deltaY), 0) * Math.sign(deltaY || 0);
  return Math.exp(-Math.max(-240, Math.min(240, px)) * 0.0018);
}

/** Smooth, blurred pixels below 200%; hard pixels above, so a zoomed 64x64 icon stays crisp. */
export const pixelated = (s) => s > PIXELATED_ABOVE;

export const scaleLabel = (s) => Math.round(s * 100) + '%';

/** Scale to open with: 'fit', 'actual' (100%) or 'last' (the last scale used; 'fit' or a number). */
export function openingScale(mode, last, lim) {
  if (mode === 'actual') return clampScale(1, lim);
  if (mode === 'last' && typeof last === 'number') return clampScale(last, lim);
  return lim.min;
}

/** Scale remembered from storage: 'fit', a positive number or null. */
export function parseLast(raw) {
  if (raw === 'fit') return 'fit';
  const n = Number(raw);
  return raw !== null && raw !== '' && Number.isFinite(n) && n > 0 && n <= MAX_SCALE ? n : null;
}

/** Double-click / double-tap: Fit when not at Fit, else 100% (Fit itself when 100% is Fit, a small image). */
export const toggleScale = (s, lim) => (s > lim.min * 1.001 ? lim.min : clampScale(1, lim));
