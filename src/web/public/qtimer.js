// Deadline of an open question on the board (pure, so it is tested without a browser).
export const AMBER_MS = 5 * 60_000;

const span = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

/** What the card shows: `text`, and `amber` in the last five minutes. `askedAt` is when the question arrived. */
export function deadline(expiresAt, now, expired, askedAt) {
  if (expired) return { text: `Expired: no answer in ${span(Math.max(0, expiresAt - askedAt))}`, amber: false };
  const left = expiresAt - now;
  if (left <= 0) return { text: 'Expiring now', amber: true };
  const text =
    left < 60_000 ? `Answer within ${Math.ceil(left / 1000)} s` : `Answer within ${Math.ceil(left / 60_000)} min`;
  return { text, amber: left <= AMBER_MS };
}
