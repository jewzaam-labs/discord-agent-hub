// Browser-tab favicon with a red dot in the upper right while any thread has unread messages.
const SIZE = 64;

/** Dot geometry for a square icon of `size`: diameter 40% of the icon, centred so its edge touches the upper right corner. */
export function dotGeometry(size) {
  const ring = Math.max(1, size * 0.04);
  const r = size * 0.2 - ring / 2; // the ring is drawn outside r, so the outer edge is 40% wide in total
  return { cx: size - size * 0.2, cy: size * 0.2, r, ring };
}

/** Draw the dot onto a 2d context. */
export function drawDot(ctx, size) {
  const { cx, cy, r, ring } = dotGeometry(size);
  ctx.beginPath();
  ctx.arc(cx, cy, r + ring / 2, 0, Math.PI * 2);
  ctx.fillStyle = '#1a1a1a';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r - ring / 2, 0, Math.PI * 2);
  ctx.fillStyle = '#e5231b';
  ctx.fill();
}

/** Data URL of the base icon image with (dot=true) or without the red dot. */
export function iconDataUrl(img, size, dot) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0, size, size);
  if (dot) drawDot(ctx, size);
  return c.toDataURL('image/png');
}

let base = null;
let want = false;
let shown = false;
/** Show or clear the dot on the tab icon; redraws only when the flag changes. */
export function setTabDot(on) {
  want = !!on;
  if (want === shown) return;
  const link = document.querySelector('link[rel="icon"]');
  if (!link) return;
  if (!base) {
    base = new Image();
    base.onload = () => apply(link);
    base.src = '/favicon.svg';
    return;
  }
  apply(link);
}
function apply(link) {
  if (!base.complete || want === shown) return;
  shown = want;
  if (shown) {
    link.type = 'image/png';
    link.href = iconDataUrl(base, SIZE, true);
  } else {
    link.type = 'image/svg+xml';
    link.href = '/favicon.svg';
  }
}
