// Pure pin helpers for the board (tested without a browser).

/** The pins of a thread (oldest first) from the owner's prefs. */
export const pinsOf = (prefs, threadId) => (prefs && prefs.pins && prefs.pins[threadId]) || [];

/** First non-empty line, markdown marks dropped: the one-line preview of a collapsed pin. */
export function preview(text) {
  const line = String(text)
    .split('\n')
    .map((l) =>
      l
        .replace(/^[\s>#*\-+]+/, '')
        .replace(/[*_`]/g, '')
        .trim(),
    )
    .find((l) => l);
  return line || '(empty)';
}

/** Open state of one pin: an explicit choice wins; else only the newest pin is open. */
export const pinOpen = (exp, key, isNewest) => (key in exp ? !!exp[key] : isNewest);

/** Fired alarms (reminders not yet cleared) of a thread, oldest first. */
export const alarmsOf = (prefs, threadId) => (prefs && prefs.alarms && prefs.alarms[threadId]) || [];

/** Alarm count of one thread id or of a list of ids (a collapsed group's header). */
export const alarmCount = (prefs, ids) => [].concat(ids).reduce((n, id) => n + alarmsOf(prefs, id).length, 0);

/** Alarms of one thread id or of a Set of ids, each with its threadId (the row popup lists them like schedules). */
export const alarmItems = (prefs, only) =>
  Object.keys((prefs && prefs.alarms) || {})
    .filter((id) => (only instanceof Set ? only.has(id) : id === only))
    .flatMap((id) => alarmsOf(prefs, id).map((a) => ({ ...a, threadId: id })));

/** The pinned section's entries of a thread: every fired alarm first (whatever the time), then the pins. */
export const pinnedList = (prefs, threadId) => [
  ...alarmsOf(prefs, threadId).map((a) => ({ kind: 'alarm', ...a })),
  ...pinsOf(prefs, threadId).map((p) => ({ kind: 'pin', ...p })),
];
