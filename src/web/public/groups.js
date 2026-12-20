// Pure thread-group logic (no DOM) so node:test can import it. A group is {id, name, members: threadId[]}; groups never nest.

/** Splits the visible threads (in list order) into ungrouped ones and groups; members that are not in `ids` are left out. */
export function layout(ids, groups) {
  const have = new Set(ids);
  const taken = new Set();
  const out = (groups || []).map((g) => {
    const members = g.members.filter((id) => have.has(id) && !taken.has(id) && taken.add(id));
    return { id: g.id, name: g.name, ids: members };
  });
  return { loose: ids.filter((id) => !taken.has(id)), groups: out };
}

/** The two group bubbles: threads in the group (always shown), and threads (not messages) with unread messages. */
export function counts(ids, unreadOf) {
  return { total: ids.length, unread: ids.filter((id) => unreadOf(id) > 0).length };
}

/** `groups` with thread `id` taken out of any group and, when `gid` is set, put into that group: before/after `target`, else last. */
export function moveThread(groups, id, gid, target, after) {
  const out = groups.map((g) => ({ ...g, members: g.members.filter((x) => x !== id) }));
  const g = out.find((x) => x.id === gid);
  if (!g) return out;
  const i = g.members.indexOf(target);
  const at = i < 0 ? g.members.length : i + (after ? 1 : 0);
  g.members.splice(at, 0, id);
  return out;
}

/** `groups` with group `id` dropped before or after `target`; unchanged when either is unknown or they are the same. */
export function moveGroup(groups, id, target, after) {
  const g = groups.find((x) => x.id === id);
  if (!g || id === target || !groups.some((x) => x.id === target)) return groups;
  const rest = groups.filter((x) => x.id !== id);
  const i = rest.findIndex((x) => x.id === target) + (after ? 1 : 0);
  return [...rest.slice(0, i), g, ...rest.slice(i)];
}

/** A new empty group at the end; the name is trimmed and cut to 40 characters; blank names give no change. */
export function addGroup(groups, id, name) {
  const n = String(name).trim().slice(0, 40);
  return n ? [...groups, { id, name: n, members: [] }] : groups;
}

/** `groups` with group `id` renamed; blank names give no change. */
export function renameGroup(groups, id, name) {
  const n = String(name).trim().slice(0, 40);
  return n ? groups.map((g) => (g.id === id ? { ...g, name: n } : g)) : groups;
}

/** `groups` without group `id`; its threads become ungrouped. */
export function deleteGroup(groups, id) {
  return groups.filter((g) => g.id !== id);
}

/** The group holding thread `id`, or undefined. */
export const groupOf = (groups, id) => groups.find((g) => g.members.includes(id));

/** Ids of the groups that are not collapsed yet; empty means "collapse all" has nothing to do. */
export const expandedIds = (groups, collapsed) => groups.filter((g) => !collapsed.has(g.id)).map((g) => g.id);
