import type { ScheduleItem } from './types.ts';
import type { Logger } from '../util/logger.ts';

const MAX_DELAY = 2 ** 31 - 1;
const RETRIES = 3;
const LATE_MS = 60000;
const RESTORE_DELAY_MS = 600_000;
const BLOCKED_POLL_MS = 30_000;

export interface SchedulesOptions {
  items?: ScheduleItem[];
  nextId?: number;
  /** resolves = delivered, 'drop' = undeliverable (thread gone), throws = retry */
  fire: (it: ScheduleItem, late: boolean) => Promise<void | 'drop'>;
  /** false = the port this item needs is down: it waits (no retry is spent) and is looked at again later. */
  ready?: (it: ScheduleItem) => boolean;
  log?: Logger;
  onGiveUp?: (it: ScheduleItem) => Promise<void>;
  onChange?: (threadId: string) => void;
  save?: (data: { nextId: number; items: ScheduleItem[] }) => void;
  clock?: { now(): number; setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  closedRetentionMs?: number;
}

// Open items are armed with ONE timer aimed at the earliest; fired/cancelled ones stay for the retention (the "last hour" list).
export class Schedules {
  private o: SchedulesOptions;
  private items: ScheduleItem[];
  private nextId: number;
  private clock: NonNullable<SchedulesOptions['clock']>;
  private retention: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private started = false;

  constructor(o: SchedulesOptions) {
    this.o = o;
    this.items = (o.items ?? []).map((i) => ({ ...i, status: i.status ?? 'open' }));
    this.nextId = o.nextId ?? 1 + this.items.reduce((m, i) => Math.max(m, i.id), 0);
    this.clock = o.clock ?? { now: Date.now, setTimeout, clearTimeout };
    this.retention = o.closedRetentionMs ?? 3_600_000;
  }

  private prune(): void {
    const cut = this.clock.now() - this.retention;
    this.items = this.items.filter((i) => i.status === 'open' || i.status === 'failed' || (i.closedAt ?? 0) > cut);
  }

  private changed(threadId: string): void {
    this.prune();
    this.o.save?.(this.snapshot());
    this.arm();
    this.o.onChange?.(threadId);
  }

  start(): void {
    this.started = true;
    this.arm();
  }

  private arm(): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
    const open = this.items.filter((i) => i.status === 'open');
    if (!this.started || !open.length) return;
    const t = this.clock.now();
    const next = Math.min(...open.map((i) => (i.due <= t && !this.isReady(i) ? t + BLOCKED_POLL_MS : i.due)));
    // a delay past 2^31 ms fires at once: clamp, tick() re-arms when nothing is due
    this.timer = this.clock.setTimeout(
      () => void this.tick(),
      Math.min(Math.max(0, next - this.clock.now()), MAX_DELAY),
    );
    (this.timer as { unref?: () => void }).unref?.();
  }

  add(x: {
    kind: 'session' | 'remind';
    threadId: string;
    due: number;
    text: string;
    origin?: 'agent' | 'limit';
    createdAt?: number;
  }): number {
    const id = this.nextId++;
    this.items.push({
      id,
      kind: x.kind,
      threadId: x.threadId,
      due: x.due,
      text: x.text,
      status: 'open',
      ...(x.origin ? { origin: x.origin, createdAt: x.createdAt ?? this.clock.now() } : {}),
    });
    this.changed(x.threadId);
    return id;
  }

  private isReady(it: ScheduleItem): boolean {
    return this.o.ready?.(it) ?? true;
  }

  /** Items that ran out of retries; they stay listed until restored or cancelled. */
  failed(threadId?: string): ScheduleItem[] {
    return this.items.filter((i) => i.status === 'failed' && (threadId === undefined || i.threadId === threadId));
  }

  open(threadId?: string): ScheduleItem[] {
    return this.items
      .filter((i) => i.status === 'open' && (threadId === undefined || i.threadId === threadId))
      .sort((a, b) => a.due - b.due);
  }

  all(): ScheduleItem[] {
    this.prune();
    return [...this.items];
  }

  cancel(id: number, threadId?: string): boolean {
    const it = this.items.find(
      (i) =>
        i.id === id &&
        (i.status === 'open' || i.status === 'failed') &&
        (threadId === undefined || i.threadId === threadId),
    );
    if (!it) return false;
    it.status = 'cancelled';
    it.closedAt = this.clock.now();
    this.changed(it.threadId);
    return true;
  }

  restore(id: number): boolean {
    this.prune();
    const it = this.items.find((i) => i.id === id && (i.status === 'cancelled' || i.status === 'failed'));
    if (!it) return false;
    const retry = it.status === 'failed'; // a failed item is retried at once; a cancelled one gets a grace delay
    it.status = 'open';
    delete it.closedAt;
    delete it.tries;
    if (retry) it.due = this.clock.now();
    else if (it.due <= this.clock.now()) it.due = this.clock.now() + RESTORE_DELAY_MS;
    this.changed(it.threadId);
    return true;
  }

  /** Moves an open item to a new due time. */
  setDue(id: number, due: number): boolean {
    const it = this.items.find((i) => i.id === id && i.status === 'open');
    if (!it) return false;
    it.due = due;
    this.changed(it.threadId);
    return true;
  }

  has(id: number): boolean {
    return this.items.some((i) => i.id === id && i.status === 'open');
  }

  dropThread(threadId: string): void {
    this.items = this.items.filter((i) => i.threadId !== threadId);
    this.changed(threadId);
  }

  snapshot(): { nextId: number; items: ScheduleItem[] } {
    return { nextId: this.nextId, items: this.items };
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const due = this.items
        .filter((i) => i.status === 'open' && i.due <= this.clock.now())
        .sort((a, b) => a.due - b.due);
      for (const it of due) {
        if (it.status !== 'open' || !this.items.includes(it)) continue; // cancelled while an earlier item was being delivered
        if (!this.isReady(it)) continue; // its port is down: wait, spending no retry
        let r: void | 'drop' | 'retry';
        try {
          r = await this.o.fire(it, this.clock.now() - it.due > LATE_MS);
        } catch {
          r = 'retry';
        }
        if (it.status !== 'open' || !this.items.includes(it)) {
          this.changed(it.threadId); // cancelled or dropped while fire() ran: keep that outcome
          continue;
        }
        if (r === 'retry') {
          it.tries = (it.tries ?? 0) + 1;
          if (it.tries < RETRIES) {
            it.due = this.clock.now() + 30000 * it.tries;
            this.o.save?.(this.snapshot());
            continue;
          }
          try {
            await this.o.onGiveUp?.(it);
          } catch (e) {
            // the notice is best effort
            this.o.log?.warn('schedule give-up notice failed', {
              id: it.id,
              detail: e instanceof Error ? (e.stack ?? e.message) : String(e),
            });
          }
          it.status = 'failed';
          it.closedAt = this.clock.now();
        } else if (r === 'drop') {
          this.items = this.items.filter((i) => i !== it);
          this.o.log?.info('schedule dropped', { id: it.id, kind: it.kind, thread: it.threadId });
        } else if (this.items.includes(it) && it.status === 'open') {
          it.status = 'fired';
          it.closedAt = this.clock.now();
        }
        this.changed(it.threadId);
      }
    } finally {
      this.running = false;
      this.arm();
    }
  }
}
