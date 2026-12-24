import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AuthNotifier, AuthPort } from '../service/types.ts';
import { makeLogGate } from '../util/log-dedupe.ts';
import { nullLogger } from '../util/logger.ts';
import type { Logger } from '../util/logger.ts';
import { writeJsonAtomic } from '../util/store.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
export const REQUEST_TTL = 5 * MIN;
const REPLACE_AFTER = 60_000;
const MAX_OUTSTANDING = 3;
const PER_SOURCE_HOUR = 5;
const TOTAL_HOUR = 10;
const KEEP_ENDED = 10 * MIN;
const SAVE_EVERY = MIN;

export type RequestStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'locked';

export type RequestResult =
  | { ok: true; requestId: string; pairingCode: string; expiresAt: number; nonce: string }
  | { ok: false; status: 423 | 429 | 503; error: string; locked?: true; retryAfterS: number };

export interface AuthOptions {
  notifier: AuthNotifier;
  now?: () => number;
  random?: (n: number) => Buffer;
  store?: string;
  sessionMaxMs?: number;
  /** Operator opt-in: a session store that cannot be recovered at all gives an empty session set instead of failing the start. */
  startEmptyOnUnreadableStore?: boolean;
  log?: Logger; // diagnostics sink; never receives codes or tokens
}

interface Req {
  id: string;
  source: string;
  nonceHash: string;
  code: string;
  status: RequestStatus;
  claimed: boolean;
  createdAt: number;
  expiresAt: number;
  endedAt?: number;
  ref?: string;
}

