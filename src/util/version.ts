import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** What this hub process runs: `id` changes whenever the code does, `short` and `subject` are for the board's tooltip. */
export interface HubVersion {
  id: string;
  short: string;
  subject: string;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    timeout: 3000,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

/** Read once at start-up from the checkout the hub runs from. Without git: the package version plus the start time (every restart then counts as new). */
export function readVersion(root: string, now: number = Date.now()): HubVersion {
  try {
    const id = git(root, 'rev-parse', 'HEAD');
    if (/^[0-9a-f]{7,64}$/.test(id))
      return { id, short: id.slice(0, 7), subject: git(root, 'log', '-1', '--format=%s') };
  } catch {
    // fall through
  }
  let pkg = 'unknown';
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version ?? pkg;
  } catch {
    // keep 'unknown'
  }
  return { id: `${pkg}@${now}`, short: pkg, subject: '' };
}
