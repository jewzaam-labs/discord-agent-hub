// Files between the hub and a session that runs in a runner sandbox (runner openshell backend). The hub cannot read a sandbox and the
// sandbox cannot read the hub, so the runner moves the bytes (discord-agent-runner docs/architecture/api.md, routes /file and /upload):
//   out: the paths of `[[file:]]` lines and assistant.file events are sandbox paths. Each is fetched into a hub-owned temp folder; the
//        copy then goes through the same validate / snapshot / drop steps as a laptop file (type, secret names, size, big files to the drop).
//   in:  the files the user sent are uploaded and the session is told the sandbox paths.
// Only active when the runner says so (health `files`): an older runner or the local backend gets today's behaviour, no new request.
import fs from 'node:fs';
import path from 'node:path';
import { RunnerError } from './types.ts';
import type { RunnerPort } from './types.ts';
import { MAX_FETCH_BYTES } from '../runner/client.ts';
import { hubGzDir, nameRefusal } from '../util/files.ts';
import { full } from '../util/errors.ts';
import { nullLogger } from '../util/logger.ts';
import type { Logger } from '../util/logger.ts';
import { ensureOwnerOnlyDir } from '../util/store.ts';

const ENABLED_MS = 30_000;
/**
 * Most bytes fetched from a session sandbox for one reply, all files together. A disk-safety bound for an untrusted source, not a policy:
 * it is far above any real reply, and what the hub does with a file (attach, or the drop above 20 MiB) is decided elsewhere.
 */
export const MAX_REPLY_FETCH_BYTES = 2 * 1024 * 1024 * 1024;

export const sandboxFileHint = (): string =>
  'File sharing: to send the user a screenshot or file, write it under /sandbox/out (or /tmp) and put a line `[[file:<absolute path>]]` in your final reply (one line per file, max 10). ' +
  'Allowed: png jpg gif webp mp4 txt md log csv json pdf zip. Files elsewhere are refused. ' +
  'The line is removed from the message and the file is attached; ' +
  'a file over 20 MiB is stored in your thread out folder in the drop instead and the message says where. ' +
  'Files the user sends you are in /sandbox/in (the message lists them).';

/** A name taken from a sandbox path, safe as one local file name. */
const localName = (p: string): string => {
  const b = path.posix
    .basename(p)
    .replace(/[\\/:*?"<>|\0-\x1f]/g, '_')
    .slice(0, 128);
  return b && b !== '.' && b !== '..' ? b : 'file';
};

export class SandboxFiles {
  private at = 0;
  private on = false;
  private runner: RunnerPort;
  private stateDir: string;
  private now: () => number;
  private log: Logger;
  private budget: number;
  constructor(
    runner: RunnerPort,
    stateDir: string,
    log: Logger = nullLogger,
    now: () => number = Date.now,
    budget: number = MAX_REPLY_FETCH_BYTES,
  ) {
    this.budget = budget;
    this.log = log;
    this.runner = runner;
    this.stateDir = stateDir;
    this.now = now;
  }

  /** True when the runner moves sandbox files. Asked at most every 30 s. Throws when a runner that reported `files` can no longer be asked. */
  async enabled(): Promise<boolean> {
    const r = this.runner;
    if (!r.features || !r.upload || !r.fetchFile) return false;
    if (this.now() - this.at < ENABLED_MS && this.at) return this.on;
    try {
      this.on = (await r.features()).files;
    } catch (e) {
      // A failed probe is never cached. Once the runner has said it moves sandbox files, falling back to hub paths would send the
      // session paths it cannot read: the failure surfaces instead (a RunnerError, and a log line).
      this.log.warn('runner feature probe failed', { detail: String((e as Error)?.message ?? e).slice(0, 200) });
      if (this.on) throw e;
      return false;
    }
    this.at = this.now();
    return this.on;
  }

  /** Upload local files to the session's sandbox; returns the sandbox paths in the same order. Throws on a failed upload. */
  async upload(key: string, files: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const f of files) out.push(await this.runner.upload!(key, path.basename(f), f));
    return out;
  }

  /**
   * Fetch sandbox paths into fresh temp folders under the hub's gz folder (inside the default file root). Returns the local copies and
   * a "(not attached: ...)" line for each path the runner refused. The folders are pushed onto `tmp` for the caller to remove.
   */
  async fetch(key: string, paths: string[], tmp: string[]): Promise<{ paths: string[]; lines: string[] }> {
    const got: string[] = [];
    const lines: string[] = [];
    let left = this.budget;
    for (const p of paths) {
      const name = localName(p);
      // The hub's type and secret-name rules apply to the name: a refused file is never written to the hub's disk.
      const refused = nameRefusal(p);
      if (refused) {
        lines.push(`(not attached: ${name}: ${refused})`);
        continue;
      }
      if (left <= 0) {
        lines.push(`(not attached: ${name}: reply too large)`);
        continue;
      }
      try {
        const base = hubGzDir(this.stateDir);
        ensureOwnerOnlyDir(base);
        const dir = fs.mkdtempSync(path.join(base, 's-'));
        tmp.push(dir);
        const dest = path.join(dir, name);
        await this.runner.fetchFile!(key, p, dest, left);
        left -= fs.statSync(dest).size;
        got.push(dest);
      } catch (e) {
        let why =
          e instanceof RunnerError && e.status >= 400 && e.status < 500 ? e.message : 'the sandbox could not be read';
        if (e instanceof RunnerError && e.status === 413 && left < MAX_FETCH_BYTES) why = 'reply too large';
        this.log.warn('sandbox file fetch failed', {
          id: key,
          file: name,
          status: e instanceof RunnerError ? e.status : undefined,
          detail: e instanceof RunnerError ? e.message : full(e),
        });
        lines.push(`(not attached: ${name}: ${why})`);
      }
    }
    return { paths: got, lines };
  }
}
