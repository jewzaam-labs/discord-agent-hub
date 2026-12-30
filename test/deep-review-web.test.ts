import { recordingLogger } from '../testkit/recording-logger.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/web/server.ts';
import type { HubApi } from '../src/service/types.ts';

async function boot(hub: Partial<HubApi>, logs: unknown[][]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const srv = createServer({
    hub: hub as HubApi,
    settings: { host: '127.0.0.1', port: 0 },
    devInsecureLoopback: true,
    publicDir: dir,
    log: recordingLogger(logs),
  });
  const port = (await srv.listen()).port;
  const get = (p: string) =>
    new Promise<number>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: p, headers: {} }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        })
        .on('error', reject);
    });
  return { get, close: async () => (await srv.close(), fs.rmSync(dir, { recursive: true, force: true })) };
}

test('a refused request logs its reason', async () => {
  const logs: unknown[][] = [];
  const w = await boot({}, logs);
  try {
    assert.equal(await w.get('/api/nothing'), 404);
    const l = logs.find((x) => x[0] === 'web refused');
    assert.ok(l, JSON.stringify(logs));
    assert.ok(
      l.some((v) => typeof v === 'string' && /not found/i.test(v)),
      JSON.stringify(l),
    );
  } finally {
    await w.close();
  }
});

test('distinct 500 causes on one path each reach the log', async () => {
  const logs: unknown[][] = [];
  let n = 0;
  const w = await boot(
    {
      snapshot: () => {
        throw new Error(`boom ${++n}`);
      },
    },
    logs,
  );
  try {
    await w.get('/api/state');
    await w.get('/api/state');
    assert.equal(logs.filter((x) => x[0] === 'request failed').length, 2, JSON.stringify(logs));
  } finally {
    await w.close();
  }
});

test('a persistent stat failure on a recording logs once, not per request', async () => {
  const logs: unknown[][] = [];
  const w = await boot(
    {
      hasThread: () => true,
      // a stat error that is not ENOENT on every platform
      voiceAudio: async () => ({ path: 'bad\0path', name: 'a.webm', type: 'audio/webm' }),
    },
    logs,
  );
  try {
    assert.equal(await w.get('/api/voice/audio?threadId=t1&rid=rec-0001'), 404);
    assert.equal(await w.get('/api/voice/audio?threadId=t1&rid=rec-0001'), 404);
    assert.equal(logs.filter((x) => x[0] === 'voice').length, 1, JSON.stringify(logs));
  } finally {
    await w.close();
  }
});
