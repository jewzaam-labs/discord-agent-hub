// Persisted hub state: <stateDir>/hub.json (threads, folders, schedules, to-dos, runner seq, PR bookkeeping) and
// <stateDir>/chat/<threadId>.json (the last CHAT_RING board chat messages of a thread). Debounced, atomic, owner-only.
import fs from 'node:fs';
import path from 'node:path';
import { makeLogGate } from '../util/log-dedupe.ts';
import { nullLogger } from '../util/logger.ts';
import type { Logger } from '../util/logger.ts';
import { ensureOwnerOnlyDir, readJson, writeJsonAtomic } from '../util/store.ts';
import { chatFilesDir } from '../discord/files.ts';
import type { Alarm, ChatMessage, Pin, Prefs, ScheduleItem, ThreadGroup, TodoItem } from './types.ts';
import { parseSettings } from '../web/public/settings.js';

export const CHAT_RING = 200;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_PINS = 50; // per thread
export const MAX_PIN_TEXT = 20000; // chars kept of a pinned message
export const MAX_ALARMS = 50; // fired alarms per thread; the oldest goes first
export const MAX_ALARM_TEXT = 4000; // chars kept of a reminder text
export const STATE_VERSION = 1;

export interface ThreadMeta {
  id: string;
  name: string; // without status icons
  folder: string;
  cwd: string;
  model: string;
  created: number;
  lastUserMessageAt: number | null;
  lastUserText?: string; // the user's last message, truncated: the board's hover preview
  review?: string;
  held?: { t: number; text: string; peer?: 'quiet' | 'speak' }[]; // peer: a thread message (quiet = this thread is not its spokesperson)
  paused?: boolean;
  quotaGate?: '5h' | '7d' | 'both'; // run only while these quota windows are green; absent = always
  quotaHeld?: boolean; // the quota hold is on now (hysteresis: release needs a buffer); absent = not held
  rulesHash?: string;
  lastTurnEndedAt?: number; // ms: when the last turn ended (idle prep measures the idle time from it)
  lastDumpAt?: number; // ms: when a dump (!dump, !compact, idle prep) last finished
  pendingHandoff?: string; // resume text of an idle prep: delivered in front of the next message to the session, then cleared
  prepped?: boolean; // idle prep ran since the last activity: no second run, the board hides the context percentage
  origin?: 'owner' | 'auto'; // who sent the latest external input to the session; replies while 'auto' are quiet (not unread, no ping)
  closed?: boolean;
  closedAt?: number; // ms epoch; a record without sessionId is dropped a month after it
  sessionId?: string; // set by !close: the Claude session a reopen resumes (record and chat history are kept)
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
  prEnd?: Record<string, 'silent' | 'notify'>; // 'owner/repo#n' -> is its merge/close sent to the owning session; absent = notify
  prInferred?: string[]; // prOrigin keys inferred from a bump PR's `Source:` lines (explicit registrations are never overridden)
  pendingFinals: Record<string, { text: string; mention: boolean; silent?: boolean; skip?: number }[]>; // final replies Discord refused (files are not kept)
  prefs: Prefs; // owner's board settings and read markers
  order: string[]; // owner's thread list order (may miss open threads; the hub appends them)
  groups: ThreadGroup[]; // owner's thread groups, in display order
  errorNotified?: string[]; // same for automated-review/error notices
  healthNotified?: string[]; // kind-prefixed keys of the PR health notices already sent (src/service/health.ts); absent = first poll only records
  findingsNotified?: string[]; // 'owner/repo#n@sha' whose automated-review findings were announced; absent = never polled (the first poll only records)
  readyNotified?: string[]; // same for clean reviews of draft PRs (agent flow)
  threadPairs?: Record<string, number>; // 'idA>idB' (sorted) -> thread messages delivered since the owner last wrote in either thread
  idlePrep?: boolean; // global switch for idle prep; absent = on
  interThread?: boolean; // global switch for thread-to-thread messages; absent = on
  fiveHourMissingSince?: number; // ms: first fresh quota read without a 5-hour window; cleared by any read that has one (hub.ts checkFiveHour)
  loginWarned?: { expiresAt: number; level: number }; // login-expiry heads-ups already sent (7, 3, 1 days), so a restart does not repeat them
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
  pendingFinals: {},
  prefs: { settings: null, read: {} },
  order: [],
  groups: [],
});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// A hand-edited or older file must not crash the start: take what is well-formed, default the rest.
export function normalizeState(raw: unknown, warn: (msg: string) => void = () => {}): PersistedState {
  const s = emptyState();
  if (!isObj(raw)) return s;
  let badThreads = 0;
  if (isObj(raw['threads']))
    for (const [id, m] of Object.entries(raw['threads'])) {
      if (!isObj(m) || typeof m['name'] !== 'string') {
        badThreads++;
        continue;
      }
      s.threads[id] = {
        ...(m as unknown as ThreadMeta),
        id,
        folder: typeof m['folder'] === 'string' ? m['folder'] : '',
        cwd: typeof m['cwd'] === 'string' ? m['cwd'] : '',
        model: typeof m['model'] === 'string' ? m['model'] : 'sonnet',
        created: typeof m['created'] === 'number' ? m['created'] : 0,
        lastUserMessageAt: typeof m['lastUserMessageAt'] === 'number' ? m['lastUserMessageAt'] : null,
      };
      // optional fields: keep only a well-formed value, drop the rest
      const t = s.threads[id] as unknown as Record<string, unknown>;
      for (const k of ['review', 'rulesHash', 'lastUserText']) if (typeof t[k] !== 'string') delete t[k];
      if (typeof t['closedAt'] !== 'number') delete t['closedAt'];
      if (typeof t['pendingHandoff'] !== 'string') delete t['pendingHandoff'];
      for (const k of ['lastTurnEndedAt', 'lastDumpAt']) if (typeof t[k] !== 'number') delete t[k];
      for (const k of ['paused', 'closed', 'quotaHeld', 'prepped']) if (typeof t[k] !== 'boolean') delete t[k];
      if (t['origin'] !== 'owner' && t['origin'] !== 'auto') delete t['origin'];
      if (t['quotaGate'] !== '5h' && t['quotaGate'] !== '7d' && t['quotaGate'] !== 'both') delete t['quotaGate'];
      if (Array.isArray(t['held']))
        t['held'] = t['held']
          .filter((h) => isObj(h) && typeof h['t'] === 'number' && typeof h['text'] === 'string')
          .map((h) => {
            if (h['peer'] !== 'quiet' && h['peer'] !== 'speak') delete h['peer'];
            return h;
          });
      else delete t['held'];
    }
  if (badThreads) warn(`state: dropped ${badThreads} malformed thread(s)`);
  let badFolders = 0;
  if (isObj(raw['folders']))
    for (const [k, v] of Object.entries(raw['folders'])) {
      if (typeof v === 'string') s.folders[k] = v;
      else badFolders++;
    }
  if (badFolders) warn(`state: dropped ${badFolders} malformed folder(s)`);
  const num = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
  const KINDS = ['session', 'remind'];
  const STATUSES = ['open', 'fired', 'cancelled', 'failed'];
  const goodSchedule = (x: unknown): boolean =>
    isObj(x) &&
    num(x['id']) &&
    num(x['due']) &&
    typeof x['threadId'] === 'string' &&
    typeof x['text'] === 'string' &&
    KINDS.includes(x['kind'] as string) &&
    STATUSES.includes(x['status'] as string);
  const goodTodo = (x: unknown): boolean =>
    isObj(x) && num(x['id']) && num(x['created']) && typeof x['threadId'] === 'string' && typeof x['text'] === 'string';
  const list = <T>(o: unknown, what: string, ok: (x: unknown) => boolean): { nextId: number; items: T[] } | null => {
    if (!(isObj(o) && Array.isArray(o['items']) && typeof o['nextId'] === 'number')) return null;
    const items = o['items'].filter(ok) as T[];
    if (items.length < o['items'].length) warn(`state: dropped ${o['items'].length - items.length} malformed ${what}`);
    return { nextId: o['nextId'], items };
  };
  s.schedules = list<ScheduleItem>(raw['schedules'], 'schedule(s)', goodSchedule) ?? s.schedules;
  s.todos = list<TodoItem>(raw['todos'], 'to-do(s)', goodTodo) ?? s.todos;
  if (typeof raw['lastSeq'] === 'number') s.lastSeq = raw['lastSeq'];
  if (Array.isArray(raw['announcedPrs'])) s.announcedPrs = raw['announcedPrs'].filter((x) => typeof x === 'string');
  if (Array.isArray(raw['healthNotified']))
    s.healthNotified = raw['healthNotified'].filter((x) => typeof x === 'string');
  if (Array.isArray(raw['errorNotified'])) s.errorNotified = raw['errorNotified'].filter((x) => typeof x === 'string');
  if (Array.isArray(raw['findingsNotified']))
    s.findingsNotified = raw['findingsNotified'].filter((x) => typeof x === 'string');
  if (Array.isArray(raw['readyNotified'])) s.readyNotified = raw['readyNotified'].filter((x) => typeof x === 'string');
  if (isObj(raw['prOrigin']))
    for (const [k, v] of Object.entries(raw['prOrigin'])) if (typeof v === 'string') s.prOrigin[k] = v;
  if (isObj(raw['prEnd'])) {
    const e: Record<string, 'silent' | 'notify'> = {};
    for (const [k, v] of Object.entries(raw['prEnd'])) if (v === 'silent' || v === 'notify') e[k] = v;
    s.prEnd = e;
  }
  if (Array.isArray(raw['prInferred'])) s.prInferred = raw['prInferred'].filter((x) => typeof x === 'string');
  let badFinals = 0;
  if (isObj(raw['pendingFinals']))
    for (const [k, v] of Object.entries(raw['pendingFinals'])) {
      if (!Array.isArray(v)) {
        badFinals++;
        continue;
      }
      const q = v.filter((x) => isObj(x) && typeof x['text'] === 'string' && typeof x['mention'] === 'boolean');
      badFinals += v.length - q.length;
      if (q.length) s.pendingFinals[k] = q as PersistedState['pendingFinals'][string];
    }
  if (badFinals) warn(`state: dropped ${badFinals} malformed pending final(s)`);
  if (raw['interThread'] === false) s.interThread = false;
  if (raw['idlePrep'] === false) s.idlePrep = false;
  if (isObj(raw['threadPairs'])) {
    const p: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw['threadPairs'])) if (num(v) && (v as number) > 0) p[k] = v as number;
    if (Object.keys(p).length) s.threadPairs = p;
  }
  if (num(raw['fiveHourMissingSince'])) s.fiveHourMissingSince = raw['fiveHourMissingSince'] as number;
  const lw = raw['loginWarned'];
  if (isObj(lw) && num(lw['expiresAt']) && num(lw['level']))
    s.loginWarned = { expiresAt: lw['expiresAt'] as number, level: lw['level'] as number };
  if (Array.isArray(raw['order']))
    s.order = [...new Set(raw['order'].filter((x): x is string => typeof x === 'string' && SAFE_ID.test(x)))];
  if (Array.isArray(raw['groups'])) {
    const seen = new Set<string>();
    let bad = 0;
    for (const g of raw['groups']) {
      if (
        !isObj(g) ||
        typeof g['id'] !== 'string' ||
        typeof g['name'] !== 'string' ||
        !Array.isArray(g['members']) ||
        !SAFE_ID.test(g['id']) ||
        seen.has(g['id'])
      ) {
        bad++;
        continue;
      }
      seen.add(g['id']);
      s.groups.push({
        id: g['id'],
        name: g['name'].slice(0, 40),
        members: [...new Set(g['members'].filter((x): x is string => typeof x === 'string' && SAFE_ID.test(x)))],
      });
    }
    if (bad) warn(`state: dropped ${bad} malformed group(s)`);
  }
  if (isObj(raw['prefs'])) {
    const p = raw['prefs'];
    if (isObj(p['settings'])) s.prefs.settings = parseSettings(JSON.stringify(p['settings']));
    if (isObj(p['read']))
      for (const [k, v] of Object.entries(p['read']))
        if (SAFE_ID.test(k) && isObj(v) && typeof v['id'] === 'string' && v['id'].length <= 64 && num(v['t']))
          s.prefs.read[k] = { id: v['id'], t: v['t'] as number };
    if (isObj(p['pins']))
      for (const [k, v] of Object.entries(p['pins'])) {
        if (!SAFE_ID.test(k) || !Array.isArray(v)) continue;
        const list = v
          .filter(
            (x): x is Pin =>
              isObj(x) &&
              typeof x['id'] === 'string' &&
              x['id'].length <= 64 &&
              (x['role'] === 'user' || x['role'] === 'assistant' || x['role'] === 'voice') &&
              num(x['t']) &&
              typeof x['text'] === 'string',
          )
          .map((x) => ({ id: x.id, role: x.role, t: x.t, text: x.text.slice(0, MAX_PIN_TEXT) }))
          .slice(0, MAX_PINS);
        if (list.length) (s.prefs.pins ??= {})[k] = list;
      }
    if (isObj(p['alarms']))
      for (const [k, v] of Object.entries(p['alarms'])) {
        if (!SAFE_ID.test(k) || !Array.isArray(v)) continue;
        const list = v
          .filter(
            (x): x is Alarm => isObj(x) && Number.isInteger(x['id']) && num(x['t']) && typeof x['text'] === 'string',
          )
          .map((x) => ({ id: x.id, t: x.t, text: x.text.slice(0, MAX_ALARM_TEXT) }))
          .slice(-MAX_ALARMS);
        if (list.length) (s.prefs.alarms ??= {})[k] = list;
      }
  }
  return s;
}