interface Session {
  created: number;
  last: number;
}

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export class Auth implements AuthPort {
  private notifier: AuthNotifier;
  private now: () => number;
  private random: (n: number) => Buffer;
  private store?: string;
  readonly maxMs: number; // session lifetime: the board cookie's Max-Age is derived from it
  private log: Logger;
  private reqs = new Map<string, Req>();
  private sessions = new Map<string, Session>(); // key: sha256 of the token
  private revokeWatchers = new Set<() => void>();
  private lockedUntil = 0;
  private reserved = false;
  private bySource: { source: string; t: number }[] = [];
  private dirty = false;
  private lastSave = 0;
  private refusedGate: (key: string) => boolean;

  constructor(o: AuthOptions) {
    this.notifier = o.notifier;
    this.now = o.now ?? Date.now;
    this.random = o.random ?? crypto.randomBytes;
    this.store = o.store;
    this.maxMs = o.sessionMaxMs ?? 7 * 24 * HOUR;
    this.log = o.log ?? nullLogger;
    this.refusedGate = makeLogGate(this.now); // unauthenticated callers drive refusals: once a minute per reason and address
    if (this.store) {
      const list = this.loadList(this.store, o.startEmptyOnUnreadableStore === true);
      const skipped: string[] = [];
      list.forEach((e, i) => {
        const s = e as { h?: unknown; c?: unknown; l?: unknown } | null;
        if (
          s &&
          typeof s === 'object' &&
          typeof s.h === 'string' &&
          typeof s.c === 'number' &&
          typeof s.l === 'number' &&
          Number.isFinite(s.c) &&
          Number.isFinite(s.l)
        ) {
          this.sessions.set(s.h, { created: s.c, last: s.l });
        } else skipped.push(`#${i}`);
      });
      if (skipped.length)
        this.log.warn('session store: invalid records skipped, the rest recovered', {
          file: this.store,
          skipped: skipped.length,
          kept: this.sessions.size,
          records: skipped.slice(0, 20).join(','),
          reason: 'not an object with string h and finite number c and l',
        });
      this.sweep();
    }
  }

  /** The raw session records. A missing file is empty. A file that cannot be read or parsed as a whole fails the start unless the operator opted in; it is never moved, copied or rewritten here. */
  private loadList(file: string, startEmpty: boolean): unknown[] {
    let d: unknown;
    let why: string | undefined;
    try {
      d = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      why = (e as NodeJS.ErrnoException).code ?? (e as Error).name; // never the message: it can quote file content
    }
    if (why === undefined) {
      const list = (d as { sessions?: unknown } | null)?.sessions;
      if (Array.isArray(list)) return list;
      // valid JSON without a session list holds no records to recover (existing tests tolerate it): say so, keep the file
      if (list !== undefined || d === null || typeof d !== 'object')
        this.log.warn('session store has no session list, nothing recovered', { file });
      return [];
    }
    if (!startEmpty)
      throw new Error(
        `session store ${file} cannot be read (${why}); the file was left untouched. Repair or remove it, or start with --discard-corrupt-sessions to continue with no sessions (the file is then overwritten at the next save)`,
      );
    this.log.warn(
      'session store unreadable, starting with no sessions (opted in); the file is untouched until the next save',
      {
        file,
        detail: why,
      },
    );
    return [];
  }

  private int(max: number): number {
    const limit = 0x1_0000_0000 - (0x1_0000_0000 % max);
    for (;;) {
      const v = this.random(4).readUInt32BE(0);
      if (v < limit) return v % max;
    }
  }

  private code(): string {
    return String(this.int(10_000)).padStart(4, '0');
  }

  private token(): string {
    return this.random(32).toString('base64url');
  }

  private pending(): Req[] {
    return [...this.reqs.values()].filter((r) => r.status === 'pending').sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Ends a request; its Discord message is deleted (used, denied, locked or expired). */
  private end(r: Req, status: RequestStatus): void {
    r.status = status;
    r.endedAt = this.now();
    this.unpost(r);
  }

  private unpost(r: Req): void {
    const ref = r.ref;
    if (ref === undefined) return;
    r.ref = undefined;
    this.notifier
      .deleteRequest(ref)
      .catch((e) => this.log.warn('sign-in request message delete failed', { id: r.id, detail: msgOf(e) }));
  }

  /** Expires requests and sessions; the server calls it on a timer, tests call it after moving the clock. */
  sweep(): void {
    const t = this.now();
    for (const [id, r] of this.reqs) {
      if ((r.status === 'pending' || r.status === 'approved') && t >= r.expiresAt) this.end(r, 'expired');
      if (r.endedAt !== undefined && t - r.endedAt > KEEP_ENDED) this.reqs.delete(id);
    }
    for (const [h, s] of this.sessions) {
      if (t - s.created >= this.maxMs) {
        this.sessions.delete(h);
        this.dirty = true;
      }
    }
    this.bySource = this.bySource.filter((x) => t - x.t < HOUR);
    this.persist(false);
  }

  private persist(force: boolean): void {
    if (!this.store || !this.dirty) return;
    const t = this.now();
    if (!force && t - this.lastSave < SAVE_EVERY) return;
    this.lastSave = t;
    this.dirty = false;
    try {
      const sessions = [...this.sessions].map(([h, s]) => ({ h, c: s.created, l: s.last }));
      writeJsonAtomic(this.store, { sessions });
    } catch (e) {
      this.log.warn('board sessions save failed', { detail: msgOf(e) });
      this.dirty = true; // retried on the next sweep; sessions stay valid in memory
    }
  }

  async request(source: string, userAgent: string): Promise<RequestResult> {
    this.sweep();
    const t = this.now();
    if (t < this.lockedUntil) return this.refuse(source, 423, 'sign-in is locked', this.lockedUntil - t, true);
    const mine = this.pending().find((r) => r.source === source);
    if (mine) return this.refuse(source, 429, 'a request is already open', mine.expiresAt - t);
    const hour = this.bySource.filter((x) => x.source === source);
    if (hour.length >= PER_SOURCE_HOUR) return this.refuse(source, 429, 'too many requests', HOUR - (t - hour[0]!.t));
    if (this.bySource.length >= TOTAL_HOUR)
      return this.refuse(source, 429, 'too many requests', HOUR - (t - this.bySource[0]!.t));
    const open = this.pending();
    if (open.length >= MAX_OUTSTANDING) {
      const oldest = open[0]!;
      const wait = REPLACE_AFTER - (t - oldest.createdAt);
      if (!this.reserved && wait > 0) return this.refuse(source, 429, 'sign-in is busy', wait);
      this.end(oldest, 'expired');
    }
    const wasReserved = this.reserved;
    this.reserved = false;

    const used = new Set(this.pending().map((r) => r.code));
    let code = this.code();
    while (used.has(code)) code = this.code();
    const codes = new Set([code]);
    while (codes.size < 3) codes.add(this.code());
    const list = [...codes];
    for (let i = list.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [list[i], list[j]] = [list[j]!, list[i]!];
    }

    const nonce = this.token();
    const r: Req = {
      id: this.random(16).toString('base64url'),
      source,
      nonceHash: sha(nonce),
      code,
      status: 'pending',
      claimed: false,
      createdAt: t,
      expiresAt: t + REQUEST_TTL,
    };
    this.reqs.set(r.id, r);
    const entry = { source, t };
    this.bySource.push(entry);
    try {
      const ref = await this.notifier.postRequest({
        id: r.id,
        codes: list as [string, string, string],
        userAgent: userAgent.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200),
        source,
        expiresAt: r.expiresAt,
      });
      r.ref = ref;
      if (r.status !== 'pending') this.unpost(r); // resolved or ended while the post was in flight
    } catch (e) {
      this.log.warn('sign-in request post failed', { id: r.id, detail: msgOf(e) });
      this.reserved ||= wasReserved; // the owner-recovery slot is spent only by a request that reached Discord
      this.reqs.delete(r.id);
      const i = this.bySource.indexOf(entry);
      if (i >= 0) this.bySource.splice(i, 1);
      return this.refuse(source, 503, 'could not reach the owner', 30);
    }
    this.log.info('sign-in request accepted', { id: r.id, source });
    return { ok: true, requestId: r.id, pairingCode: code, expiresAt: r.expiresAt, nonce };
  }

  private refuse(source: string, status: 423 | 429 | 503, error: string, ms: number, locked?: true): RequestResult {
    if (status !== 503 && this.refusedGate(`${error}|${source}`))
      this.log.warn('sign-in request refused', { error, source }); // 503 is already logged as a post failure
    const r: RequestResult = { ok: false, status, error, retryAfterS: Math.max(1, Math.ceil(ms / 1000)) };
    if (locked) r.locked = true;
    return r;
  }

  /** Polled by the requesting browser; the nonce cookie must match, else the request looks unknown. */
  status(
    requestId: string,
    nonce: string | undefined,
  ): { status: RequestStatus; token?: string; retryAfterS?: number } {
    this.sweep();
    const r = this.reqs.get(requestId);
    if (!r || !nonce || !same(sha(nonce), r.nonceHash) || r.claimed) return { status: 'expired' };
    if (r.status === 'locked')
      return { status: 'locked', retryAfterS: Math.max(1, Math.ceil((this.lockedUntil - this.now()) / 1000)) };
    if (r.status !== 'approved') return { status: r.status };
    r.claimed = true;
    r.endedAt = this.now();
    const token = this.token();
    const t = this.now();
    const h = sha(token);
    this.sessions.set(h, { created: t, last: t });
    this.log.info('sign-in session minted', { session: h.slice(0, 8) });
    this.dirty = true;
    this.persist(true);
    return { status: 'approved', token };
  }

  async resolve(requestId: string, choice: { code: string } | { deny: true }): Promise<void> {
    this.sweep();
    const r = this.reqs.get(requestId);
    if (!r || r.status !== 'pending') {
      if (r) this.unpost(r);
      return;
    }
    if ('deny' in choice) return this.end(r, 'denied');
    if (same(choice.code, r.code)) {
      r.status = 'approved';
      this.unpost(r);
      return;
    }
    this.lockedUntil = this.now() + HOUR;
    this.log.warn('sign-in locked after a wrong code', {
      id: requestId,
      detail: `until ${new Date(this.lockedUntil).toISOString()}`,
    });
    for (const p of this.pending()) this.end(p, 'locked');
    await this.notifier
      .notify('Board sign-in: wrong code picked, sign-in is locked for one hour. Send !signin to unlock.')
      .catch((e) => this.log.warn('sign-in lock notice failed', { id: requestId, detail: msgOf(e) }));
  }

  /** Owner `!signin`: clears the lockout, resets the per-hour request counters, and reserves a slot so the next request may replace the oldest open one even before the busy wait is over (the slot is spent only by a request that reached Discord). */
  ownerRecover(): void {
    this.lockedUntil = 0;
    this.bySource = [];
    this.reserved = true;
  }

  /** Returns a session id (token hash prefix) or null; touch=false for keep-alive checks that are not use. */
  validate(token: string | undefined, touch = true): string | null {
    if (!token) return null;
    this.sweep();
    const h = sha(token);
    const s = this.sessions.get(h);
    if (!s) return null;
    if (touch) {
      s.last = this.now();
      this.dirty = true;
    }
    return h.slice(0, 16);
  }

  /** Calls fn after every sign-out; open streams use it to re-check their session at once. Returns the unsubscribe. */
  onRevoke(fn: () => void): () => void {
    this.revokeWatchers.add(fn);
    return () => void this.revokeWatchers.delete(fn);
  }

  signOut(token: string | undefined): void {
    if (token && this.sessions.delete(sha(token))) {
      this.log.info('sign-out', { session: sha(token).slice(0, 8) });
      this.dirty = true;
      this.persist(true);
      for (const fn of [...this.revokeWatchers]) fn();
    }
  }

  signOutAll(): number {
    const n = this.sessions.size;
    this.log.info('sign-out-all', { sessions: n });
    this.sessions.clear();
    this.dirty = true;
    this.persist(true);
    for (const fn of [...this.revokeWatchers]) fn();
    return n;
  }
}
