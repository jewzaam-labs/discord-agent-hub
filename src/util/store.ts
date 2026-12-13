import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Best effort: a failing ACL step must not stop the hub; HUB_SKIP_ACL=1 skips it (tests).
export function ensureOwnerOnlyDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
    return;
  }
  if (process.env['HUB_SKIP_ACL'] === '1') return;
  const user = process.env['USERNAME'];
  if (!user) return;
  try {
    execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], {
      timeout: 15000,
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch {
    /* best effort */
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function readJson<T>(file: string): T | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    return JSON.parse(raw.replace(/^﻿/, '')) as T;
  } catch {
    try {
      fs.renameSync(file, path.join(path.dirname(file), `${path.basename(file)}.corrupt-${Date.now()}`));
    } catch {
      /* keep going: the caller starts empty either way */
    }
    return undefined;
  }
}
