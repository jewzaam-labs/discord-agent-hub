import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Alerts, COALESCE_MS } from '../src/service/alerts.ts';
import type { AlertsPort } from '../src/service/alerts.ts';

function rig(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alerts-'))) {
  let t = 1_000_000_000_000;
  const timers: { at: number; fn: () => void }[] = [];
  const clock = {
    now: () => t,
    setTimeout: ((fn: () => void, ms: number) => {
      const h = { at: t + ms, fn };
      timers.push(h);
      return h;
    }) as unknown as typeof setTimeout,
    clearTimeout: (() => {}) as unknown as typeof clearTimeout,
  };
  const log: string[] = [];
  const live = new Set<string>();
  let n = 0;
  const port: AlertsPort = {
    live: (id) => live.has(id),
    create: async (name) => (log.push(`create:${name}`), live.add(`T${++n}`), `T${n}`),
    post: async (id, text) => void log.push(`post:${id}:${text}`),
    wake: async (id, text) => void log.push(`wake:${id}:${text}`),
  };
  const a = new Alerts({ port, stateDir: dir, threadName: 'k3s alert triage', clock });
  const advance = async (ms: number) => {
    t += ms;
    for (const h of timers.splice(0)) {
      if (h.at <= t) h.fn();
      else timers.push(h);
    }
    await a.idle();
  };
  const alert = (name: string, severity: string, status = 'firing', fp = name) => ({
    status,
    fingerprint: fp,
    labels: { alertname: name, severity, namespace: 'ns1' },
    annotations: { summary: `sum ${name}`, description: `desc ${name}` },
    startsAt: '2026-01-01T00:00:00Z',
  });
  const send = (...alerts: unknown[]) => a.ingest({ version: '4', alerts });
  return { a, log, live, advance, send, alert, dir, port, clock };
}
const wakes = (log: string[]) => log.filter((l) => l.startsWith('wake:'));

test('critical wakes one turn after the coalesce window, with the brief first', async () => {
  const r = rig();
  r.send(r.alert('A', 'critical'));
  await r.advance(COALESCE_MS - 1);
  assert.equal(r.log.length, 0);
  r.send(r.alert('B', 'critical'));
  await r.advance(1);
  assert.equal(wakes(r.log).length, 1);
  const w = wakes(r.log)[0]!;
  assert.match(w, /triage thread/);
  assert.match(w, /- firing critical A ns=ns1 startsAt=2026-01-01T00:00:00Z \| summary: sum A \| description: desc A/);
  assert.match(w, /firing critical B/);
  assert.deepEqual(
    r.log.filter((l) => l.startsWith('create:')),
    ['create:k3s alert triage'],
  );
});

test('warning does not wake; it is listed in the next woken turn; Watchdog is dropped', async () => {
  const r = rig();
  r.send(r.alert('W', 'warning'), r.alert('Watchdog', 'critical'), r.alert('InfoInhibitor', 'critical'));
  await r.advance(COALESCE_MS * 2);
  assert.equal(r.log.length, 0);
  r.send(r.alert('C', 'critical'));
  await r.advance(COALESCE_MS);
  const w = wakes(r.log)[0]!;
  assert.match(w, /Recorded warnings[^]*firing warning W/);
  assert.doesNotMatch(w, /Watchdog/);
  // the second turn has no brief and no repeated warning
  r.send(r.alert('D', 'critical'));
  await r.advance(COALESCE_MS);
  assert.doesNotMatch(wakes(r.log)[1]!, /triage thread|firing warning W/);
});

test('flapping warning wakes after 3 firing->resolved cycles', async () => {
  const r = rig();
  for (let i = 0; i < 3; i++) {
    r.send(r.alert('F', 'warning'));
    r.send(r.alert('F', 'warning', 'resolved'));
  }
  await r.advance(COALESCE_MS * 2);
  assert.equal(r.log.length, 0); // resolved does not wake
  r.send(r.alert('F', 'warning'));
  await r.advance(COALESCE_MS);
  assert.equal(wakes(r.log).length, 1);
  assert.match(wakes(r.log)[0]!, /firing warning F ns=ns1 FLAPPING/);
});

test('cycles older than 6 h do not count', async () => {
  const r = rig();
  for (let i = 0; i < 2; i++) {
    r.send(r.alert('F', 'warning'));
    r.send(r.alert('F', 'warning', 'resolved'));
  }
  await r.advance(7 * 3600_000);
  r.send(r.alert('F', 'warning'));
  r.send(r.alert('F', 'warning', 'resolved'));
  r.send(r.alert('F', 'warning'));
  await r.advance(COALESCE_MS);
  assert.equal(r.log.length, 0);
});

test('caps: 4 turns an hour, then lines only plus one cap line per window', async () => {
  const r = rig();
  for (let i = 0; i < 6; i++) {
    r.send(r.alert(`X${i}`, 'critical'));
    await r.advance(COALESCE_MS);
  }
  assert.equal(wakes(r.log).length, 4);
  const posts = r.log.filter((l) => l.startsWith('post:'));
  assert.equal(posts.length, 2);
  assert.match(posts[0]!, /hour cap reached[^]*cap reached: at most 4 turns per hour/);
  assert.doesNotMatch(posts[1]!, /at most 4 turns/); // one notice per window
  await r.advance(3600_000);
  r.send(r.alert('Y', 'critical'));
  await r.advance(COALESCE_MS);
  assert.equal(wakes(r.log).length, 5);
});

test('daily cap of 20', async () => {
  const r = rig();
  for (let i = 0; i < 22; i++) {
    r.send(r.alert(`X${i}`, 'critical'));
    await r.advance(COALESCE_MS);
    await r.advance(16 * 60_000); // 3 per hour at most: stays under the hourly cap
  }
  assert.equal(wakes(r.log).length, 20);
  assert.match(r.log.filter((l) => l.startsWith('post:')).join('\n'), /day cap reached/);
});

test('thread is reused, state survives a restart, and a closed thread is recreated', async () => {
  const r = rig();
  r.send(r.alert('A', 'critical'));
  await r.advance(COALESCE_MS);
  const r2 = rig(r.dir); // restart: same state dir, the port still knows T1
  r2.live.add('T1');
  r2.send(r2.alert('B', 'critical'));
  await r2.advance(COALESCE_MS);
  assert.deepEqual(
    r2.log.map((l) => l.split(':')[0]),
    ['wake'],
  );
  assert.match(r2.log[0]!, /^wake:T1:/);
  assert.doesNotMatch(r2.log[0]!, /triage thread/); // briefed already
  r2.live.delete('T1'); // closed
  r2.send(r2.alert('C', 'critical'));
  await r2.advance(COALESCE_MS);
  assert.equal(r2.log.filter((l) => l.startsWith('create:')).length, 1);
  assert.match(wakes(r2.log)[1]!, /triage thread/); // the new thread gets the brief again
});
