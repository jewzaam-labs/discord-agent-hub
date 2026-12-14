import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Fields } from './logger.ts';

let warn: (msg: string, fields?: Fields) => void = (m, f) => console.error(m, f);
export const setStoreWarn = (fn: (msg: string, fields?: Fields) => void): void => {
  warn = fn;
};

// On Windows a failing ACL step throws (fail closed: the hub must not run with state open to other users); HUB_SKIP_ACL=1 skips it on purpose (tests).
const secured = new Set<string>(); // dirs already locked down: icacls is slow, run it once per dir
let aclRunner: typeof execFileSync = execFileSync; // test seam
export const setAclRunner = (fn: typeof execFileSync): void => {
  aclRunner = fn;
};

export function ensureOwnerOnlyDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (secured.has(dir)) return;
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
      secured.add(dir);
    } catch (e) {
      throw new Error(`cannot make ${dir} owner-only: ${(e as Error).message}`);
    }
    return;
  }
  if (process.env['HUB_SKIP_ACL'] === '1') return;
  const user = os.userInfo().username;
  try {
    aclRunner('icacls', [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], {
      timeout: 15000,
      windowsHide: true,
      stdio: 'ignore',
    });
    secured.add(dir);
  } catch (e) {
    secured.delete(dir);
    throw new Error(`cannot make ${dir} owner-only: ${(e as Error).message}`);
  }
}

/** Owner-only file: chmod 0600 on POSIX (open's mode only applies at creation), a user-only ACL on Windows. Throws on failure (fail closed). */
export function ensureOwnerOnlyFile(file: string): void {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o600);
    } catch (e) {
      throw new Error(`cannot make ${file} owner-only: ${(e as Error).message}`);
    }
    return;
  }
  if (process.env['HUB_SKIP_ACL'] === '1') return;
  try {
    aclRunner('icacls', [file, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], {
      timeout: 15000,
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch (e) {
    throw new Error(`cannot make ${file} owner-only: ${(e as Error).message}`);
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
  } catch (e) {
    warn('store corrupt, set aside', { file, detail: (e as Error).name }); // never the message: it can quote file content
    try {
      fs.renameSync(file, path.join(path.dirname(file), `${path.basename(file)}.corrupt-${Date.now()}`));
    } catch (e2) {
      warn('store corrupt file could not be set aside', {
        file,
        detail: (e2 as NodeJS.ErrnoException).code ?? (e2 as Error).name,
      });
    }
    return undefined;
  }
}

/** JSON.parse for config files: a SyntaxError message can quote file content, so the error names only the file. */
export function parseJsonFile(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}
