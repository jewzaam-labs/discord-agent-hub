// Split text into pieces of at most `max` UTF-16 units (Discord counts these), preferring newline boundaries.
// Never cuts a surrogate pair. A split inside a ``` fence closes the fence at the end of the chunk and reopens it in the next.
const CLOSE = '\n```';
const FENCE = /^\s*```/;

export function chunk(text: string, max = 2000): string[] {
  text = String(text);
  if (text === '') return [];
  const out: string[] = [];
  let cur = '';
  let real = false; // cur holds content, not just a reopening fence line
  let fence: string | null = null; // opener while inside a fence
  const flush = (last?: boolean): void => {
    if (!real) return;
    out.push(fence && !last ? cur + CLOSE : cur);
    cur = fence || '';
    real = false;
  };
  const add = (s: string): void => {
    cur = real || fence ? cur + '\n' + s : s;
    real = true;
  };
  for (const line of text.split('\n')) {
    const f = FENCE.test(line);
    let l = line;
    for (;;) {
      const lim = max - (fence || f ? CLOSE.length : 0);
      const sep = real || fence ? 1 : 0;
      if (cur.length + sep + l.length <= lim) {
        add(l);
        break;
      }
      if (real) {
        flush();
        continue;
      }
      let n = lim - cur.length - sep; // cur holds only the reopener (or nothing) and l still does not fit: hard split
      if (/[\ud800-\udbff]/.test(l[n - 1] || '')) n--; // would cut a surrogate pair
      if (n < 1) n = lim - cur.length - sep;
      add(l.slice(0, n));
      flush();
      l = l.slice(n);
    }
    if (f) fence = fence ? null : line.trim().slice(0, 20);
  }
  flush(true);
  return out;
}
