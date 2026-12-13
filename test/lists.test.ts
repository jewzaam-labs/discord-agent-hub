import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { listMessages, pruneList, scheduleSection, textBlock, todoSection } from '../src/discord/lists.ts';
import type { Comp } from '../src/discord/lists.ts';
import type { ScheduleItem, TodoItem } from '../src/service/types.ts';

const due = Date.UTC(2026, 11, 20, 15, 30);
const sched = (id: number, o: Partial<ScheduleItem> = {}): ScheduleItem => ({
  id,
  kind: 'session',
  threadId: 't',
  due,
  text: 'run it',
  status: 'open',
  ...o,
});
const section = (id: number): Comp => scheduleSection(sched(id), due - 3_600_000 * 27);
const count = (c: Comp): number => 1 + ((c.components as Comp[] | undefined)?.length ?? 0) + (c.accessory ? 1 : 0);
const types = (m: Comp[] | undefined): number[] => (m ?? []).map((c) => c.type);

describe('lists', () => {
  it('schedule section: id, due, countdown, kind and truncated text, Cancel button', () => {
    const s = scheduleSection(sched(7, { kind: 'remind', text: 'x'.repeat(200) }), due - (26 * 3600 + 120) * 1000);
    const text = ((s.components as Comp[])[0] as unknown as { content: string }).content;
    assert.match(text, /^\*\*#7\*\* Sun 2026-12-20 10:30 AM ET \(in 1d 2h\)\nreminder: x{80}$/);
    assert.deepEqual(s.accessory, { type: 2, style: 4, label: 'Cancel', custom_id: 'sched-cancel:7' });
  });

  it('todo section: open has a Done button, done is struck through and disabled', () => {
    const open: TodoItem = { id: 1, threadId: 't', text: 'a', created: 1 };
    assert.equal((todoSection(open).accessory as { disabled: boolean }).disabled, false);
    const d = todoSection({ ...open, id: 2, done: 5 });
    assert.match(((d.components as Comp[])[0] as unknown as { content: string }).content, /~~a~~/);
    assert.deepEqual(d.accessory, { type: 2, style: 2, label: '✔', custom_id: 'todo-done:2', disabled: true });
  });

  it('a header comes first; headerless groups have none', () => {
    const [m] = listMessages([{ header: '**H**', items: [1, 2] }], (n) => section(n));
    assert.deepEqual(types(m), [10, 9, 9]);
    const [h] = listMessages([{ items: [1, 2] }], (n) => section(n));
    assert.deepEqual(types(h), [9, 9]);
  });

  it('groups are separated by a divider', () => {
    const [m] = listMessages(
      [
        { header: 'A', items: [1] },
        { header: 'B', items: [2] },
      ],
      (n) => section(n),
    );
    assert.deepEqual(types(m), [10, 9, 14, 10, 9]);
  });

  it('never exceeds the 40 component cap and repeats the header when a group is split', () => {
    const msgs = listMessages([{ header: 'H', items: Array.from({ length: 30 }, (_, i) => i) }], (n) => section(n));
    assert.ok(msgs.length > 1);
    for (const m of msgs) {
      assert.ok(m.reduce((n, c) => n + count(c), 0) <= 40, 'component count');
      assert.equal(m[0]!.type, 10); // header repeated
    }
    assert.equal(msgs.flat().filter((c) => c.type === 9).length, 30);
  });

  it('empty input gives no messages', () => {
    assert.deepEqual(listMessages([], section), []);
    assert.deepEqual(listMessages([{ header: 'x', items: [] }], section), []);
  });

  it('pruneList drops dead items and the headers and dividers left empty', () => {
    const comps = listMessages(
      [
        { header: 'A', items: [1, 2] },
        { header: 'B', items: [3] },
      ],
      (n) => section(n),
    )[0]!;
    assert.deepEqual(types(pruneList(comps, (id) => id !== 3)!), [10, 9, 9]);
    assert.equal(
      pruneList(comps, () => false),
      null,
    );
    assert.deepEqual(types(pruneList(comps, (id) => id === 3)!), [10, 9]);
  });

  it('pruneList reads ids of to-do buttons too', () => {
    const comps = [
      textBlock('H'),
      todoSection({ id: 12, threadId: 't', text: 'x', created: 1 }),
      todoSection({ id: 3, threadId: 't', text: 'y', created: 1 }),
    ];
    const left = pruneList(comps, (id) => id !== 12)!;
    assert.equal((left[1]!.accessory as { custom_id: string }).custom_id, 'todo-done:3');
  });
});

describe('lists retry', () => {
  it('failed schedule item gets a Retry button instead of Cancel', () => {
    const s = scheduleSection(sched(9, { status: 'failed' }), due - 3_600_000);
    assert.deepEqual(s.accessory, { type: 2, style: 1, label: 'Retry', custom_id: 'sched-retry:9' });
  });
});
