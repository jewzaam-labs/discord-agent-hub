// Writes the hub's quotaFile ({percentLeft, resetsAt, label, windowHours, costUsd}) from Anthropic's OAuth usage endpoint plus the host's transcripts.
// Usage: node scripts/quota-writer.mjs <quotaFile> [bucket]   (bucket default: seven_day)
// The bearer token is read from ~/.claude/.credentials.json (claudeAiOauth.accessToken) by this process only;
// it is never printed, logged or written anywhere. Endpoint and header follow jewzaam/claude-quota-exporter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { windowCost } from '../src/service/window-cost.ts';

const [out, bucket = 'seven_day'] = process.argv.slice(2);
if (!out) {
  console.error('usage: quota-writer.mjs <quotaFile> [bucket]');
  process.exit(2);
}
const WINDOW_HOURS = { seven_day: 168, five_hour: 5 };
// Watchdog: on 2026-12-20 the scheduled run sat idle for minutes and the task's IgnoreNew skipped every later run, so quota.json went stale. A worker
// thread kills this process after WATCHDOG_MS (a stall inside a synchronous call blocks this thread's timers) and logs the stage reached.
const WATCHDOG_MS = 3000;
const STAGES = ['start', 'credentials read', 'usage fetched', 'window cost scanned', 'written'];
const progress = new Int32Array(new SharedArrayBuffer(4));
new Worker(
  `const { workerData: { progress, ms, stages, logFile } } = require('node:worker_threads');
   setTimeout(() => {
     try { require('node:fs').appendFileSync(logFile, new Date().toISOString() + ' writer stalled after stage "' + stages[Atomics.load(progress, 0)] + '", killed\\n'); } catch {}
     process.kill(process.pid, 'SIGKILL');
   }, ms);`,
  {
    eval: true,
    workerData: {
      progress,
      ms: WATCHDOG_MS,
      stages: STAGES,
      logFile: path.join(path.dirname(out), 'quota-writer.log'),
    },
  },
).unref();
const credFile = path.join(os.homedir(), '.claude', '.credentials.json');

let token;
try {
  token = JSON.parse(fs.readFileSync(credFile, 'utf8')).claudeAiOauth?.accessToken;
} catch (e) {
  console.error(`credentials unreadable: ${e.code ?? 'parse error'}`); // never the content
  process.exit(1);
}
Atomics.store(progress, 0, 1);
if (typeof token !== 'string' || !token) {
  console.error('credentials have no claudeAiOauth.accessToken');
  process.exit(1);
}

const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
  headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
  signal: AbortSignal.timeout(20_000),
}).catch((e) => ({ ok: false, status: e.name }));
if (!res.ok) {
  console.error(`usage fetch failed: ${res.status}`);
  process.exit(1);
}
Atomics.store(progress, 0, 2);
const b = (await res.json())?.[bucket];
if (typeof b?.utilization !== 'number') {
  console.error(`bucket ${bucket}: no numeric utilization`);
  process.exit(1);
}
const q = {
  percentLeft: Math.round((100 - b.utilization) * 10) / 10,
  resetsAt: b.resets_at ?? null,
  label: bucket === 'seven_day' ? '7-day' : bucket.replace(/_/g, ' '),
  // length of the window in hours, so the board can place "now" inside it (the usage endpoint only gives the reset time)
  ...(WINDOW_HOURS[bucket] ? { windowHours: WINDOW_HOURS[bucket] } : {}),
};
// Cost of all Claude Code usage on this host inside the window, from the transcripts (aggregate only). A failure leaves costUsd out and is logged: the
// quota itself is still written.
if (q.windowHours && q.resetsAt) {
  try {
    const from = Date.parse(q.resetsAt) - q.windowHours * 3_600_000;
    const r = windowCost(
      path.join(os.homedir(), '.claude', 'projects'),
      path.join(path.dirname(out), 'window-cost-cache.json'),
      from,
    );
    q.costUsd = Math.round(r.costUsd * 100) / 100;
    if (r.unpriced)
      console.error(`${r.unpriced} message(s) of a model that is not in the price table were not counted`);
  } catch (e) {
    const msg = `window cost not computed: ${e.message}`;
    console.error(msg);
    try {
      fs.appendFileSync(path.join(path.dirname(out), 'quota-writer.log'), `${new Date().toISOString()} ${msg}\n`);
    } catch {
      // the log is best effort; the error is already on stderr
    }
  }
}
Atomics.store(progress, 0, 3);
const tmp = `${out}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(q));
fs.renameSync(tmp, out);
Atomics.store(progress, 0, 4);
console.log(`${q.label}: ${q.percentLeft}% left${q.costUsd !== undefined ? `, $${q.costUsd}` : ''}`);
