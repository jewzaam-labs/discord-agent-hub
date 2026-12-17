import os from 'node:os';

export interface CpuTimes {
  idle: number;
  total: number;
}

/** Summed CPU times of all cores (ms since boot, per os.cpus()). */
export function readCpu(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** CPU use in percent between two readings; 0 when no time passed. */
export function cpuPercent(prev: CpuTimes, cur: CpuTimes): number {
  const dt = cur.total - prev.total;
  if (dt <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(100 * (1 - (cur.idle - prev.idle) / dt))));
}

export interface HostStats {
  cpu: number; // percent of all cores since the previous reading
  mem: number; // percent of physical memory in use
}

let prev = readCpu();
let last: (HostStats & { at: number }) | null = null;

/** Current host CPU and memory in percent. Readings closer than 2 s share one result, so many browsers cost one sample. */
export function hostStats(now = Date.now(), read = readCpu): HostStats {
  if (last && now - last.at < 2000) return { cpu: last.cpu, mem: last.mem };
  const cur = read();
  const total = os.totalmem();
  last = { at: now, cpu: cpuPercent(prev, cur), mem: Math.round((100 * (total - os.freemem())) / total) };
  prev = cur;
  return { cpu: last.cpu, mem: last.mem };
}
