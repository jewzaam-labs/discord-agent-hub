import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProcSampler, ownerOf, parseProcs, rollUp } from '../src/util/proc-stats.ts';
import type { Owners, ProcRow } from '../src/util/proc-stats.ts';

const SID = '11111111-2222-3333-4444-555555555555';
const P = (pid: number, ppid: number, name: string, cmd: string, memMb: number, cpuTime: number): ProcRow => ({
  pid,
  ppid,
  name,
  cmd,
  mem: memMb * 1_048_576,
  cpuTime,
});
const owners: Owners = {
  sessions: new Map([[SID, 'thread-1']]),
  reviews: new Map([
    ['setup-k3s#152', 'thread-2'],
    ['orphan#9', null],
  ]),
};
// 4 cores, 1000 ms between readings: 1 s of CPU time (1e7 units) on one core = 25% of the machine
const SEC = 1e7;

test('rollUp: a Claude session and its children belong to its thread; reviews to the thread that opened the PR, else to the hub; the rest is system', () => {
  const before = new Map<number, number>([
    [1, 0],
    [10, 0],
    [11, 0],
    [12, 0],
    [20, 0],
    [21, 0],
    [30, 0],
    [31, 0],
    [40, 0],
    [50, 0],
    [60, 0],
  ]);
  const procs = [
    P(1, 0, 'node.exe', 'node src/main.ts --log-file hub.log discord-agent-hub', 200, 0.1 * SEC), // the hub itself
    P(10, 1, 'claude.exe', `claude -p --session-id ${SID} --model sonnet`, 300, 1 * SEC), // thread-1's session
    P(11, 10, 'node.exe', 'node some-tool.js', 50, 0.5 * SEC), // its child
    P(12, 10, 'git.exe', 'git status', 10, 0),
    P(
      20,
      1,
      'powershell.exe',
      'powershell -File C:\\s\\tools\\pr-autoreview-recipe.ps1 -Clone C:\\Users\\x\\source\\setup-k3s\\.worktrees\\pr-autoreview-152 -Pr 152',
      80,
      0,
    ),
    P(21, 20, 'claude.exe', 'claude -p --model sonnet --dangerously-skip-permissions', 400, 1.6 * SEC), // a review of setup-k3s#152
    P(
      30,
      1,
      'powershell.exe',
      'powershell -File recipe.ps1 -Clone C:\\Users\\x\\source\\orphan\\.worktrees\\pr-autoreview-9 -Pr 9',
      60,
      0,
    ),
    P(31, 30, 'claude.exe', 'claude -p --model sonnet', 100, 0.4 * SEC), // a review no thread opened
    P(40, 0, 'chrome.exe', 'chrome.exe --type=renderer', 500, 0.8 * SEC),
    P(50, 0, 'chrome.exe', 'chrome.exe', 250, 0.4 * SEC),
    P(60, 0, 'idle.exe', 'idle', 900, 0),
  ];
  const r = rollUp(before, procs, owners, 1000, 4, 1, 1234);
  assert.equal(r.t, 1234);
  const cpu = r.cpu.map((c) => [c.kind, c.threadId ?? c.label, c.cpu]);
  assert.deepEqual(cpu, [
    ['thread', 'thread-2', 40], // 1.6 s on 4 cores
    ['thread', 'thread-1', 37.5], // (1 + 0.5) s
    ['system', 'chrome', 30], // two chrome processes grouped: 1.2 s
    ['hub', 'Hub (main)', 12.5], // the hub 0.1 s + the orphan review 0.4 s = 0.5 s
  ]);
  // idle consumers are not listed for CPU; memory lists the largest, five at most
  assert.ok(!r.cpu.some((c) => c.label === 'idle'));
  assert.equal(r.mem.length, 5);
  assert.deepEqual(r.mem[0], { kind: 'system', label: 'idle', cpu: 0, memMb: 900 });
});

test('rollUp: the idle process is not a consumer, in CPU or memory', () => {
  const procs = [P(0, 0, 'System Idle Process', '', 1, 90 * SEC), P(4, 0, 'real.exe', 'real', 5, 0.8 * SEC)];
  const r = rollUp(
    new Map([
      [0, 0],
      [4, 0],
    ]),
    procs,
    { sessions: new Map(), reviews: new Map() },
    1000,
    4,
    999,
    1,
  );
  assert.deepEqual(
    r.cpu.map((c) => c.label),
    ['real'],
  );
  assert.deepEqual(
    r.mem.map((c) => c.label),
    ['real'],
  );
});

test('rollUp: a process with no earlier reading has no CPU yet; a counter that went backwards (pid reused) counts as zero', () => {
  const procs = [P(1, 0, 'a.exe', 'a', 10, 5 * SEC), P(2, 0, 'b.exe', 'b', 10, 1 * SEC)];
  const r = rollUp(new Map([[2, 9 * SEC]]), procs, { sessions: new Map(), reviews: new Map() }, 1000, 4, 999, 1);
  assert.deepEqual(r.cpu, []);
});

