import { recordingLogger } from '../testkit/recording-logger.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Schedules } from '../src/service/schedules.ts';
import type { ScheduleItem } from '../src/service/types.ts';

type Fire = (it: ScheduleItem, late: boolean) => Promise<void | 'drop'>;

function make(fire: Fire, extra: Partial<ConstructorParameters<typeof Schedules>[0]> = {}) {
  const st = {
    t: 1_000_000,
    timers: [] as { fn: () => void; ms: number; id: number; cleared: boolean }[],
    saves: [] as { nextId: number; items: ScheduleItem[] }[],
    changed: [] as string[],
    gaveUp: [] as number[],
  };
  const clock = {
    now: () => st.t,
    setTimeout: ((fn: () => void, ms: number) => {
      const r = { fn, ms, id: st.timers.length, cleared: false, unref() {} };
      st.timers.push(r);
      return r;
    }) as unknown as typeof setTimeout,
    clearTimeout: ((h: { cleared: boolean }) => {
      h.cleared = true;
    }) as unknown as typeof clearTimeout,
  };
  const s = new Schedules({
    fire,
    clock,
    save: (d) => st.saves.push(JSON.parse(JSON.stringify(d))),
    onChange: (t) => st.changed.push(t),
    onGiveUp: async (it) => void st.gaveUp.push(it.id),
    ...extra,
  });
  return { s, st };
}

const ok: Fire = async () => {};

test('add / open sorted by due / has; nothing armed before start', () => {
  const { s, st } = make(ok);
  const a = s.add({ kind: 'session', threadId: 't1', due: st.t + 500, text: 'a' });
  const b = s.add({ kind: 'remind', threadId: 't2', due: st.t + 100, text: 'b' });
  assert.equal(st.timers.length, 0);
  assert.deepEqual(
    s.open().map((i) => i.id),
    [b, a],
  );
  assert.deepEqual(
    s.open('t1').map((i) => i.id),
    [a],
  );
  assert.ok(s.has(a));
  assert.equal(s.open()[0]!.status, 'open');
  assert.deepEqual(st.changed, ['t1', 't2']);
});

test('start arms one timer at the earliest, overdue at 0', () => {
  const { s, st } = make(ok);
  s.add({ kind: 'session', threadId: 't', due: st.t + 5000, text: 'a' });
  s.add({ kind: 'session', threadId: 't', due: st.t - 10, text: 'b' });
  s.start();
  const live = st.timers.filter((t) => !t.cleared);
  assert.equal(live.length, 1);
  assert.equal(live[0]!.ms, 0);
});

test('delay is clamped to 2^31-1', () => {
  const { s, st } = make(ok);
  s.start();
  s.add({ kind: 'session', threadId: 't', due: st.t + 2 ** 33, text: 'far' });
  assert.equal(st.timers.at(-1)!.ms, 2 ** 31 - 1);
});

test('fired items stay as status fired with closedAt, then are pruned after retention', async () => {
  const fired: [number, boolean][] = [];
  const { s, st } = make(async (it, late) => void fired.push([it.id, late]));
  const id = s.add({ kind: 'session', threadId: 't', due: st.t + 10, text: 'x' });
  s.start();
  st.t += 10;
  await s.tick();
  assert.deepEqual(fired, [[id, false]]);
  assert.equal(s.open().length, 0);
  assert.ok(!s.has(id));
  const all = s.all();
  assert.equal(all[0]!.status, 'fired');
  assert.equal(all[0]!.closedAt, st.t);
  st.t += 3_599_000;
  assert.equal(s.all().length, 1);
  st.t += 2_000;
  assert.equal(s.all().length, 0);
});

test('items fire in due order and late is flagged past 60 s', async () => {
  const fired: [string, boolean][] = [];
  const { s, st } = make(async (it, late) => void fired.push([it.text, late]));
  s.add({ kind: 'session', threadId: 't', due: st.t + 200, text: 'second' });
  s.add({ kind: 'session', threadId: 't', due: st.t + 100, text: 'first' });
  st.t += 61_000;
  await s.tick();
  assert.deepEqual(fired, [
    ['first', true],
    ['second', true],
  ]);
});