// JSON.parse messages quote file content: log only the class and the position (if any), never the text.
const errClass = (e: unknown): string => {
  const pos = /position (\d+)/.exec((e as Error).message ?? '')?.[1];
  return `${(e as Error).name}${pos ? ` at position ${pos}` : ''}`;
};

/** hub.json was written by a newer hub; callers refuse to start and never rewrite it. */
export class StateVersionError extends Error {
  constructor(version: unknown) {
    super(
      `hub.json is version ${String(version)}, this build supports up to ${STATE_VERSION}: update the hub; the file is left untouched`,
    );
    this.name = 'StateVersionError';
  }
}

/** Version dispatch: the one place a future format change adds a `case` that upgrades an older file. A newer file is refused. */
export function migrate(raw: unknown, warn?: (msg: string) => void): PersistedState {
  const v = isObj(raw) && typeof raw['version'] === 'number' ? raw['version'] : STATE_VERSION; // no version: hand-written, treat as current
  switch (v) {
    case 1:
      return normalizeState(raw, warn);
    default:
      throw new StateVersionError(v);
  }
}

/** The announced PR keys of a saved state, for constructing the PrFeed before the hub exists. */
export function loadAnnounced(stateDir: string): string[] {
  try {
    return migrate(readJson<unknown>(path.join(stateDir, 'hub.json'))).announcedPrs;
  } catch {
    return [];
  }
}

