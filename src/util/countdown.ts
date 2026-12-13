// Board countdowns: the two largest units, no zero padding.
export function fmtCountdown(seconds: number): [string, string] {
  const s = Math.max(0, Math.floor(seconds));
  if (s >= 86400) return [`${Math.floor(s / 86400)}d`, `${Math.floor((s % 86400) / 3600)}h`];
  if (s >= 3600) return [`${Math.floor(s / 3600)}h`, `${Math.floor((s % 3600) / 60)}m`];
  return [`${Math.floor(s / 60)}m`, `${s % 60}s`];
}

export function fmtCountdownText(seconds: number): string {
  return fmtCountdown(seconds).join(' ');
}

// Elapsed ms as the largest single unit, floored.
export function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s >= 86400) return `${Math.floor(s / 86400)}d`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h`;
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return `${s}s`;
}
