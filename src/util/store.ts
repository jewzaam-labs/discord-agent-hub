import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let warn: (...a: unknown[]) => void = console.error;
export const setStoreWarn = (fn: (...a: unknown[]) => void): void => {
  warn = fn;
};

// On Windows a failing ACL step throws (fail closed: the hub must not run with state open to other users); HUB_SKIP_ACL=1 skips it on purpose (tests).
export function ensureOwnerOnlyDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch (e) {
      warn('state dir not made owner-only', dir, (e as Error).message);
    }
    return;
  }
  if (process.env['HUB_SKIP_ACL'] === '1') return;
  const user = os.userInfo().username;
  try {
    execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], {
      timeout: 15000,
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch (e) {
    throw new Error(`cannot make ${dir} owner-only: ${(e as Error).message}`);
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