test('ProcSampler: reads twice when nothing recent to compare with, shares the result within the ttl, then compares against the last reading', async () => {
  let now = 1_000_000;
  const reads: ProcRow[][] = [
    [P(10, 0, 'claude.exe', `claude --resume ${SID}`, 100, 0)],
    [P(10, 0, 'claude.exe', `claude --resume ${SID}`, 100, 1 * SEC)],
    [P(10, 0, 'claude.exe', `claude --resume ${SID}`, 100, 3 * SEC)],
  ];
  let i = 0;
  const waits: number[] = [];
  const s = new ProcSampler({
    cpuTimes: () => ({ idle: 0, total: 0 }), // a fixed machine reading: the test is about the process readings
    list: async () => reads[i++]!,
    now: () => now,
    wait: async (ms) => void ((now += ms), waits.push(ms)),
    cores: 4,
    selfPid: 1,
    ttlMs: 15_000,
    gapMs: 1000,
  });
  const o = () => owners;
  const a = await s.sample(o);
  assert.deepEqual(waits, [1000]);
  assert.equal(i, 2);
  assert.deepEqual(
    a.cpu.map((c) => c.cpu),
    [25],
  ); // 1 s of CPU in the 1 s gap
  now += 5_000;
  assert.equal(await s.sample(o), a, 'within the ttl: the same snapshot, no new read');
  assert.equal(i, 2);
  now += 20_000;
  const b = await s.sample(o);
  assert.equal(i, 3, 'one more read: the last one is recent enough to compare with');
  assert.deepEqual(
    b.cpu.map((c) => c.cpu),
    [2],
  ); // 2 s of CPU over 25 s on 4 cores
  assert.equal(b.cpu[0]!.threadId, 'thread-1');
});

test('parseProcs: a broken sweep is reported without any of its output', () => {
  const junk = '{"p":1,"c":"app --token=SECRET123 \u0000 not json';
  assert.throws(
    () => parseProcs(junk),
    (e: Error) =>
      e.message === 'process list is not JSON' && !e.message.includes('SECRET123') && !e.message.includes('token'),
  );
  // the sweep itself is not counted, and one process (a single object) parses too
  const rows = parseProcs(
    JSON.stringify([
      { p: 1, pp: 0, n: 'a.exe', c: 'a', m: 1, t: 2 },
      {
        p: 2,
        pp: 1,
        n: 'powershell.exe',
        c: 'powershell -Command Get-CimInstance Win32_Process | ForEach-Object',
        m: 1,
        t: 2,
      },
    ]),
  );
  assert.deepEqual(
    rows.map((r) => r.pid),
    [1],
  );
  assert.equal(parseProcs(JSON.stringify({ p: 7, pp: 0, n: 'x.exe', c: null, m: 1, t: 2 }))[0]!.cmd, '');
});

test('ownerOf: a session started by the runner host (id only in the host config file name) belongs to its thread, not the hub', () => {
  const host = {
    pid: 5,
    ppid: 1,
    name: 'node.exe',
    cmd: 'node C:\\src\\discord-agent-runner\\src\\host.ts C:\\state\\hosts\\' + SID + '.baf9b79cb54de4fc.cfg.json',
    mem: 0,
    cpuTime: 0,
  };
  const claude = { pid: 6, ppid: 5, name: 'claude.exe', cmd: 'claude -p --model opus', mem: 0, cpuTime: 0 };
  const by = new Map([host, claude].map((p) => [p.pid, p]));
  const owners = { sessions: new Map([[SID, 'thread-1']]), reviews: new Map() };
  assert.deepEqual(ownerOf(claude, by, owners, 999), { kind: 'thread', threadId: 'thread-1' });
});

test('rollUp: the gap between the machine total and the listed consumers shows as one row, so the list adds up', () => {
  const procs = [P(2, 0, 'a.exe', 'a', 10, 1 * SEC)];
  const owners = { sessions: new Map(), reviews: new Map() };
  const r = rollUp(new Map([[2, 0]]), procs, owners, 1000, 4, 999, 1, 60);
  assert.deepEqual(
    r.cpu.map((c) => [c.label, c.cpu]),
    [
      ['Short-lived processes', 35], // 60 - 25
      ['a', 25],
    ],
  );
  assert.ok(!r.mem.some((c) => c.label === 'Short-lived processes'));
  assert.deepEqual(
    rollUp(new Map([[2, 0]]), procs, owners, 1000, 4, 999, 1, 20).cpu.map((c) => c.label),
    ['a'],
  ); // nothing to add when the total is below the sum
});
