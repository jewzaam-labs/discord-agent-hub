import { safeHref } from './markdown.js';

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

// An answer is sent to the agent as the chosen labels and the "Other" text joined with ", ". Split it back: known labels are taken out first (longest first,
// so a label that itself contains ", " survives), and whatever is left is the "Other" text.
export function splitAnswer(text, labels) {
  let rest = ', ' + String(text || '') + ', ';
  const chosen = [];
  for (const l of [...labels].sort((a, b) => b.length - a.length)) {
    const at = rest.indexOf(', ' + l + ', ');
    if (at < 0) continue;
    chosen.push(l);
    rest = rest.slice(0, at) + rest.slice(at + l.length + 2);
  }
  return { chosen, other: rest.slice(2, rest.length - 2) };
}

// Quota bar: where "now" sits in the quota window (elapsed, 0-100) and how much of the quota is used (used, 0-100). over = more used than the
// time that has passed, i.e. on course to run out before the reset. elapsed is null when the window is not known. The board draws the used quota
// from the left and the time left (100 - elapsed) from the right: they overlap exactly when over.
export function quotaBar(percentLeft, resetsAt, windowMs, now) {
  const used = Math.max(0, Math.min(100, 100 - percentLeft));
  if (!resetsAt || !windowMs) return { elapsed: null, used, over: false };
  const elapsed = Math.max(0, Math.min(100, (1 - (resetsAt - now) / windowMs) * 100));
  return { elapsed, used, over: used > elapsed };
}

// Per-thread quota condition (owner 2026-12-26): which windows must be green for the thread to run. Shared by the hub (holds messages) and the board.
export const QUOTA_GATES = ['always', '5h', '7d', 'both'];
// The row menu's Never / 5h / 7d toggles map to the stored gate (always|5h|7d|both): Never clears 5h and 7d, 5h and 7d combine, none left = never.
export function quotaGateToggle(gate, key) {
  if (key === 'never') return 'always';
  const on = { '5h': gate === '5h' || gate === 'both', '7d': gate === '7d' || gate === 'both' };
  on[key] = !on[key];
  return on['5h'] && on['7d'] ? 'both' : on['5h'] ? '5h' : on['7d'] ? '7d' : 'always';
}
// '5h', '7d' or '5h & 7d': the windows a stored gate covers, as the owner sees them (never the word both).
export const quotaGateWindows = (gate) => (gate === 'both' ? '5h & 7d' : String(gate));
// A held thread is released only with this much headroom (in minutes of the window) on every gated window: one threshold both ways
// released it, let it work and held it again within minutes (owner 2026-12-26).
export const QUOTA_RELEASE_BUFFER_MS = 30 * 60_000;
// true = held. A missing window, or one with unknown reset or length, counts as green (fail open: no data must never lock a thread).
// wasHeld: the thread is held now, so it stays held until every window has QUOTA_RELEASE_BUFFER_MS of headroom (hysteresis).
export function quotaGateHeld(gate, quota, now, wasHeld = false) {
  const over = (w) => {
    if (!w) return false;
    const b = quotaBar(w.percentLeft, w.resetsAt, w.windowMs, now);
    if (!wasHeld || b.elapsed == null) return b.over;
    return ((b.elapsed - b.used) / 100) * w.windowMs < QUOTA_RELEASE_BUFFER_MS;
  };
  if (!quota) return false;
  if (gate === '5h') return over(quota.fiveHour);
  if (gate === '7d') return over(quota);
  if (gate === 'both') return over(quota.fiveHour) || over(quota);
  return false;
}

// '5-hour' -> '5h', '7-day' -> '7d'; any other label is kept (the two-row quota chip needs a short label).
export const shortLabel = (label) => String(label).replace(/^(\d+)-([a-z])[a-z]*$/i, '$1$2');

// PRs per thread for the thread list: only the states that say something about the thread (editing = work to do, pending = queued, reviewing = being
// worked on, ready = waiting for the owner, question = the agent asks). Dismissed and no-auto-review (the Manual bucket) are left out. A PR whose opening thread is not known belongs to Main.
// A Ready card the agent asked a question on (tag from the hub, agent/question label): the owner must act beyond a review.
export const isQuestion = (c) => c.state === 'ready' && c.tag === 'question';
export function prsByThread(cards) {
  const out = {};
  for (const c of cards) {
    if (c.state !== 'editing' && c.state !== 'pending' && c.state !== 'reviewing' && c.state !== 'ready') continue;
    const t =
      out[c.threadId || 'main'] ||
      (out[c.threadId || 'main'] = { editing: [], pending: [], reviewing: [], ready: [], question: [] });
    t[isQuestion(c) ? 'question' : c.state].push(c); // a question PR (agent asks) is the red +N question label, not the green +N ready
  }
  return out;
}

// A PR queued to merge (merge queue or auto-merge) is not listed under Ready, chip or thread label (owner 2026-12-24: distracting; GitHub drops it from the queue when it cannot merge). Other states keep it.
export const hideQueuedReady = (cards) => cards.filter((c) => !(c.state === 'ready' && c.queued));

// The items (schedules, todos) of one thread, or of a Set of threads (a collapsed group); no id = all of them. One without a thread belongs to Main, as for PRs.
export const ofThread = (items, id) =>
  id === undefined
    ? items
    : items.filter((x) => (id instanceof Set ? id.has(x.threadId || 'main') : (x.threadId || 'main') === id));

// Approved is not a chip of its own (owner 2026-12-18): a PR the owner approved stays in Ready, with "approved" as the label at the card's top right
// (and the reason after it when something still blocks the merge: checks failing, behind, conflict).
export function foldApproved(cards) {
  return cards.map((c) =>
    c.state === 'approved' && c.inFlight
      ? {
          ...c,
          state: c.inFlight,
          tag: 'approved · ' + c.inFlight + (c.tag === 'ready to merge' ? '' : ' · ' + c.tag),
          tone: 'b',
        } // the review-state label decides the group, not the approval (owner 2026-12-27, setup-k3s#245)
      : c.state === 'approved'
        ? { ...c, state: 'ready', tag: c.tag === 'ready to merge' ? 'approved' : 'approved · ' + c.tag, tone: 'pu' }
        : c,
  );
}

/** Whether a PR card gets a Dismiss action: editing, pending and reviewing cards (a running review stops only when the label is added). Not dismissed (it gets Restore), 'no auto review' (no action), ready or approved (folded to ready). */
export function canDismiss(c) {
  return c.state === 'editing' || c.state === 'pending' || c.state === 'reviewing';
}

export const fmtMb = (bytes) => (bytes / 1048576).toFixed(1) + ' MB';
/** File extension for a recording's mime type. */
export function recExt(mime) {
  const m = String(mime || '').toLowerCase();
  return m.includes('mp4') ? '.m4a' : m.includes('ogg') ? '.ogg' : '.webm';
}

/** The URLs a top-bar PR chip opens on middle click: its cards' links, only https GitHub PR pages, in card order. */
export function chipUrls(cards) {
  const out = [];
  for (const c of cards) {
    const u = safeHref(c.url);
    if (u && /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(u)) out.push(u);
  }
  return out;
}