test('drop removes the item with no trace', async () => {
  const { s, st } = make(async () => 'drop');
  s.add({ kind: 'session', threadId: 't', due: st.t, text: 'x' });
  await s.tick();
  assert.equal(s.all().length, 0);
});

test('throwing retries with 30s*tries backoff, gives up after 3 tries', async () => {
  let calls = 0;
  const { s, st } = make(async () => {
    calls++;
    throw new Error('down');
  });
  const id = s.add({ kind: 'session', threadId: 't', due: st.t, text: 'x' });
  await s.tick();
  assert.equal(s.open()[0]!.due, st.t + 30_000);
  assert.equal(s.open()[0]!.tries, 1);
  st.t += 30_000;
  await s.tick();
  assert.equal(s.open()[0]!.due, st.t + 60_000);
  st.t += 60_000;
  await s.tick();
  assert.equal(calls, 3);
  assert.deepEqual(st.gaveUp, [id]);
  assert.equal(s.all()[0]!.status, 'failed', 'kept visible, not deleted');
  assert.equal(s.open().length, 0);
  assert.equal(s.restore(id), true);
  assert.equal(s.open()[0]!.tries, undefined);
});

test('an item whose port is down waits and spends no retry', async () => {
  let up = false;
  let calls = 0;
  const { s, st } = make(
    async () => {
      calls++;
    },
    { ready: () => up },
  );
  s.add({ kind: 'remind', threadId: 't', due: st.t, text: 'x' });
  for (let i = 0; i < 5; i++) {
    await s.tick();
    st.t += 100_000;
  }
  assert.equal(calls, 0);
  assert.equal(s.open()[0]!.tries, undefined);
  up = true;
  await s.tick();
  assert.equal(calls, 1);
  assert.equal(s.all()[0]!.status, 'fired');
});

test('a failing onGiveUp does not break the tick', async () => {
  const { s, st } = make(
    async () => {
      throw new Error('x');
    },
    {
      onGiveUp: async () => {
        throw new Error('notice failed');
      },
    },
  );
  s.add({ kind: 'session', threadId: 't', due: st.t, text: 'x' });
  for (let i = 0; i < 3; i++) {
    await s.tick();
    st.t += 100_000;
  }
  assert.equal(s.all()[0]!.status, 'failed');
});

test('a failing onGiveUp is logged with the item id', async () => {
  const logs: unknown[][] = [];
  const { s, st } = make(
    async () => {
      throw new Error('x');
    },
    {
      log: recordingLogger(logs),
      onGiveUp: async () => {
        throw new Error('notice failed');
      },
    },
  );
  const id = s.add({ kind: 'session', threadId: 't', due: st.t, text: 'x' });
  for (let i = 0; i < 3; i++) {
    await s.tick();
    st.t += 100_000;
  }
  assert.equal(logs[0]![1], id);
  assert.match(String(logs[0]![2]), /notice failed/);
});

test('cancel keeps the item as cancelled, scoped by thread; restore reopens', () => {
  const { s, st } = make(ok);
  const id = s.add({ kind: 'remind', threadId: 't1', due: st.t + 60_000, text: 'x' });
  assert.ok(!s.cancel(id, 'other'));
  assert.ok(s.cancel(id, 't1'));
  assert.ok(!s.cancel(id));
  assert.ok(!s.has(id));
  const it = s.all()[0]!;
  assert.equal(it.status, 'cancelled');
  assert.equal(it.closedAt, st.t);
  assert.ok(s.restore(id));
  assert.equal(s.open()[0]!.due, st.t + 60_000);
  assert.equal(s.open()[0]!.closedAt, undefined);
  assert.ok(!s.restore(id));
});

