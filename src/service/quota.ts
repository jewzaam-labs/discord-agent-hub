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

const WINDOWS = [
  ['seven_day', '7-day', 168],
  ['five_hour', '5-hour', 5],
] as const;
export const QUOTA_QUERY =
  '{__name__=~"claude_quota_(utilization_ratio|resets_timestamp_seconds|last_collection_timestamp_seconds)"}';

/**
 * Turns the /api/v1/query JSON for QUOTA_QUERY (the automated-review-quota series) into the same Quota the file gives (seven_day on top, five_hour nested).
 * null when seven_day is missing, the body is not a Prometheus result, or the last collection is older than 15 minutes (the prober stalled).
 */
export function quotaFromPrometheus(body: unknown, now: number, log?: Pick<Logger, 'warn'>): Quota | null {
  const b = body as { status?: unknown; data?: { result?: unknown } } | null;
  if (b?.status !== 'success' || !Array.isArray(b.data?.result)) {
    log?.warn('quota prometheus: response is not a successful query result (status or data.result)');
    return null;
  }
  const val = new Map<string, { v: number; ts: number }>();
  let dup = false;
  for (const r of b.data.result as Array<{ metric?: Record<string, string>; value?: [unknown, unknown] }>) {
    const v = Number(r?.value?.[1]);
    if (!r?.metric?.__name__ || !Number.isFinite(v)) continue;
    const key = `${r.metric.__name__}|${r.metric.window ?? ''}`;
    const ts = Number(r.value?.[0]);
    const old = val.get(key);
    dup ||= old !== undefined;
    // duplicates (same name and window, other labels such as two scrape jobs): the sample with the newest timestamp wins, the first listed on a tie
    if (!old || ts > old.ts) val.set(key, { v, ts });
  }
  if (dup) log?.warn('quota prometheus: duplicate claude_quota series with different labels; using the newest sample');
  const last = val.get('claude_quota_last_collection_timestamp_seconds|')?.v;
  if (last === undefined) {
    log?.warn(
      'quota prometheus: no claude_quota_last_collection_timestamp_seconds series (wrong URL or renamed metric?)',
    );
    return null;
  }
  if (now - last * 1000 > STALE_MS) {
    log?.warn('quota prometheus: last collection is older than 15 minutes (the prober stalled)');
    return null;
  }
  const [main, five] = WINDOWS.map(([key, label, windowHours]) => {
    const used = val.get(`claude_quota_utilization_ratio|${key}`)?.v;
    if (used === undefined) return null;
    const reset = val.get(`claude_quota_resets_timestamp_seconds|${key}`)?.v;
    return win(
      { percentLeft: (1 - used) * 100, label, windowHours },
      reset === undefined ? null : parseResets(reset),
      label,
    );
  });
  if (!main) log?.warn('quota prometheus: no claude_quota_utilization_ratio series for seven_day');
  return main ? { ...main, ...(five ? { fiveHour: five } : {}) } : null;
}

/** Polls Prometheus; get() is the synchronous reader the hub's quota callback needs. Read-only query, no credential. */
export function pollQuotaPrometheus(
  baseUrl: string,
  log: Pick<Logger, 'warn'>,
  opts: { intervalMs?: number; fetchImpl?: typeof fetch; now?: () => number } = {},
): { get: () => Quota | null; refresh: () => Promise<void>; stop: () => void } {
  const { intervalMs = 60_000, fetchImpl = fetch, now = Date.now } = opts;
  const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/query?query=${encodeURIComponent(QUOTA_QUERY)}`;
  let cached: { body: unknown; at: number } | null = null;
  const refresh = async (): Promise<void> => {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      cached = { body: await res.json().catch(() => null), at: now() };
      quotaFromPrometheus(cached.body, now(), log); // validate once per poll so a bad URL or renamed metric is logged
    } catch (e) {
      log.warn(`quota prometheus ${baseUrl}: ${(e as Error).message}`);
    }
  };
  void refresh();
  const timer = setInterval(() => void refresh(), intervalMs);
  timer.unref();
  return {
    get: () => (cached && now() - cached.at <= STALE_MS ? quotaFromPrometheus(cached.body, now()) : null),
    refresh,
    stop: () => clearInterval(timer),
  };
}
