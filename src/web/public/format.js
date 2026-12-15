// Pure board helpers (no DOM) so node:test can import them.

/** Two largest units, no zero padding; below an hour always minutes + seconds. */
export function fmtCountdown(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return [d + 'd', h + 'h'];
  if (h) return [h + 'h', m + 'm'];
  return [m + 'm', (s % 60) + 's'];
}

/** Elapsed ms -> largest single unit, floored: 45s, 6m, 1h, 3d. */
export function fmtAgo(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s >= 86400) return Math.floor(s / 86400) + 'd';
  if (s >= 3600) return Math.floor(s / 3600) + 'h';
  if (s >= 60) return Math.floor(s / 60) + 'm';
  return s + 's';
}

/** Removes leading status icons / pictographs (and the spaces after them) from a thread name. */
export function stripIcons(name) {
  return String(name).replace(/^[\p{Extended_Pictographic}️‍\s]+/u, '');
}

/** `sonnet · 42%`; the percentage is left out while the session has not reported one. */
export function modelLine(model, percent) {
  return typeof percent === 'number' && Number.isFinite(percent)
    ? model + ' · ' + Math.round(percent) + '%'
    : String(model);
}
