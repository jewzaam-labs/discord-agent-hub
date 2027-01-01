// Files of a session that runs in a runner sandbox (src/service/sandbox-files.ts). The runner is a fake that answers the three new routes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RunnerError } from '../src/service/types.ts';
import type { RunnerPort } from '../src/service/types.ts';
import { hubGzDir } from '../src/util/files.ts';
import { SandboxFiles } from '../src/service/sandbox-files.ts';
import { makeHub } from '../testkit/fake-runner.ts';
import type { Harness } from '../testkit/fake-runner.ts';

interface Sandbox {
  uploads: { key: string; name: string; bytes: string }[];
  fetched: string[];
  files: Map<string, Buffer | number>; // sandbox path -> bytes, or a refusal status
}
/** A fake runner with the sandbox routes; `files` is the sandbox's filesystem. */
function sandboxed(h: Harness, on = true): Sandbox {
  const sb: Sandbox = { uploads: [], fetched: [], files: new Map() };
  const r = h.runner as unknown as RunnerPort;
  r.features = async () => ({ files: on });
  r.upload = async (key, name, file) => {
    sb.uploads.push({ key, name, bytes: fs.readFileSync(file, 'utf8') });
    return `/sandbox/in/ab12cd34-${name}`;
  };
  r.fetchFile = async (_key, p, dest) => {
    sb.fetched.push(p);
    const f = sb.files.get(p);
    if (f === undefined) throw new RunnerError(404, 'file not found in the sandbox');
    if (typeof f === 'number') throw new RunnerError(f, 'outside the allowed folders (/sandbox/out, /tmp)');
    fs.writeFileSync(dest, f);
  };
  return sb;
}
const started = async (t: { after(f: () => unknown): void }) => {
  const h = makeHub();
  h.settings.fileRoots.push(path.join(h.settings.stateDir, 'out')); // the default file root, where the fetched copies live
  t.after(h.cleanup);
  await h.hub.start();
  return h;
};
const reply = async (h: Harness, id: string, text: string, files: string[] = []) => {
  for (const f of files) h.runner.emit({ type: 'assistant.file', key: id, path: f });
  h.runner.emit({ type: 'assistant.text', key: id, text, final: true });
  await h.settle();
  return h.hub
    .history(id)
    .filter((m) => m.role === 'assistant')
    .at(-1)!;
};

test('out: a sandbox file is fetched, validated and attached like a laptop file; the temp copy is removed', async (t) => {
  const h = await started(t);
  const sb = sandboxed(h);
  const id = await h.thread();
  await h.hub.incoming({ threadId: id, text: 'hi', origin: 'web' }); // the session exists (ensureSession)
  sb.files.set('/sandbox/out/shot.png', Buffer.from('PNGDATA'));
  const m = await reply(h, id, 'done', ['/sandbox/out/shot.png']);
  assert.deepEqual(sb.fetched, ['/sandbox/out/shot.png']);
  assert.equal(m.files?.[0]?.name, 'shot.png');
  assert.equal(fs.readFileSync(m.files![0]!.path, 'utf8'), 'PNGDATA');
  assert.deepEqual(fs.readdirSync(hubGzDir(h.settings.stateDir)), [], 'the fetch folder is gone');
});

test('out: the hub still applies its type and secret-name rules to the fetched copy', async (t) => {
  const h = await started(t);
  const sb = sandboxed(h);
  const id = await h.thread();
  sb.files.set('/sandbox/out/run.exe', Buffer.from('x'));
  sb.files.set('/sandbox/out/my-token.txt', Buffer.from('x'));
  const m = await reply(h, id, 'done', ['/sandbox/out/run.exe', '/sandbox/out/my-token.txt']);
  assert.equal(m.files, undefined);
  assert.match(m.text, /not attached: run\.exe: type \.exe not allowed/);
  assert.match(m.text, /not attached: my-token\.txt: looks like a secret/);
});

