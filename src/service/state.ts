// Persisted hub state: <stateDir>/hub.json (threads, folders, schedules, to-dos, runner seq, PR bookkeeping) and
// <stateDir>/chat/<threadId>.json (the last CHAT_RING board chat messages of a thread). Debounced, atomic, owner-only.
import fs from 'node:fs';
import path from 'node:path';
import { ensureOwnerOnlyDir, readJson, writeJsonAtomic } from '../util/store.ts';
import type { ChatMessage, ScheduleItem, TodoItem } from './types.ts';

export const CHAT_RING = 200;

export interface ThreadMeta {
  id: string;
  name: string; // without status icons
  folder: string;
  cwd: string;
  model: string;
  created: number;
  lastUserMessageAt: number | null;
  review?: string;
  held?: { t: number; text: string }[];
  paused?: boolean;
  rulesHash?: string;
  closed?: boolean;
}

export interface PersistedState {
  version: 1;
  threads: Record<string, ThreadMeta>;
  folders: Record<string, string>;
  schedules: { nextId: number; items: ScheduleItem[] };
  todos: { nextId: number; items: TodoItem[] };
  lastSeq: number | null;
  announcedPrs: string[];
  prOrigin: Record<string, string>; // 'owner/repo#n' -> thread id that authored it
}

export const emptyState = (): PersistedState => ({
  version: 1,
  threads: {},
  folders: {},
  schedules: { nextId: 1, items: [] },
  todos: { nextId: 1, items: [] },
  lastSeq: null,
  announcedPrs: [],
  prOrigin: {},
});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// A hand-edited or older file must not crash the start: take what is well-formed, default the rest.
export function normalizeState(raw: unknown): PersistedState {
  const s = emptyState();
  if (!isObj(raw)) return s;
  if (isObj(raw['threads']))
    for (const [id, m] of Object.entries(raw['threads'])) {
      if (!isObj(m) || typeof m['name'] !== 'string') continue;
      s.threads[id] = {
        ...(m as unknown as ThreadMeta),
        id,
        folder: typeof m['folder'] === 'string' ? m['folder'] : '',
        cwd: typeof m['cwd'] === 'string' ? m['cwd'] : '',
        model: typeof m['model'] === 'string' ? m['model'] : 'sonnet',
        created: typeof m['created'] === 'number' ? m['created'] : 0,
        lastUserMessageAt: typeof m['lastUserMessageAt'] === 'number' ? m['lastUserMessageAt'] : null,
      };
    }
  if (isObj(raw['folders']))
    for (const [k, v] of Object.entries(raw['folders'])) if (typeof v === 'string') s.folders[k] = v;
  const list = <T>(o: unknown): { nextId: number; items: T[] } | null =>
    isObj(o) && Array.isArray(o['items']) && typeof o['nextId'] === 'number'
      ? { nextId: o['nextId'], items: o['items'] as T[] }
      : null;
  s.schedules = list<ScheduleItem>(raw['schedules']) ?? s.schedules;
  s.todos = list<TodoItem>(raw['todos']) ?? s.todos;
  if (typeof raw['lastSeq'] === 'number') s.lastSeq = raw['lastSeq'];
  if (Array.isArray(raw['announcedPrs'])) s.announcedPrs = raw['announcedPrs'].filter((x) => typeof x === 'string');
  if (isObj(raw['prOrigin']))
    for (const [k, v] of Object.entries(raw['prOrigin'])) if (typeof v === 'string') s.prOrigin[k] = v;
  return s;
}

/** The announced PR keys of a saved state, for constructing the PrFeed before the hub exists. */
export function loadAnnounced(stateDir: string): string[] {
  try {
    return normalizeState(readJson<unknown>(path.join(stateDir, 'hub.json'))).announcedPrs;
  } catch {
    return [];
  }
}

// Leading status icons the adapter puts on thread names (hourglass, green, yellow, white, pause ...) never belong to the stored name.
export const stripIcons = (name: string): string =>
  name.replace(/^(?:\d️?⃣|[\p{Extended_Pictographic}️‍\s])+/u, '').trim();

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface Clock {
  now(): number;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}
