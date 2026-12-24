// Pure board settings (no DOM) so node:test can import them. The board stores them in localStorage.
export const MODELS = ['fable', 'opus', 'sonnet', 'haiku'];
export const DEFAULT_COLORS = { fable: '#ff6b6b', opus: '#e879f9', sonnet: '#58a6ff', haiku: '#3fb950' };
/** Chat column width as a share of the chat pane; the rest is split between the two sides. */
export const WIDTHS = { narrow: 50, medium: 60, wide: 80, full: 100 };
export const DEFAULT_WIDTH = 'medium';
/** What the image viewer opens at: the whole image (never enlarged past true size), true size, or the scale last used. */
export const IMAGE_SCALES = { fit: 'Fit', actual: '100%', last: 'Last used' };
export const DEFAULT_IMAGE_SCALE = 'fit';

export function parseSettings(raw) {
  let o = null;
  try {
    o = JSON.parse(String(raw));
  } catch {
    /* missing or corrupt: defaults */
  }
  if (!o || typeof o !== 'object') o = {};
  const colors = { ...DEFAULT_COLORS };
  const c = o.colors && typeof o.colors === 'object' ? o.colors : {};
  for (const k of MODELS) if (typeof c[k] === 'string' && /^#[0-9a-f]{6}$/i.test(c[k])) colors[k] = c[k].toLowerCase();
  return {
    width: typeof o.width === 'string' && Object.hasOwn(WIDTHS, o.width) ? o.width : DEFAULT_WIDTH,
    colors,
    unreadOnly: o.unreadOnly === true,
    imageScale:
      typeof o.imageScale === 'string' && Object.hasOwn(IMAGE_SCALES, o.imageScale)
        ? o.imageScale
        : DEFAULT_IMAGE_SCALE,
  };
}

/** Strict check of a settings update from the network: a subset of the known keys with valid values, else null. */
export function validateSettings(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = {};
  for (const k of Object.keys(o)) {
    if (k === 'width' && typeof o.width === 'string' && Object.hasOwn(WIDTHS, o.width)) out.width = o.width;
    else if (k === 'imageScale' && typeof o.imageScale === 'string' && Object.hasOwn(IMAGE_SCALES, o.imageScale))
      out.imageScale = o.imageScale;
    else if (k === 'unreadOnly' && typeof o.unreadOnly === 'boolean') out.unreadOnly = o.unreadOnly;
    else if (k === 'colors' && o.colors && typeof o.colors === 'object' && !Array.isArray(o.colors)) {
      out.colors = {};
      for (const [m, c] of Object.entries(o.colors)) {
        if (!MODELS.includes(m) || typeof c !== 'string' || !/^#[0-9a-f]{6}$/i.test(c)) return null;
        out.colors[m] = c.toLowerCase();
      }
    } else return null;
  }
  return out;
}

/** 'claude-sonnet-5-5' -> 'sonnet'; null for an unknown model. */
export function modelKey(model) {
  const m = String(model ?? '').toLowerCase();
  return MODELS.find((k) => m.includes(k)) ?? null;
}

export function modelColor(settings, model) {
  const k = modelKey(model);
  return k ? settings.colors[k] : null;
}
