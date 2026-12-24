// Time parsing for !in / !at / !remind (US Eastern, am/pm required). Port of the router's schedule.js.
const TZ = 'America/New_York';
const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hourCycle: 'h23',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  wd: string;
}

function wall(t: number): Wall {
  const p: Record<string, string> = {};
  for (const x of fmt.formatToParts(t)) p[x.type] = x.value;
  return { y: +p['year']!, mo: +p['month']!, d: +p['day']!, h: +p['hour']!, mi: +p['minute']!, wd: p['weekday']! };
}
const key = (w: Wall): number => Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);

// The instant whose ET wall time is y-mo-d h:mi. Fall-back (two instants): the first. Spring-forward gap (none): the first valid minute after it.
export function etInstant(y: number, mo: number, d: number, h: number, mi: number): number {
  const target = Date.UTC(y, mo - 1, d, h, mi);
  for (const off of [4, 5]) {
    const t = target + off * 3600000; // EDT is UTC-4 (the earlier instant), EST UTC-5
    if (key(wall(t)) === target) return t;
  }
  for (let t = target + 4 * 3600000; ; t += 60000) if (key(wall(t)) > target) return t;
}

export function fmtDue(t: number): string {
  const w = wall(t);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${w.wd} ${w.y}-${p(w.mo)}-${p(w.d)} ${w.h % 12 || 12}:${p(w.mi)} ${w.h < 12 ? 'AM' : 'PM'} ET`;
}

/** 24-hour clock time in the owner's zone, e.g. `15:42 ET`. */
export function fmtHm(t: number): string {
  const w = wall(t);
  return `${String(w.h).padStart(2, '0')}:${String(w.mi).padStart(2, '0')} ET`;
}

const BARE = /^\d{1,2}(:\d{2})?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DUR = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;
const MAX_DUR_MS = 366 * 86_400_000;
const TIME_HELP = 'a time like 10am, 3:30pm, noon or midnight (am/pm is required)';

function clock(tok: string): { h: number; mi: number } | { error: string } | null {
  if (/^noon$/i.test(tok)) return { h: 12, mi: 0 };
  if (/^midnight$/i.test(tok)) return { h: 0, mi: 0 };
  if (BARE.test(tok)) return { error: `"${tok}" needs am/pm, e.g. ${tok.includes(':') ? '10:30am' : '10am'}` };
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)$/i.exec(tok);
  if (!m) return null;
  const h = +m[1]!;
  const mi = m[2] ? +m[2] : 0;
  if (h < 1 || h > 12 || mi > 59) return { error: `"${tok}" is not a valid time` };
  return { h: (h % 12) + (m[3]!.toLowerCase() === 'pm' ? 12 : 0), mi };
}

function duration(tok: string): number | null {
  const m = DUR.exec(tok);
  if (!m || !(m[1] || m[2] || m[3])) return null;
  return (+(m[1] ?? 0) * 3600 + +(m[2] ?? 0) * 60 + +(m[3] ?? 0)) * 1000;
}

export function parseWhen(
  kind: 'in' | 'at' | 'remind',
  arg: string,
  now: number,
): { due: number; text: string } | { error: string } {
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(arg.trim());
  if (!m) return { error: `!${kind} needs a time and a message` };
  const noText = { error: `!${kind} needs a message after the time` };
  const first = m[1]!;
  const rest0 = m[2] ?? '';
  const dur = kind !== 'at' ? duration(first) : null;
  if (dur && dur > MAX_DUR_MS) return { error: `!${kind}: a duration can be at most 366 days` };
  if (dur) return rest0.trim() ? { due: now + dur, text: rest0.trim() } : noText;
  if (kind === 'in') return { error: '!in takes a duration like 30s, 10m, 2h or 1h30m, then the message' };

  const w = wall(now);
  let date: [number, number, number] | null = null;
  let tok: string | undefined = first;
  let rest = rest0;
  const d = DATE.exec(first);
  if (d) {
    const [y, mo, dd] = [+d[1]!, +d[2]!, +d[3]!];
    const chk = new Date(Date.UTC(y, mo - 1, dd));
    if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== dd)
      return { error: `"${first}" is not a valid date` };
    date = [y, mo, dd];
    const m2 = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest0.trim());
    tok = m2?.[1];
    rest = m2?.[2] || '';
  }
  const c = tok ? clock(tok) : null;
  if (c && 'error' in c) return c;
  let text = rest.trim();
  let due: number;
  if (date) {
    if (!c) text = (tok ? `${tok} ${rest}` : '').trim(); // date only: 8:00 am, the word after it starts the message
    due = etInstant(date[0], date[1], date[2], c ? c.h : 8, c ? c.mi : 0);
    if (due <= now) return { error: `${fmtDue(due)} is already past` };
  } else {
    if (!c)
      return {
        error: `!${kind} takes ${kind === 'remind' ? 'a duration (10m) or ' : ''}${TIME_HELP}, or a date like 2026-12-09 [10am]`,
      };
    due = etInstant(w.y, w.mo, w.d, c.h, c.mi);
    if (due <= now) {
      const n = new Date(Date.UTC(w.y, w.mo - 1, w.d + 1));
      due = etInstant(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate(), c.h, c.mi);
    }
  }
  return text ? { due, text } : noText;
}
