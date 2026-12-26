import fs from 'node:fs';
import type { Quota, QuotaWindow } from './types.ts';
import type { Logger } from '../util/logger.ts';

export interface QuotaFile {
  percentLeft: number;
  resetsAt?: string | number | null;
  label?: string;
  windowHours?: number;
  fiveHour?: Partial<QuotaFile> | null; // present only when the plan has a 5-hour window (Max); same fields as the top level
}

const STALE_MS = 15 * 60_000;

function parseResets(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v; // seconds or ms
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return Date.parse(v);
  return null;
}

function win(q: Partial<QuotaFile>, resetsAt: number | null, fallback: string): QuotaWindow {
  return {
    percentLeft: Math.min(100, Math.max(0, q.percentLeft as number)),
    resetsAt,
    label: typeof q.label === 'string' && q.label.trim() ? q.label.trim().slice(0, 40) : fallback,
    ...(typeof q.windowHours === 'number' && Number.isFinite(q.windowHours) && q.windowHours > 0
      ? { windowMs: q.windowHours * 3_600_000 }
      : {}),
  };
}

// null hides the chip: no file, unreadable, invalid, or the window it describes has already reset. A file older than 15 minutes (the writer stalled)
// still gives the last known value with asOf set, so the board can mark it stale instead of losing it.
// log gets read and parse failures (not stale files) so a bad path is visible; the caller rate-limits it.
export function readQuota(file: string | undefined, now: number, log?: Pick<Logger, 'warn'>): Quota | null {
  if (!file) return null;
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const q = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) as Partial<QuotaFile> | null;
    if (typeof q?.percentLeft !== 'number' || !Number.isFinite(q.percentLeft)) {
      log?.warn(`quota file ${file}: percentLeft must be a finite number`);
      return null;
    }
    const resetsAt = parseResets(q.resetsAt);
    const stale = now - mtime > STALE_MS;
    if (stale && resetsAt !== null && resetsAt < now) return null; // that window is over: the number no longer means anything
    const f = q.fiveHour;
    const fr = parseResets(f?.resetsAt);
    // an invalid 5-hour window, or one that has reset while the file is stale, is left out; the main window is unaffected
    const five =
      typeof f?.percentLeft === 'number' && Number.isFinite(f.percentLeft) && !(stale && fr !== null && fr < now)
        ? { ...win(f, fr, '5-hour') }
        : null;
    return {
      ...win(q, resetsAt, '7-day'),
      ...(stale ? { asOf: mtime } : {}),
      ...(five ? { fiveHour: five } : {}),
    };
  } catch (e) {
    // a SyntaxError message can quote file content (see util/store.ts): log only that it is not JSON
    log?.warn(`quota file ${file}: ${e instanceof SyntaxError ? 'not valid JSON' : (e as Error).message}`);
    return null;
  }
}
