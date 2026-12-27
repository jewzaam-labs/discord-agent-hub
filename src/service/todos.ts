import type { TodoItem } from './types.ts';

export const AGENT_TODO_PREFIX = '[agent] ';
export const AGENT_TODO_MAX_TEXT = 140; // the text without the prefix
export const AGENT_TODO_MAX_OPEN = 10; // per thread

const KEEP_MS = 3_600_000; // completed items stay on the board for an hour
const DONE_RETENTION_MS = 30 * 24 * 3_600_000; // and in `!todo done` for a month, then they are dropped

export interface TodosOptions {
  items?: TodoItem[];
  nextId?: number;
  save?: (d: { nextId: number; items: TodoItem[] }) => void;
  now?: () => number;
  onChange?: (threadId: string) => void;
}

// The owner's per-thread to-dos, plus the few a thread's session adds for the owner (agent: true; it can only complete its own). Oldest first; done items are kept for `!todo done`.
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

  /** A to-do the thread's own session asked for: stored with the prefix and the agent flag. */
  addAgent(threadId: string, text: string): number {
    this.prune();
    const id = this.nextId++;
    this.items.push({ id, threadId, text: AGENT_TODO_PREFIX + text, created: this.now(), agent: true });
    this.changed(threadId);
    return id;
  }

  openAgent(threadId: string): number {
    return this.items.filter((i) => i.agent && i.threadId === threadId && !i.done).length;
  }

  /** Completes an agent to-do of that thread only; false for anything else (the owner's to-dos, other threads, done ones). */
  completeAgent(threadId: string, id: number): boolean {
    return this.items.some((i) => i.id === id && i.agent && i.threadId === threadId) && this.complete(id);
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
