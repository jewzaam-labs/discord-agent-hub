// Pure thread-list logic (no DOM) so node:test can import it.

/** Sessions in the owner's order; any the order lacks keep their given order at the bottom. */
export function orderSessions(sessions, order) {
  const rank = new Map((order || []).map((id, i) => [id, i]));
  const end = rank.size;
  return sessions
    .map((s, i) => [s, rank.has(s.id) ? rank.get(s.id) : end + i])
    .sort((a, b) => a[1] - b[1])
    .map((x) => x[0]);
}

/** "Show only unread": threads with unread messages plus the selected one. */
export function visibleSessions(sessions, unreadOf, sel, only) {
  return only ? sessions.filter((s) => s.id === sel || unreadOf(s.id) > 0) : sessions;
}

/** Main is pinned; with the filter on it shows only while unread or selected. */
export function showMain(unreadOf, sel, only) {
  return !only || sel === 'main' || unreadOf('main') > 0;
}

/** `ids` with `id` moved to the top or bottom. */
export function moveEdge(ids, id, edge) {
  const rest = ids.filter((x) => x !== id);
  return edge === 'top' ? [id, ...rest] : [...rest, id];
}

/** `ids` with `id` dropped before or after `target`; unchanged when either is unknown or they are the same. */
export function dropAt(ids, id, target, after) {
  if (id === target || !ids.includes(id) || !ids.includes(target)) return ids;
  const rest = ids.filter((x) => x !== id);
  const i = rest.indexOf(target) + (after ? 1 : 0);
  return [...rest.slice(0, i), id, ...rest.slice(i)];
}
