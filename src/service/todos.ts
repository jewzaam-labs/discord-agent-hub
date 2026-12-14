import type { TodoItem } from './types.ts';

const KEEP_MS = 3_600_000; // completed items stay on the board for an hour
const DONE_RETENTION_MS = 30 * 24 * 3_600_000; // and in `!todo done` for a month, then they are dropped

export interface TodosOptions {
  items?: TodoItem[];
  nextId?: number;
  save?: (d: { nextId: number; items: TodoItem[] }) => void;
  now?: () => number;
  onChange?: (threadId: string) => void;
}

// The user's own per-thread to-dos (agents never touch them). Oldest first; done items are kept for `!todo done`.
export class Todos {
  private items: TodoItem[];
  private nextId: number;
  private o: TodosOptions;
  private now: () => number;

  constructor(o: TodosOptions) {
    this.o = o;
    this.items = o.items ?? [];
    this.nextId = o.nextId ?? 1 + this.items.reduce((m, i) => Math.max(m, i.id), 0);
    this.now = o.now ?? Date.now;
    this.prune();
  }

  private prune(): void {
    const cut = this.now() - DONE_RETENTION_MS;
    this.items = this.items.filter((i) => !i.done || i.done > cut);
  }

  private changed(threadId: string): void {
    this.o.save?.(this.snapshot());
    this.o.onChange?.(threadId);
  }

  add(threadId: string, text: string): number {
    this.prune();
    const id = this.nextId++;
    this.items.push({ id, threadId, text, created: this.now() });
    this.changed(threadId);
    return id;
  }

  list(threadId?: string, done = false): TodoItem[] {
    return this.items.filter((i) => (threadId === undefined || i.threadId === threadId) && !!i.done === done);
  }

  recent(): TodoItem[] {
    const cut = this.now() - KEEP_MS;
    return this.items.filter((i) => !i.done || i.done > cut);
  }

  complete(id: number): boolean {
    const it = this.items.find((i) => i.id === id && !i.done);
    if (!it) return false;
    it.done = this.now();
    this.changed(it.threadId);
    return true;
  }

  reopen(id: number): boolean {
    const it = this.items.find((i) => i.id === id && i.done);
    if (!it) return false;
    delete it.done;
    this.changed(it.threadId);
    return true;
  }

  has(id: number): boolean {
    return this.items.some((i) => i.id === id && !i.done);
  }

  dropThread(threadId: string): void {
    this.items = this.items.filter((i) => i.threadId !== threadId);
    this.changed(threadId);
  }

  snapshot(): { nextId: number; items: TodoItem[] } {
    return { nextId: this.nextId, items: this.items };
  }
}
