// One small structured logger for the hub and the drop: `<ISO timestamp> <LEVEL> <name>: <message> key=value ...`
// (the baseline asctime/levelname/name/message of the logging standard). Existing call sites keep their positional
// `log(what, ...details)` shape; a bare call logs at WARNING, the explicit methods choose the level.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { full } from './errors.ts';

export type Level = 'debug' | 'info' | 'warn' | 'error' | 'critical';
export type Fields = Record<string, unknown>;
const RANK: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3, critical: 4 };
const LABEL: Record<Level, string> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARNING',
  error: 'ERROR',
  critical: 'CRITICAL',
};

/** A logger is callable (bare call = WARNING) and has the level methods and child(). Plain functions are accepted wherever a Log is. */
export type Log = ((...a: unknown[]) => void) & {
  debug?: (msg: string, fields?: Fields) => void;
  info?: (msg: string, fields?: Fields) => void;
  warn?: (msg: string, fields?: Fields) => void;
  error?: (msg: string, fields?: Fields) => void;
  critical?: (msg: string, fields?: Fields) => void;
};
export type Logger = Required<Pick<Log, Level>> & ((...a: unknown[]) => void) & { child(name: string): Logger };

/** Logs at `level` through a Log that may be a plain function (tests, null sinks): then it is a bare call with the fields appended. */
export function logAt(log: Log | undefined, level: Level, msg: string, fields?: Fields): void {
  const m = log?.[level];
  if (m) m(msg, fields);
  else log?.(msg, ...(fields ? [fields] : []));
}

export interface LoggerOptions {
  name: string;
  /** --debug: show DEBUG. --quiet: only WARNING and above. Debug wins over quiet. */
  debug?: boolean;
  quiet?: boolean;
  /** --log-file: all output goes here (appended, owner-only) instead of stderr. */
  file?: string;
  now?: () => Date;
  write?: (line: string) => void;
}

/** `~` expanded, made absolute. */
export const resolveLogFile = (p: string): string =>
  path.resolve(p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(1)) : p);

const fmt = (v: unknown): string =>
  typeof v === 'string' ? v : v instanceof Error ? full(v) : (JSON.stringify(v) ?? String(v));
const field = ([k, v]: [string, unknown]): string => {
  const s = fmt(v);
  return `${k}=${/[\s"=]/.test(s) || s === '' ? JSON.stringify(s) : s}`;
};

export function createLogger(o: LoggerOptions): Logger {
  const min = RANK[o.debug ? 'debug' : o.quiet ? 'warn' : 'info'];
  const now = o.now ?? (() => new Date());
  let write = o.write;
  if (!write) {
    if (o.file) {
      const fd = fs.openSync(resolveLogFile(o.file), 'a', 0o600);
      write = (line) => fs.writeSync(fd, line);
    } else write = (line) => void process.stderr.write(line);
  }
  const make = (name: string): Logger => {
    const at =
      (level: Level) =>
      (msg: string, fields?: Fields): void => {
        if (RANK[level] < min) return;
        const tail = fields ? Object.entries(fields).map(field) : [];
        write(`${now().toISOString()} ${LABEL[level]} ${name}: ${[msg, ...tail].join(' ')}\n`);
      };
    const f = ((...a: unknown[]) => at('warn')(a.map(fmt).join(' '))) as Logger;
    for (const l of Object.keys(RANK) as Level[]) f[l] = at(l);
    f.child = make;
    return f;
  };
  return make(o.name);
}

/** The flags every entry point shares: --debug, --quiet/-q, --log-file <path>. True when `x` was one of them (a value is taken via `value`). */
export function takeLogFlag(
  x: string,
  into: { debug?: boolean; quiet?: boolean; logFile?: string },
  value: () => string,
): boolean {
  if (x === '--debug') into.debug = true;
  else if (x === '--quiet' || x === '-q') into.quiet = true;
  else if (x === '--log-file') into.logFile = resolveLogFile(value());
  else return false;
  return true;
}

/** Last resort for a long-running process: log the failure at CRITICAL/ERROR, let cleanup run (capped), exit 1. */
export function installCrashHandlers(
  log: Log,
  cleanup: () => Promise<unknown> = async () => {},
  proc: {
    on(ev: 'uncaughtException' | 'unhandledRejection', fn: (e: unknown) => void): unknown;
    exit(code?: number): unknown;
  } = process,
  capMs = 10_000,
): void {
  let dying = false;
  const die = (level: 'critical' | 'error', what: string, e: unknown): void => {
    logAt(log, level, what, { detail: full(e) });
    if (dying) {
      proc.exit(1);
      return;
    }
    dying = true;
    const t = setTimeout(() => proc.exit(1), capMs);
    t.unref();
    void cleanup().then(
      () => proc.exit(1),
      () => proc.exit(1),
    );
  };
  proc.on('uncaughtException', (e) => die('critical', 'uncaught exception', e));
  proc.on('unhandledRejection', (e) => die('error', 'unhandled rejection', e));
}