test('out: a runner refusal or a missing file is a "(not attached)" line with the reason, not an error', async (t) => {
  const h = await started(t);
  const sb = sandboxed(h);
  const id = await h.thread();
  sb.files.set('/etc/hosts.txt', 400);
  const m = await reply(h, id, 'done', ['/etc/hosts.txt', '/sandbox/out/gone.png']);
  assert.match(m.text, /\(not attached: hosts\.txt: outside the allowed folders/);
  assert.match(m.text, /\(not attached: gone\.png: file not found in the sandbox\)/);
});

test('out: a sandbox path cannot name a file outside the fetch folder (the name is one safe segment)', async (t) => {
  const h = await started(t);
  const sb = sandboxed(h);
  const id = await h.thread();
  sb.files.set('/sandbox/out/..\\..\\x.png', Buffer.from('x'));
  await reply(h, id, 'done', ['/sandbox/out/..\\..\\x.png']);
  const dirs = fs.readdirSync(hubGzDir(h.settings.stateDir));
  assert.deepEqual(dirs, []);
  assert.ok(!fs.existsSync(path.join(h.settings.stateDir, 'x.png')));
});

test('in: the files the user sends are uploaded and the session gets the sandbox paths, whatever their type', async (t) => {
  const h = await started(t);
  const sb = sandboxed(h);
  const id = await h.thread();
  const up = await h.hub.saveUpload(id, 'tool.exe', Buffer.from('MZ'));
  const r = await h.hub.incoming({ threadId: id, text: 'look', origin: 'web', attachments: [up.handle] });
  assert.equal(r.kind, 'none');
  assert.deepEqual(sb.uploads, [{ key: id, name: 'tool.exe', bytes: 'MZ' }]);
  assert.deepEqual(h.runner.sent.at(-1)!.attachments, ['/sandbox/in/ab12cd34-tool.exe']);
});

test('in: a failed upload is reported to the user and nothing is sent', async (t) => {
  const h = await started(t);
  sandboxed(h);
  (h.runner as unknown as RunnerPort).upload = async () => {
    throw new RunnerError(502, 'sandbox');
  };
  const id = await h.thread();
  const up = await h.hub.saveUpload(id, 'a.txt', Buffer.from('x'));
  const r = await h.hub.incoming({ threadId: id, text: 'look', origin: 'web', attachments: [up.handle] });
  assert.equal(r.kind, 'text');
  assert.equal(h.runner.sent.length, 0);
});

test('system prompt: names /sandbox/out when the runner moves sandbox files, the hub folders otherwise', async (t) => {
  const on = await started(t);
  sandboxed(on);
  await on.hub.incoming({ threadId: await on.thread(), text: 'hi', origin: 'web' });
  assert.match(on.runner.puts.at(-1)!.body.appendSystemPrompt!, /write it under \/sandbox\/out/);
  const off = await started(t);
  await off.hub.incoming({ threadId: await off.thread(), text: 'hi', origin: 'web' });
  assert.doesNotMatch(off.runner.puts.at(-1)!.body.appendSystemPrompt!, /sandbox/);
  assert.match(off.runner.puts.at(-1)!.body.appendSystemPrompt!, /only inside the attachable folders/);
});

test('an old runner or the laptop backend: no new route is called, files behave as before', async (t) => {
  const h = await started(t);
  const sb = sandboxed(h, false); // features() says no
  const id = await h.thread();
  const f = path.join(h.settings.sourceRoot, 'a.png');
  fs.writeFileSync(f, 'local');
  const up = await h.hub.saveUpload(id, 'b.txt', Buffer.from('x'));
  await h.hub.incoming({ threadId: id, text: 'look', origin: 'web', attachments: [up.handle] });
  assert.ok(h.runner.sent.at(-1)!.attachments![0]!.endsWith('b.txt'), 'the hub path goes through unchanged');
  const m = await reply(h, id, 'done', [f]);
  assert.equal(m.files?.[0]?.name, 'a.png');
  assert.deepEqual([sb.uploads.length, sb.fetched.length], [0, 0]);
  // a runner with no features() at all (older than this feature)
  const r2 = makeHub();
  t.after(r2.cleanup);
  await r2.hub.start();
  const id2 = await r2.thread();
  assert.equal((r2.runner as unknown as RunnerPort).features, undefined);
  await r2.hub.incoming({ threadId: id2, text: 'hi', origin: 'web' });
  assert.equal(r2.runner.sent.length, 1);
});

test('out: a file over the runner client ceiling is a "(not attached: ... too large for the hub)" line', async (t) => {
  const h = await started(t);
  sandboxed(h);
  (h.runner as unknown as RunnerPort).fetchFile = async () => {
    throw new RunnerError(413, 'too large for the hub');
  };
  const id = await h.thread();
  const m = await reply(h, id, 'done', ['/sandbox/out/huge.zip']);
  assert.match(m.text, /\(not attached: huge\.zip: too large for the hub\)/);
});

test('probe: a failed probe is never cached as "no"; once the runner said files, a failed probe is an error and a log line', async (t) => {
  const h = await started(t);
  sandboxed(h);
  const r = h.runner as unknown as RunnerPort;
  let mode: 'down' | 'up' = 'down';
  r.features = async () => {
    if (mode === 'down') throw new RunnerError(0, 'connection refused');
    return { files: true };
  };
  const id = await h.thread();
  // never reported files: a failed probe is "no" for this call only
  await h.hub.incoming({ threadId: id, text: 'hi', origin: 'web' });
  mode = 'up';
  h.clock.t += 1;
  const up = await h.hub.saveUpload(id, 'a.txt', Buffer.from('x'));
  await h.hub.incoming({ threadId: id, text: 'look', origin: 'web', attachments: [up.handle] });
  assert.ok(h.runner.sent.at(-1)!.attachments![0]!.startsWith('/sandbox/in/'), 'the next call asks again and gets yes');
  // reported files, then the probe fails (after the 30 s cache)
  mode = 'down';
  h.clock.t += 60_000;
  const up2 = await h.hub.saveUpload(id, 'b.txt', Buffer.from('y'));
  const n = h.runner.sent.length;
  const res = await h.hub.incoming({ threadId: id, text: 'again', origin: 'web', attachments: [up2.handle] });
  assert.equal(res.kind, 'text', 'the user is told');
  assert.equal(h.runner.sent.length, n, 'hub paths are not sent to a sandbox session');
  assert.ok(h.logs.some((l) => JSON.stringify(l).includes('feature probe failed')));
});

test('out: a file the hub would refuse by name is never fetched (nothing is written to the hub disk for it)', async (t) => {
  const h = await started(t);
  const sb = sandboxed(h);
  const id = await h.thread();
  for (const p of [
    '/sandbox/out/run.exe',
    '/sandbox/out/my-token.txt',
    '/tmp/.ssh/notes.txt',
    '/sandbox/out/.env.md',
    '/sandbox/out/noext',
  ])
    sb.files.set(p, Buffer.from('x'));
  sb.files.set('/sandbox/out/ok.png', Buffer.from('x'));
  const m = await reply(h, id, 'done', [...sb.files.keys()]);
  assert.deepEqual(sb.fetched, ['/sandbox/out/ok.png'], 'only the allowed name was asked for');
  assert.ok(!sb.fetched.some((p) => /exe|token|ssh|env|noext/.test(p)));
  assert.match(m.text, /run\.exe: type \.exe not allowed/);
  assert.match(m.text, /my-token\.txt: looks like a secret/);
  assert.match(m.text, /notes\.txt: looks like a secret/);
  assert.match(m.text, /noext: type \(none\) not allowed/);
});

test('out: one reply has a cumulative fetch budget; files past it are "(not attached: reply too large)"', async (t) => {
  const h = await started(t);
  const sizes: Record<string, number> = { 'a.png': 6, 'b.png': 6, 'c.png': 4, 'd.png': 1 };
  const fetched: string[] = [];
  const runner = {
    fetchFile: async (_k: string, p: string, dest: string, max?: number) => {
      fetched.push(p);
      const n = sizes[path.posix.basename(p)]!;
      if (max !== undefined && n > max) throw new RunnerError(413, 'too large for the hub');
      fs.writeFileSync(dest, Buffer.alloc(n, 1));
    },
  } as unknown as RunnerPort;
  const f = new SandboxFiles(runner, h.settings.stateDir, undefined, undefined, 10);
  const tmp: string[] = [];
  const r = await f.fetch(
    'k',
    ['a.png', 'b.png', 'c.png', 'd.png'].map((n) => '/sandbox/out/' + n),
    tmp,
  );
  assert.deepEqual(
    r.paths.map((p) => path.basename(p)),
    ['a.png', 'c.png'],
  );
  assert.deepEqual(r.lines, ['(not attached: b.png: reply too large)', '(not attached: d.png: reply too large)']);
  assert.ok(!fetched.includes('/sandbox/out/d.png'), 'nothing is asked for once the budget is used up');
});

test('out: a failed fetch writes a log entry (file name and runner message or error), besides the user line', async (t) => {
  const h = await started(t);
  const sb = sandboxed(h);
  const id = await h.thread();
  sb.files.set('/sandbox/out/boom.png', 400);
  (h.runner as unknown as RunnerPort).fetchFile = async (_k, p) => {
    if (p.endsWith('weird.png')) throw new TypeError('socket exploded');
    throw new RunnerError(404, 'file not found in the sandbox');
  };
  const m = await reply(h, id, 'done', ['/sandbox/out/gone.png', '/sandbox/out/weird.png']);
  assert.match(m.text, /\(not attached: gone\.png: file not found in the sandbox\)/);
  assert.match(m.text, /\(not attached: weird\.png: the sandbox could not be read\)/);
  const logged = JSON.stringify(h.logs);
  assert.match(logged, /sandbox file fetch failed/);
  assert.match(logged, /gone\.png/);
  assert.match(logged, /file not found in the sandbox/);
  assert.match(logged, /socket exploded/);
  assert.ok(!logged.includes('/sandbox/out/'), 'the full sandbox path is not logged');
});
