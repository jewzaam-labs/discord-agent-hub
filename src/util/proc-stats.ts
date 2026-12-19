// Who is using the host's CPU and memory, rolled up per thread: a point-in-time snapshot of the process list, not a history.
// A process belongs to a thread when it (or an ancestor) is that thread's Claude session (--session-id / --resume <uuid>) or the automatic review of a
// PR that thread opened; the hub and the runner are "Hub"; everything else is "system" and grouped by program name. Command lines are read here only to
// decide ownership and never leave this module: the board gets names and numbers.
import { execFile } from 'node:child_process';
import os from 'node:os';
import { cpuPercent, readCpu } from './host-stats.ts';
import type { CpuTimes } from './host-stats.ts';

export interface ProcRow {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
  mem: number; // working set, bytes
  cpuTime: number; // kernel + user time, 100 ns units (cumulative)
}

export interface Owners {
  /** Claude session id -> thread id. */
  sessions: Map<string, string>;
  /** "repo#n" (lower case) of a PR -> the thread that opened it, or null when no thread is known. */
  reviews: Map<string, string | null>;
}

export interface Consumer {
  kind: 'thread' | 'hub' | 'system';
  threadId?: string;
  label: string;
  cpu: number; // percent of all cores
  memMb: number;
}

export interface HostProcs {
  t: number; // when the processes were read (ms epoch)
  cpu: Consumer[]; // busiest first, only those actually using CPU
  mem: Consumer[]; // largest first
}

const TOP = 5;
const MIN_CPU = 0.5; // percent of all cores: below this a consumer is idle and is not listed
const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
// The runner starts every Claude session under a host process whose config file is named <session id>.<gen>.cfg.json; Claude's own command line carries no id.
const SESSION = new RegExp(String.raw`(?:--session-id|--resume)[ =]+"?${UUID}|[\\/]${UUID}\.[0-9a-f]+\.cfg\.json`, 'i');
const REVIEW = /[\\/]([^\\/\s"]+)[\\/]\.worktrees[\\/]pr-autoreview-(\d+)/i;

type Owner = { kind: 'thread'; threadId: string } | { kind: 'hub' } | { kind: 'system'; label: string };

/** Who a process belongs to: its own or an ancestor's claim, nearest first; otherwise "system" under its program name. */
export function ownerOf(p: ProcRow, byPid: Map<number, ProcRow>, owners: Owners, selfPid: number): Owner {
  let cur: ProcRow | undefined = p;
  for (let i = 0; cur && i < 16; i++, cur = byPid.get(cur.ppid)) {
    if (cur.pid === selfPid) return { kind: 'hub' };
    const s = SESSION.exec(cur.cmd); // before the hub test: a session host runs from the runner's folder
    const id = s?.[1] ?? s?.[2];
    const t = id ? owners.sessions.get(id.toLowerCase()) : undefined;
    if (t) return { kind: 'thread', threadId: t };
    if (/discord-agent-(hub|runner)/i.test(cur.cmd)) return { kind: 'hub' };
    const r = REVIEW.exec(cur.cmd);
    if (r) {
      const tid = owners.reviews.get(`${r[1]!.toLowerCase()}#${r[2]}`);
      return tid ? { kind: 'thread', threadId: tid } : { kind: 'hub' }; // a review no thread opened counts against the hub
    }
  }
  return { kind: 'system', label: p.name.replace(/\.exe$/i, '') };
}

/** Rolls two process samples up per owner. elapsedMs is the time between them; cores scales CPU to percent of the whole machine. */
export function rollUp(
  prev: Map<number, number>,
  procs: ProcRow[],
  owners: Owners,
  elapsedMs: number,
  cores: number,
  selfPid: number,
  now: number,
  hostCpu: number | null = null, // percent of the whole machine over the same window, from the OS counters
): HostProcs {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const acc = new Map<string, Consumer>();
  for (const p of procs) {
    if (p.pid === 0) continue; // "System Idle Process": its time is the CPU nobody used, not a consumer
    const o = ownerOf(p, byPid, owners, selfPid);
    const key = o.kind === 'thread' ? `t:${o.threadId}` : o.kind === 'hub' ? 'hub' : `s:${o.label.toLowerCase()}`;
    let c = acc.get(key);
    if (!c) {
      c =
        o.kind === 'thread'
          ? { kind: 'thread', threadId: o.threadId, label: '', cpu: 0, memMb: 0 }
          : o.kind === 'hub'
            ? { kind: 'hub', label: 'Hub (main)', cpu: 0, memMb: 0 }
            : { kind: 'system', label: o.label, cpu: 0, memMb: 0 };
      acc.set(key, c);
    }
    const before = prev.get(p.pid);
    if (before !== undefined && p.cpuTime >= before && elapsedMs > 0)
      c.cpu += ((p.cpuTime - before) / 1e4 / elapsedMs / cores) * 100; // 100 ns units -> ms
    c.memMb += p.mem / 1_048_576;
  }
  // What the processes seen at both readings cannot explain (processes that started and ended between them, the kernel's own time) is the gap
  // between the machine's total and the sum of the listed consumers: shown as one row so the list adds up to the number above it.
  const seen = [...acc.values()].reduce((a, c) => a + c.cpu, 0);
  const gap = hostCpu === null ? 0 : hostCpu - seen;
  const all = [...acc.values()].map((c) => ({ ...c, cpu: Math.round(c.cpu * 10) / 10, memMb: Math.round(c.memMb) }));
  return {
    t: now,
    cpu: [
      ...all,
      ...(gap >= MIN_CPU
        ? [{ kind: 'system' as const, label: 'Short-lived processes', cpu: Math.round(gap * 10) / 10, memMb: 0 }]
        : []),
    ]
      .filter((c) => c.cpu >= MIN_CPU)
      .sort((a, b) => b.cpu - a.cpu)
      .slice(0, TOP),
    mem: all.sort((a, b) => b.memMb - a.memMb).slice(0, TOP),
  };
}

const SCRIPT = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  'Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = [int]$_.ProcessId; pp = [int]$_.ParentProcessId; n = [string]$_.Name; c = [string]$_.CommandLine; m = [int64]$_.WorkingSetSize; t = [int64]($_.KernelModeTime + $_.UserModeTime) } } | ConvertTo-Json -Compress',
].join('; ');

/** Parses the sweep's output. A failure is reported with a fixed message: parse errors quote the input, and the input holds other programs' command lines. */
export function parseProcs(stdout: string): ProcRow[] {
  let raw: { p: number; pp: number; n: string; c: string; m: number; t: number }[] | { p: number };
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error('process list is not JSON');
  }
  const rows = Array.isArray(raw) ? raw : [raw as never];
  return rows
    .filter((r) => !(r.c ?? '').includes('Get-CimInstance Win32_Process')) // this very sweep
    .map((r) => ({ pid: r.p, ppid: r.pp, name: r.n, cmd: (r.c ?? '').slice(0, 2000), mem: r.m, cpuTime: r.t }));
}

