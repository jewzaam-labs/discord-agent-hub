// One small structured logger for the hub and the drop: `<ISO timestamp> <LEVEL> <name>: <message> key=value ...`
// (the baseline asctime/levelname/name/message of the logging standard). Components take a Logger (or a Pick of it)
// and call `log.info/warn/error(message, fields?)`, choosing the level at the call site.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { full } from './errors.ts';
import { ensureOwnerOnlyFile } from './store.ts';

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

export type Logger = Record<Level, (msg: string, fields?: Fields) => void> & { child(name: string): Logger };

/** A logger that drops everything: the default for components, and for tests that do not look at the log. */
export const nullLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  critical() {},
  child: () => nullLogger,
};

export interface LoggerOptions {
  name: string;
  /** --debug: show DEBUG. --quiet: only WARNING and above. Debug wins over quiet. */
  debug?: boolean;
  quiet?: boolean;
  /** --log-file: all output goes here (appended, owner-only) instead of stderr. Opened at creation, so a bad path fails the start. */
  file?: string;
  /** --dryrun: only check that the log file's folder is writable; create nothing. */
  dryrun?: boolean;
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
  let fd: number | undefined;
  let openError: unknown;
  const toFile = (line: string): void => {
    if (openError) throw openError;
    if (fd === undefined) {
      const file = resolveLogFile(o.file!);
      try {
        fd = fs.openSync(file, 'a', 0o600);
        ensureOwnerOnlyFile(file);
      } catch (e) {
        if (fd !== undefined) fs.closeSync(fd);
        fd = undefined;
        openError = e; // do not retry (and re-run icacls) on every line
        throw e;
      }
    }
    fs.writeSync(fd, line);
  };
  if (o.file && !o.write) {
    const file = resolveLogFile(o.file);
    if (o.dryrun) {
      try {
        fs.accessSync(path.dirname(file), fs.constants.W_OK);
      } catch {
        throw new Error(`log file ${file}: its folder does not exist or is not writable`);
      }
    } else {
      try {
        toFile(''); // open (and secure) now: a bad --log-file fails the start instead of falling back to stderr later
      } catch (e) {
        throw new Error(`cannot open log file ${file}: ${(e as Error).message}`);
      }
    }
  }
  const sink = o.write ?? (o.file && !o.dryrun ? toFile : (line: string) => void process.stderr.write(line));
  let warned = false;
  // A failing sink must never throw into the caller (crash handlers log through here): fall back to stderr.
  const write = (line: string): void => {
    try {
      sink(line);
    } catch (e) {
      try {
        if (!warned) process.stderr.write(`log output failed (${(e as Error).message}), writing to stderr\n`);
        warned = true;
        process.stderr.write(line);
      } catch {
        /* nowhere left to log */
      }
    }
  };
  const make = (name: string): Logger => {
    const at =
      (level: Level) =>
      (msg: string, fields?: Fields): void => {
        if (RANK[level] < min) return;
        const tail = fields ? Object.entries(fields).map(field) : [];
        write(`${now().toISOString()} ${LABEL[level]} ${name}: ${[msg, ...tail].join(' ')}\n`);
      };
    return {
      debug: at('debug'),
      info: at('info'),
      warn: at('warn'),
      error: at('error'),
      critical: at('critical'),
      child: make,
    };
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
  log: Pick<Logger, 'error' | 'critical'>,
  cleanup: () => Promise<unknown> = async () => {},
  proc: {
    on(ev: 'uncaughtException' | 'unhandledRejection', fn: (e: unknown) => void): unknown;
    exit(code?: number): unknown;
  } = process,
  capMs = 10_000,
): void {
  let dying = false;
  const die = (level: 'critical' | 'error', what: string, e: unknown): void => {
    log[level](what, { detail: full(e) });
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