test('restore of an overdue item moves it 10 minutes out; not restorable after retention or when fired', async () => {
  const { s, st } = make(ok);
  const id = s.add({ kind: 'session', threadId: 't', due: st.t + 1000, text: 'x' });
  s.cancel(id);
  st.t += 5000;
  assert.ok(s.restore(id));
  assert.equal(s.open()[0]!.due, st.t + 600_000);

  const old = s.add({ kind: 'session', threadId: 't', due: st.t + 10, text: 'old' });
  s.cancel(old);
  st.t += 3_600_001;
  assert.ok(!s.restore(old));

  const f = s.add({ kind: 'session', threadId: 't', due: st.t, text: 'f' });
  await s.tick();
  assert.ok(!s.restore(f));
});

test('cancel while an earlier item is being delivered skips the cancelled one', async () => {
  const fired: string[] = [];
  let sref: Schedules | undefined;
  const { s, st } = make(async (it) => {
    fired.push(it.text);
    if (it.text === 'a') sref!.cancel(2);
  });
  sref = s;
  s.add({ kind: 'session', threadId: 't', due: st.t, text: 'a' });
  s.add({ kind: 'session', threadId: 't', due: st.t + 1, text: 'b' });
  st.t += 5;
  await s.tick();
  assert.deepEqual(fired, ['a']);
  assert.equal(s.all().find((i) => i.id === 2)!.status, 'cancelled');
});

test('an item cancelled while its own delivery fails stays cancelled, with no retry or give-up', async () => {
  let sref: Schedules | undefined;
  const { s, st } = make(async (it) => {
    sref!.cancel(it.id);
    throw new Error('send failed');
  });
  sref = s;
  const id = s.add({ kind: 'session', threadId: 't', due: st.t, text: 'a' });
  st.t += 5;
  await s.tick();
  const it = s.all().find((i) => i.id === id)!;
  assert.equal(it.status, 'cancelled');
  assert.equal(it.tries ?? 0, 0);
  assert.deepEqual(st.gaveUp, []);
});

test('tick is not re-entrant', async () => {
  let calls = 0;
  let release: () => void = () => {};
  const { s, st } = make(
    () =>
      new Promise<void>((r) => {
        calls++;
        release = r;
      }),
  );
  s.add({ kind: 'session', threadId: 't', due: st.t, text: 'x' });
  const first = s.tick();
  await s.tick();
  assert.equal(calls, 1);
  release();
  await first;
});

test('timer callback runs tick', async () => {
  let fired = 0;
  const { s, st } = make(async () => void fired++);
  s.add({ kind: 'session', threadId: 't', due: st.t, text: 'x' });
  s.start();
  st.timers
    .filter((t) => !t.cleared)
    .at(-1)!
    .fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(fired, 1);
});

test('dropThread removes all of the thread including closed items', () => {
  const { s, st } = make(ok);
  const a = s.add({ kind: 'session', threadId: 't1', due: st.t + 1, text: 'a' });
  s.add({ kind: 'session', threadId: 't2', due: st.t + 1, text: 'b' });
  s.cancel(a);
  s.dropThread('t1');
  assert.deepEqual(
    s.all().map((i) => i.threadId),
    ['t2'],
  );
});

test('snapshot persists status; a reloaded instance continues ids and defaults missing status to open', () => {
  const { s, st } = make(ok);
  const a = s.add({ kind: 'session', threadId: 't', due: st.t + 1000, text: 'a' });
  s.cancel(a);
  const snap = JSON.parse(JSON.stringify(s.snapshot())) as { nextId: number; items: ScheduleItem[] };
  assert.equal(snap.items[0]!.status, 'cancelled');
  assert.equal(st.saves.at(-1)!.nextId, 2);
  const legacy = new Schedules({
    items: [{ id: 5, kind: 'remind', threadId: 'x', due: 9, text: 'old' } as ScheduleItem],
    fire: ok,
  });
  assert.equal(legacy.open().length, 1);
  assert.equal(legacy.add({ kind: 'remind', threadId: 'x', due: 10, text: 'n' }), 6);
});

test('default clock works with real timers (nothing armed without start)', () => {
  const s = new Schedules({ fire: ok });
  s.add({ kind: 'remind', threadId: 't', due: Date.now() + 60_000, text: 'x' });
  s.start();
  s.cancel(1);
  assert.equal(s.open().length, 0);
});
