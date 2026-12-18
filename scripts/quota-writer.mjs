// Writes the hub's quotaFile ({percentLeft, resetsAt, label}) from Anthropic's OAuth usage endpoint.
// Usage: node scripts/quota-writer.mjs <quotaFile> [bucket]   (bucket default: seven_day)
// The bearer token is read from ~/.claude/.credentials.json (claudeAiOauth.accessToken) by this process only;
// it is never printed, logged or written anywhere. Endpoint and header follow jewzaam/claude-quota-exporter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [out, bucket = 'seven_day'] = process.argv.slice(2);
if (!out) {
  console.error('usage: quota-writer.mjs <quotaFile> [bucket]');
  process.exit(2);
}
const WINDOW_HOURS = { seven_day: 168, five_hour: 5 };
const credFile = path.join(os.homedir(), '.claude', '.credentials.json');

let token;
try {
  token = JSON.parse(fs.readFileSync(credFile, 'utf8')).claudeAiOauth?.accessToken;
} catch (e) {
  console.error(`credentials unreadable: ${e.code ?? 'parse error'}`); // never the content
  process.exit(1);
}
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
const tmp = `${out}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(q));
fs.renameSync(tmp, out);
console.log(`${q.label}: ${q.percentLeft}% left`);
