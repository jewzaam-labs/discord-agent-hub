// Pure unread logic (no DOM) shared by the board and the hub. A read marker is the last message the owner has read.
// Only these roles can be unread: what the owner typed is read by definition.
export const UNREAD_ROLES = ['assistant', 'question', 'system'];

/** How many leading messages of `list` are read: up to the marker message, or by time when it has left the ring. */
export function readCount(list, marker) {
  if (!marker) return 0;
  const i = list.findIndex((m) => m.id === marker.id);
  if (i >= 0) return i + 1;
  const j = list.findIndex((m) => m.t > marker.t);
  return j < 0 ? list.length : j;
}

/** Unread messages of a thread: the index of the first one (-1 = none) and how many. Board-only `local-` notes never count. */
export function unreadFrom(list, marker) {
  let index = -1;
  let count = 0;
  for (let i = readCount(list, marker); i < list.length; i++) {
    const m = list[i];
    if (!UNREAD_ROLES.includes(m.role) || m.quiet || m.id.startsWith('local-')) continue; // quiet: routine hub notes (quota settings)
    if (index < 0) index = i;
    count++;
  }
  return { index, count };
}

/** True when any thread has unread messages; the open thread counts as read while it is being read. */
export function anyUnread(unread, openId, reading) {
  return Object.entries(unread || {}).some(([id, n]) => n > 0 && !(id === openId && reading));
}