// Leading status icons the adapter puts on thread names (hourglass, green, yellow, white, pause ...) never belong to the stored name.
export const stripIcons = (name: string): string =>
  name.replace(/^(?:\d️?⃣|[\p{Extended_Pictographic}️‍\s])+/u, '').trim();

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
  private log: Logger;
  private saveGate: (key: string) => boolean; // flush retries after every debounce: its failures are logged once a minute
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private locked = false; // set when hub.json is from a newer version: never written
  private chats = new Map<string, ChatMessage[]>();
  private dirtyChats = new Set<string>();
  private droppedChats = new Set<string>(); // threads whose chat was dropped: addChat ignores them

  constructor(o: { dir: string; clock?: Clock; delayMs?: number; log?: Logger }) {
    this.dir = o.dir;
    this.clock = o.clock ?? realClock;
    this.delay = o.delayMs ?? 500;
    this.log = o.log ?? nullLogger;
    this.saveGate = makeLogGate(() => this.clock.now());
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
      this.log.warn('state unreadable', { detail: (e as Error).message });
      throw new Error(`cannot read ${this.file}: ${(e as Error).message}`);
    }
    try {
      this.state = migrate(JSON.parse(raw.replace(/^﻿/, '')), (m) => this.log.warn(m));
    } catch (e) {
      if (e instanceof StateVersionError) {
        // written by a newer hub: keep a copy, refuse to start, never rewrite it
        this.aside('newer');
        this.locked = true;
        this.log.warn('state version unsupported', { detail: e.message });
        throw e;
      }
      // corrupt: keep it for the user, start empty. If the copy cannot be kept, never overwrite the original.
      if (this.aside('bad', true)) this.log.warn('state corrupt, set aside', { id: this.file, detail: errClass(e) });
      else {
        this.locked = true;
        this.log.warn('state corrupt and could not be set aside; hub.json will not be overwritten', {
          id: this.file,
          detail: errClass(e),
        });
      }
      this.state = emptyState();
    }
  }

  private aside(kind: 'bad' | 'unreadable' | 'newer', move = false): boolean {
    const to = `${this.file}.${kind}-${this.clock.now()}`;
    try {
      if (move) fs.renameSync(this.file, to);
      else fs.copyFileSync(this.file, to);
      return true;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      this.log.warn(`could not set aside ${this.file} (${kind}): ${err.code ?? 'unknown errno'} ${err.message}`);
      return false;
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
    let failed = false;
    if (this.dirty && !this.locked) {
      try {
        ensureOwnerOnlyDir(this.dir);
        writeJsonAtomic(this.file, this.state);
        this.dirty = false;
      } catch (e) {
        failed = true;
        if (this.saveGate('state')) this.log.warn('state save failed', { detail: (e as Error).message });
      }
    }
    for (const id of [...this.dirtyChats]) {
      try {
        ensureOwnerOnlyDir(path.join(this.dir, 'chat'));
        writeJsonAtomic(this.chatFile(id), this.chats.get(id) ?? []);
        this.dirtyChats.delete(id); // only after the write succeeded
      } catch (e) {
        failed = true;
        if (this.saveGate(`chat ${id}`)) this.log.warn('chat save failed', { id, detail: (e as Error).message });
      }
    }
    if (failed) this.arm(); // retry after the debounce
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
          this.log.warn('chat load failed', { id: threadId, detail: (e as NodeJS.ErrnoException).code ?? errClass(e) });
        }
      }
      this.chats.set(threadId, c);
    }
    return c;
  }

  addChat(m: ChatMessage): void {
    if (this.droppedChats.has(m.threadId)) return; // the thread was closed: late events must not recreate its chat
    const c = this.chat(m.threadId);
    c.push(m);
    if (c.length > CHAT_RING) this.dropSnapshots(m.threadId, c.splice(0, c.length - CHAT_RING));
    this.touchChat(m.threadId);
  }

  // A pruned message takes its file snapshots with it: each lives alone in <chat-files>/<thread>/<unique folder>/.
  private dropSnapshots(threadId: string, msgs: ChatMessage[]): void {
    if (!SAFE_ID.test(threadId)) return;
    const base = path.join(chatFilesDir(this.dir), threadId);
    for (const m of msgs)
      for (const f of m.files ?? []) {
        const d = path.dirname(f.path);
        if (path.dirname(d) !== base) continue; // a legacy or upload path: not ours to delete
        try {
          fs.rmSync(d, { recursive: true, force: true });
        } catch (e) {
          this.log.warn('snapshot delete failed', { id: threadId, detail: (e as Error).message });
        }
      }
  }

  updateChat(threadId: string, id: string, patch: Partial<ChatMessage>): ChatMessage | null {
    const m = this.chat(threadId).find((x) => x.id === id);
    if (!m) return null;
    Object.assign(m, patch);
    this.touchChat(threadId);
    return m;
  }

  dropChat(threadId: string): void {
    this.droppedChats.add(threadId);
    this.chats.delete(threadId);
    this.dirtyChats.delete(threadId);
    if (SAFE_ID.test(threadId)) {
      fs.rmSync(this.chatFile(threadId), { force: true });
      fs.rmSync(path.join(chatFilesDir(this.dir), threadId), { recursive: true, force: true });
    }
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
