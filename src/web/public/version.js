// Pure reload-chip logic (no DOM): the board remembers the version it loaded with; a later different one means a newer UI is waiting.

/** True when the board has a remembered version and the hub now reports another one. */
export function outdated(loaded, current) {
  return !!loaded && !!current && loaded.id !== current.id;
}

/** The chip's tooltip. */
export function reloadTitle(v) {
  return 'New board version ' + v.short + (v.subject ? ': ' + v.subject : '');
}