export const realClock: Clock = { now: () => Date.now(), setTimeout, clearTimeout };

export class HubStore {
  state: PersistedState = emptyState();
  private dir: string;
  private clock: Clock;
  private delay: number;
  private log: (...a: unknown[]) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private chats = new Map<string, ChatMessage[]>();
  private dirtyChats = new Set<string>();

  constructor(o: { dir: string; clock?: Clock; delayMs?: number; log?: (...a: unknown[]) => void }) {
    this.dir = o.dir;
    this.clock = o.clock ?? realClock;
    this.delay = o.delayMs ?? 500;
    this.log = o.log ?? (() => {});
  }

  private get file(): string {
    return path.join(this.dir, 'hub.json');
  }
  private chatFile(threadId: string): string {
    return path.join(this.dir, 'chat', `${threadId}.json`);
  }

  load(): void {
    ensureOwnerOnlyDir(this.dir);
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        this.state = emptyState(); // first run
        return;
      }
      // Unreadable (permissions, I/O): fail safe. Starting empty would let the next save overwrite good state.
      this.aside('unreadable');
      this.log('state unreadable', (e as Error).message);
      throw new Error(`cannot read ${this.file}: ${(e as Error).message}`);
    }
    try {
      this.state = normalizeState(JSON.parse(raw.replace(/^﻿/, '')));
    } catch (e) {
      this.aside('bad', true); // corrupt: keep it for the user, start empty
      this.log('state corrupt, set aside', (e as Error).message);
      this.state = emptyState();
    }
  }

  private aside(kind: 'bad' | 'unreadable', move = false): void {
    const to = `${this.file}.${kind}-${this.clock.now()}`;
    try {
      if (move) fs.renameSync(this.file, to);
      else fs.copyFileSync(this.file, to);
    } catch {
      /* best effort */
    }
  }

  /** Marks the state changed; the file is written after the debounce. */
  save(): void {
    this.dirty = true;
    this.arm();
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.delay);
    (this.timer as { unref?: () => void }).unref?.();
  }

  flush(): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
    try {
      if (this.dirty) {
        ensureOwnerOnlyDir(this.dir);
        writeJsonAtomic(this.file, this.state);
        this.dirty = false; // a failed write stays dirty for the next flush
      }
      for (const id of [...this.dirtyChats]) {
        this.dirtyChats.delete(id);
        ensureOwnerOnlyDir(path.join(this.dir, 'chat'));
        writeJsonAtomic(this.chatFile(id), this.chats.get(id) ?? []);
      }
    } catch (e) {
      this.log('state save failed', (e as Error).message);
    }
  }

  chat(threadId: string): ChatMessage[] {
    let c = this.chats.get(threadId);
    if (!c) {
      c = [];
      if (SAFE_ID.test(threadId)) {
        try {
          const raw = readJson<unknown>(this.chatFile(threadId));
          if (Array.isArray(raw)) c = raw.filter((m) => isObj(m) && typeof m['id'] === 'string') as ChatMessage[];
        } catch (e) {
          this.log('chat load failed', threadId, (e as Error).message);
        }
      }
      this.chats.set(threadId, c);
    }
    return c;
  }

  addChat(m: ChatMessage): void {
    const c = this.chat(m.threadId);
    c.push(m);
    if (c.length > CHAT_RING) c.splice(0, c.length - CHAT_RING);
    this.touchChat(m.threadId);
  }

  updateChat(threadId: string, id: string, patch: Partial<ChatMessage>): ChatMessage | null {
    const m = this.chat(threadId).find((x) => x.id === id);
    if (!m) return null;
    Object.assign(m, patch);
    this.touchChat(threadId);
    return m;
  }

  dropChat(threadId: string): void {
    this.chats.delete(threadId);
    this.dirtyChats.delete(threadId);
    if (SAFE_ID.test(threadId)) fs.rmSync(this.chatFile(threadId), { force: true });
  }

  private touchChat(threadId: string): void {
    if (!SAFE_ID.test(threadId)) return;
    this.dirtyChats.add(threadId);
    this.arm();
  }

  stop(): void {
    this.flush();
  }
}
