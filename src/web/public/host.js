// Pure logic for the desktop app (discord-agent-hub-app) that hosts the board in a WebView2 window.
// The board reports what the owner has not seen; the host shows the tray badge and toasts.

/**
 * Compares the previous snapshot with the current rows and builds the message for the host.
 * `rows` are the threads as the owner sees them: `n` unread messages, `asking` when the agent waits for an answer
 * (both already 0/false for the thread that is open and being read). `prev` is null on the first call: no toasts then.
 * Returns the new snapshot and the message to post.
 */
export function hostUpdate(prev, rows) {
  const snap = new Map(rows.map((r) => [r.id, { n: r.n, asking: r.asking }]));
  const notices = [];
  if (prev) {
    for (const r of rows) {
      const p = prev.get(r.id);
      const before = p ? p.n : 0;
      if (r.asking && !(p && p.asking)) notices.push({ id: r.id, title: r.name, body: 'Needs your answer' });
      else if (r.n > before) {
        const d = r.n - before;
        notices.push({ id: r.id, title: r.name, body: d + ' new message' + (d > 1 ? 's' : '') });
      }
    }
  }
  return {
    snap,
    msg: {
      type: 'update',
      total: rows.reduce((a, r) => a + r.n, 0),
      asking: rows.filter((r) => r.asking).length,
      notices,
    },
  };
}
