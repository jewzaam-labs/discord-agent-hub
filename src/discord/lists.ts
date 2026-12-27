// Schedule and to-do lists as Components V2 messages: one block per item (text + button). Plain JSON, no discord.js needed.
import { fmtCountdownText } from '../util/countdown.ts';
import { fmtDue } from '../util/when.ts';
import type { ScheduleItem, TodoItem } from '../service/types.ts';

export const V2 = 32768; // MessageFlags.IsComponentsV2: such a message carries no plain `content`
export const LIMIT = 40; // Discord's cap on components per message, nested ones included
export const SCHED_PREFIX = 'sched-cancel:';
export const SCHED_RETRY_PREFIX = 'sched-retry:';
export const TODO_PREFIX = 'todo-done:';

export interface Comp {
  type: number;
  [k: string]: unknown;
}
export const textBlock = (content: string): Comp => ({ type: 10, content });
const SEP: Comp = { type: 14, divider: true, spacing: 1 };

export const scheduleSection = (it: ScheduleItem, now: number): Comp => ({
  type: 9, // 3 components: section + its text + its button
  components: [
    textBlock(
      `**#${it.id}** ${fmtDue(it.due)} (in ${fmtCountdownText((it.due - now) / 1000)})\n${it.kind === 'remind' ? 'reminder' : it.origin === 'agent' ? 'session (set by the thread)' : it.origin === 'limit' ? 'session (continue after usage limit)' : 'session'}: ${it.text.slice(0, 80)}`,
    ),
  ],
  accessory:
    it.status === 'failed'
      ? { type: 2, style: 1, label: 'Retry', custom_id: SCHED_RETRY_PREFIX + it.id }
      : { type: 2, style: 4, label: 'Cancel', custom_id: SCHED_PREFIX + it.id },
});

// Discord puts a section's button on the right only; there is no left-hand slot.
export const todoSection = (it: TodoItem): Comp => ({
  type: 9,
  components: [textBlock(`**#${it.id}** ${it.done ? '~~' + it.text.slice(0, 200) + '~~' : it.text.slice(0, 200)}`)],
  accessory: {
    type: 2,
    style: 2,
    label: it.done ? '✔' : '☐ Done',
    custom_id: TODO_PREFIX + it.id,
    disabled: !!it.done,
  },
});

/** groups -> one component list per message. A group split across messages repeats its header. */
export function listMessages<T>(
  groups: { header?: string; items: T[] }[],
  render: (it: T) => Comp,
  limit = LIMIT,
): Comp[][] {
  const msgs: Comp[][] = [];
  let cur: Comp[] = [];
  let used = 0;
  const flush = (): void => {
    if (cur.length) msgs.push(cur);
    cur = [];
    used = 0;
  };
  for (const g of groups) {
    let headed = false;
    for (const it of g.items) {
      if (used + 3 + (g.header && !headed ? 1 : 0) + (cur.length && !headed ? 1 : 0) > limit) {
        flush();
        headed = false;
      }
      if (cur.length && !headed) {
        cur.push(SEP);
        used++;
      }
      if (g.header && !headed) {
        cur.push(textBlock(g.header));
        used++;
      }
      headed = true;
      cur.push(render(it));
      used += 3;
    }
  }
  flush();
  return msgs;
}

const itemId = (c: Comp): number =>
  Number(/(\d+)$/.exec(String((c.accessory as { custom_id?: string } | undefined)?.custom_id ?? ''))?.[1]);

/** The components without the items that are no longer alive, and without headers/separators left empty. null = nothing left. */
export function pruneList(components: Comp[], alive: (id: number) => boolean): Comp[] | null {
  const live = components.filter((c) => !(c.type === 9 && !alive(itemId(c))));
  const kept: Comp[] = [];
  live.forEach((c, i) => {
    if (c.type === 10 && live[i + 1]?.type !== 9) return; // a header with nothing under it
    if (c.type === 14 && (!kept.length || kept.at(-1)?.type === 14)) return;
    kept.push(c);
  });
  while (kept.at(-1)?.type === 14) kept.pop();
  return kept.some((c) => c.type === 9) ? kept : null;
}
