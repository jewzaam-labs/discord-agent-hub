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
  cpu: number | null; // percent of all cores over the last ~5 s; null until the first window has been read (the first seconds after a start)
  mem: number; // percent of physical memory in use
}

let prev = readCpu();
let last: (HostStats & { at: number }) | null = null;
const WINDOW_MS = 5000;

function sample(now: number, read: () => CpuTimes): void {
  const cur = read();
  const total = os.totalmem();
  last = { at: now, cpu: cpuPercent(prev, cur), mem: Math.round((100 * (total - os.freemem())) / total) };
  prev = cur;
}

// CPU is the average of the LAST few seconds, kept fresh by a timer: a reading that spans however long it was since the previous request (a startup
// burst, a minute-old poll) is not "now". unref: the timer never keeps the process alive.
setInterval(() => sample(Date.now(), readCpu), WINDOW_MS).unref();

/** Current host CPU (average of the last ~5 s) and memory in percent. Many browsers share the timer's reading. */
export function hostStats(now = Date.now(), read = readCpu): HostStats {
  if (last && now - last.at > 2 * WINDOW_MS) sample(now, read); // the timer is not running (tests) or stalled
  return last
    ? { cpu: last.cpu, mem: last.mem }
    : { cpu: null, mem: Math.round((100 * (os.totalmem() - os.freemem())) / os.totalmem()) };
}
