// Network door for scripts/*.mjs when the hub's state folder is out of reach (a session in a cluster sandbox). It does exactly what the
// scripts do on the laptop through <stateDir>: write one inject/*.json file, read threads.json, hub.json and schedules/<thread>.json.
// Auth: one bearer token (file); the caller is trusted like a local writer of the owner-only inject folder, so it may name any thread.
import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { HttpError, readJson } from './http.ts';

const THREAD = /^[A-Za-z0-9_-]{1,64}$/;
const PR_KEY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/;
const MAX_BODY = 16 * 1024; // the longest script message is 8000 characters
const MIN_TOKEN = 32;
const MAX_PENDING = 200; // net-*.json files the hub has not taken yet; the poll runs every 30 s
// The ops the scripts send and the fields of each. Anything else (a plain notice with forUser or unread, an unknown op) is refused:
// a sandbox holds the shared token and must not post system notices or impersonate automated senders.
const OPS: Record<string, string[]> = {
  'pr-register': ['key', 'threadId', 'end'],
  'todo-add': ['threadId', 'text'],
  'todo-done': ['threadId', 'id'],
  'thread-msg': ['from', 'to', 'text', 'hop', 'spokesperson'],
  'schedule-add': ['threadId', 'due', 'text'],
  'schedule-cancel': ['threadId', 'id'],
};

export interface HubToolsOptions {
  stateDir: string;
  /** The bearer token itself (main.ts reads it from board's hubTools.tokenFile); at least 32 characters. */
  token: string;
}

const sha = (s: string): Buffer => crypto.createHash('sha256').update(s).digest();

function readState(stateDir: string, rel: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, rel), 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new HttpError(503, 'hub state not readable');
  }
}

export function makeHubTools(o: HubToolsOptions) {
  if (o.token.length < MIN_TOKEN) throw new Error(`hubTools token must be at least ${MIN_TOKEN} characters`);
  const want = sha(o.token);
  const thread = (v: string | null): string => {
    if (!v || !THREAD.test(v)) throw new HttpError(400, 'invalid thread');
    return v;
  };
  return {
    /** Constant-time bearer check. */
    authorized(req: http.IncomingMessage): boolean {
      const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''));
      return !!m && crypto.timingSafeEqual(sha(m[1]!), want);
    },
    /** POST /hub-api/inject: the body is the inject file; the hub's inject poll validates and applies it (<= 30 s). */
    async inject(req: http.IncomingMessage): Promise<void> {
      const body = await readJson(req, MAX_BODY);
      const op = body['op'];
      const allowed = typeof op === 'string' && Object.hasOwn(OPS, op) ? OPS[op] : undefined; // own keys only: 'constructor' is not an op
      if (!allowed) throw new HttpError(400, 'unknown op');
      const extra = Object.keys(body).filter((k) => k !== 'op' && !allowed.includes(k));
      if (extra.length) throw new HttpError(400, 'unknown field');
      if (!fs.existsSync(path.join(o.stateDir, 'inject-ready'))) throw new HttpError(503, 'hub is not taking injects');
      const dir = path.join(o.stateDir, 'inject');
      if (fs.readdirSync(dir).filter((n) => n.startsWith('net-') && n.endsWith('.json')).length >= MAX_PENDING)
        throw new HttpError(429, 'too many pending injects');
      const f = path.join(o.stateDir, 'inject', `net-${crypto.randomBytes(6).toString('hex')}.json`);
      fs.writeFileSync(`${f}.tmp`, JSON.stringify(body), { mode: 0o600 });
      fs.renameSync(`${f}.tmp`, f);
    },
    /** GET /hub-api/<what>?thread=|key=: the slice of state a script reads. */
    read(what: string, q: URLSearchParams): unknown {
      if (what === 'threads') {
        const v = readState(o.stateDir, 'threads.json');
        if (!Array.isArray(v)) throw new HttpError(503, 'no thread list yet');
        return v;
      }
      if (what === 'todos') {
        const id = thread(q.get('thread'));
        const items = (readState(o.stateDir, 'hub.json') as { todos?: { items?: Array<Record<string, unknown>> } })
          ?.todos?.items;
        if (!items) throw new HttpError(503, 'hub state not readable');
        return items.filter((i) => i['agent'] && i['threadId'] === id && !i['done']);
      }
      if (what === 'schedules') {
        const v = readState(o.stateDir, `schedules/${thread(q.get('thread'))}.json`);
        return Array.isArray(v) ? v : [];
      }
      if (what === 'pr') {
        const key = q.get('key') ?? '';
        if (!PR_KEY.test(key)) throw new HttpError(400, 'invalid key');
        const s = readState(o.stateDir, 'hub.json') as {
          prOrigin?: Record<string, string>;
          prEnd?: Record<string, string>;
        };
        if (!s) throw new HttpError(503, 'hub state not readable');
        return { origin: s.prOrigin?.[key], end: s.prEnd?.[key] };
      }
      throw new HttpError(404, 'not found');
    },
  };
}

export type HubTools = ReturnType<typeof makeHubTools>;
