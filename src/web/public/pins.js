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
