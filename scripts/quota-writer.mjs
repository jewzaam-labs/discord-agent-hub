// Writes the hub's quotaFile ({percentLeft, resetsAt, label, windowHours, fiveHour?}) from Anthropic's OAuth usage endpoint.
// Usage: node scripts/quota-writer.mjs <quotaFile> [bucket]   (bucket default: seven_day)
// The bearer token is read from ~/.claude/.credentials.json (claudeAiOauth.accessToken) by this process only;
// it is never printed, logged or written anywhere. Endpoint and header follow jewzaam/claude-quota-exporter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { quotaFileOf } from './quota-shape.mjs';

const [out, bucket = 'seven_day'] = process.argv.slice(2);
if (!out) {
  console.error('usage: quota-writer.mjs <quotaFile> [bucket]');
  process.exit(2);
}
// Watchdog: on 2026-12-20 the scheduled run sat idle for minutes and the task's IgnoreNew skipped every later run, so quota.json went stale. A worker
// thread kills this process after WATCHDOG_MS (a stall inside a synchronous call blocks this thread's timers) and logs the stage reached.
const WATCHDOG_MS = 120_000; // a healthy run is a few seconds now that the cost scan is gone: 2 minutes is a stall
const STAGES = ['start', 'credentials read', 'usage fetched', 'written'];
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
const q = quotaFileOf(await res.json(), bucket);
if (!q) {
  console.error(`bucket ${bucket}: no numeric utilization`);
  process.exit(1);
}
const tmp = `${out}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(q));
fs.renameSync(tmp, out);
Atomics.store(progress, 0, 3);
console.log(
  `${q.label}: ${q.percentLeft}% left` + (q.fiveHour ? `, ${q.fiveHour.label}: ${q.fiveHour.percentLeft}% left` : ''),
);
