import fs from 'node:fs';
import type { Quota } from './types.ts';

export interface QuotaFile {
  percentLeft: number;
  resetsAt?: string | number | null;
  label?: string;
}

const STALE_MS = 15 * 60_000;

// null hides the chip: no file, unreadable, older than 15 minutes (the writer is gone) or invalid.
export function readQuota(file: string | undefined, now: number): Quota | null {
  if (!file) return null;
  try {
    if (now - fs.statSync(file).mtimeMs > STALE_MS) return null;
    const q = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) as Partial<QuotaFile> | null;
    if (typeof q?.percentLeft !== 'number' || !Number.isFinite(q.percentLeft)) return null;
    let resetsAt: number | null = null;
    if (typeof q.resetsAt === 'number' && Number.isFinite(q.resetsAt))
      resetsAt = q.resetsAt < 1e11 ? q.resetsAt * 1000 : q.resetsAt; // seconds or ms
    else if (typeof q.resetsAt === 'string' && !Number.isNaN(Date.parse(q.resetsAt))) resetsAt = Date.parse(q.resetsAt);
    return {
      percentLeft: Math.min(100, Math.max(0, q.percentLeft)),
      resetsAt,
      label: typeof q.label === 'string' && q.label.trim() ? q.label.trim().slice(0, 40) : '7-day',
    };
  } catch {
    return null;
  }
}
