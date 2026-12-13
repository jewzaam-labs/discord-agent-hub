/** Per-key log gate: true at most once per window per key; the map is bounded (oldest evicted). */
export function makeLogGate(now: () => number, windowMs = 60_000, max = 1000): (key: string) => boolean {
  const last = new Map<string, number>();
  return (key) => {
    const t = now();
    const prev = last.get(key);
    if (prev !== undefined && t - prev < windowMs) return false;
    last.delete(key);
    last.set(key, t);
    if (last.size > max) last.delete(last.keys().next().value!);
    return true;
  };
}