/** The host's process list (Windows). Rejects, with a message free of process data, when PowerShell fails or times out. */
export function listProcs(): Promise<ProcRow[]> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', SCRIPT],
      { timeout: 30_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err)
          return reject(
            new Error(
              `process list failed (${(err as NodeJS.ErrnoException).code ?? (err.killed ? 'timeout' : 'error')})`,
            ),
          );
        try {
          resolve(parseProcs(stdout));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

export interface SamplerOptions {
  list?: () => Promise<ProcRow[]>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  cores?: number;
  selfPid?: number;
  ttlMs?: number; // a result younger than this is shared by every caller
  cpuTimes?: () => CpuTimes; // the machine's CPU counters (tests)
  gapMs?: number; // between the two readings when there is no recent one to compare with
}

/** One shared snapshot: a caller within ttlMs of the last one gets it; otherwise the processes are read again (two readings when the last one is old). */
export class ProcSampler {
  private readonly list: () => Promise<ProcRow[]>;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly cores: number;
  private readonly selfPid: number;
  private readonly ttlMs: number;
  private readonly gapMs: number;
  private readonly cpuTimes: () => CpuTimes;
  private last: { at: number; result: HostProcs } | null = null;
  private prev: { at: number; cpu: Map<number, number>; host: CpuTimes } | null = null;
  private inflight: Promise<HostProcs> | null = null;

  constructor(o: SamplerOptions = {}) {
    this.list = o.list ?? listProcs;
    this.now = o.now ?? Date.now;
    this.wait = o.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.cores = o.cores ?? Math.max(1, os.cpus().length);
    this.selfPid = o.selfPid ?? process.pid;
    this.ttlMs = o.ttlMs ?? 15_000;
    this.gapMs = o.gapMs ?? 2000;
    this.cpuTimes = o.cpuTimes ?? readCpu;
  }

  sample(owners: () => Owners): Promise<HostProcs> {
    if (this.last && this.now() - this.last.at < this.ttlMs) return Promise.resolve(this.last.result);
    this.inflight ??= this.run(owners).finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async run(owners: () => Owners): Promise<HostProcs> {
    const cpuOf = (rows: ProcRow[]) => new Map(rows.map((r) => [r.pid, r.cpuTime]));
    let basis = this.prev && this.now() - this.prev.at < 60_000 ? this.prev : null;
    if (!basis) {
      const a = await this.list();
      basis = { at: this.now(), cpu: cpuOf(a), host: this.cpuTimes() };
      await this.wait(this.gapMs);
    }
    const rows = await this.list();
    const at = this.now();
    const host = this.cpuTimes();
    const result = rollUp(
      basis.cpu,
      rows,
      owners(),
      at - basis.at,
      this.cores,
      this.selfPid,
      at,
      cpuPercent(basis.host, host),
    );
    this.prev = { at, cpu: cpuOf(rows), host };
    this.last = { at, result };
    return result;
  }
}
