// The drop endpoint (docs/architecture/design.md section 13): token-authenticated streaming upload/put, cookie-authenticated listing and download.
// The folder of a request comes only from signed token claims, never from a client path.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DropConfig } from './config.ts';
import { signToken, verifyToken } from './tokens.ts';
import type { TokenClaims } from './tokens.ts';
import { makeLogGate } from '../util/log-dedupe.ts';
import { nullLogger } from '../util/logger.ts';
import type { Logger } from '../util/logger.ts';
import { readJson, writeJsonAtomic } from '../util/store.ts';
import { isReservedName, sanitizeFileName } from '../util/folder-name.ts';

export type Kind = 'in' | 'out';
export interface StatInfo {
  bsize: number | bigint;
  blocks: number | bigint;
  bavail: number | bigint;
}
export interface DropServerOptions {
  config: DropConfig;
  secret: Buffer | string;
  now?: () => number;
  statfs?: (p: string) => Promise<StatInfo>;
  /** Where consumed upload-token ids are kept until they expire, so single-use survives a restart. */
  usedFile?: string;
  /** Unexpected (non-HttpError) failures; default no-op. */
  log?: Logger;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const CLIENT_ABORT = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ECONNABORTED', 'EPIPE']);
const THREAD_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_COOKIE = 'drop_session';
const eq = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** A single path segment that cannot escape, name a device, or hit an alternate stream. */
export function isSafeSegment(s: string): boolean {
  return (
    s !== '' &&
    s.length <= 255 &&
    !/[\u0000-\u001f\u007f\\/:*?"<>|]/.test(s) &&
    !/[. ]$/.test(s) &&
    s !== '.' &&
    s !== '..' &&
    !isReservedName(s)
  );
}

export function createDropServer(o: DropServerOptions): http.Server {
  const cfg = o.config;
  if (!cfg.devInsecureLoopback && !(cfg.tlsCert && cfg.tlsKey)) throw new Error('drop: TLS cert/key required');
  if (cfg.devInsecureLoopback && cfg.host !== '127.0.0.1') throw new Error('drop: dev mode binds 127.0.0.1 only');
  const now = o.now ?? Date.now;
  const statfs = o.statfs ?? ((p: string) => fs.promises.statfs(p));
  // Session cookies use a key derived from the secret so a cookie can never pass as a token.
  const sessionKey = crypto.createHmac('sha256', o.secret).update('drop-session').digest();
  const log = o.log ?? nullLogger;
  const used = new Map<string, number>(
    Object.entries((o.usedFile && readJson<Record<string, number>>(o.usedFile)) || {}),
  ); // jti -> exp, single-use for upload/put
  const hits = new Map<string, number[]>();

  const inflight = new Set<string>(); // jtis with an upload in progress: concurrent reuse is refused
  // Single use: a token is held while its upload runs and only burned by commit() once the file is stored; release() frees it for a retry.
  const claim = (c: TokenClaims): boolean => {
    const t = now();
    for (const [j, e] of used) if (e <= t) used.delete(j);
    if (used.has(c.jti) || inflight.has(c.jti)) return false;
    inflight.add(c.jti);
    return true;
  };
  const release = (c: TokenClaims): void => void inflight.delete(c.jti);
  const commit = (c: TokenClaims): void => {
    inflight.delete(c.jti);
    used.set(c.jti, c.exp);
    try {
      if (o.usedFile) writeJsonAtomic(o.usedFile, Object.fromEntries(used));
    } catch (e) {
      log.warn('drop: could not persist used token', { detail: e }); // the file is stored; the token stays burned for this process
    }
  };
  // Counts only requests that passed validation (see receive), and forgets a thread whose window is empty.
  const rateOk = (thread: string): boolean => {
    const t = now();
    const arr = (hits.get(thread) ?? []).filter((x) => x > t - cfg.uploadRate.windowMs);
    if (arr.length) hits.set(thread, arr);
    else hits.delete(thread);
    return arr.length < cfg.uploadRate.max;
  };
  const rateHit = (thread: string): void => void hits.set(thread, [...(hits.get(thread) ?? []), now()]);

  const baseHeaders = (): Record<string, string> => ({
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': 'sandbox',
  });
  const send = (
    res: http.ServerResponse,
    status: number,
    body: unknown,
    extra: http.OutgoingHttpHeaders = {},
  ): void => {
    const text = JSON.stringify(body);
    res.writeHead(status, { ...baseHeaders(), 'Content-Type': 'application/json; charset=utf-8', ...extra });
    res.end(text);
  };
  const cors = (req: http.IncomingMessage): Record<string, string> => {
    const origin = req.headers.origin;
    return origin && cfg.allowedOrigins.includes(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' }
      : {};
  };
  const requireOrigin = (req: http.IncomingMessage): string => {
    const origin = req.headers.origin;
    if (!origin || !cfg.allowedOrigins.includes(origin)) throw new HttpError(403, 'origin not allowed');
    return origin;
  };
  const tokenOf = (req: http.IncomingMessage): string => {
    const a = req.headers.authorization;
    const x = req.headers['x-drop-token'];
    const t = a?.startsWith('Bearer ') ? a.slice(7).trim() : typeof x === 'string' ? x : '';
    if (!t) throw new HttpError(401, 'token required');
    return t;
  };
  const claimsFor = (req: http.IncomingMessage, op: TokenClaims['op']): TokenClaims => {
    const c = verifyToken(tokenOf(req), o.secret, now());
    if (!c || c.op !== op) throw new HttpError(401, 'invalid token');
    if (!THREAD_RE.test(c.thread) || !isSafeSegment(c.folder)) throw new HttpError(401, 'invalid token');
    return c;
  };

  // Canonical path of in|out/<folder> inside the root; refuses links and anything that resolves elsewhere.
  async function resolveDir(kind: Kind, folder: string, create: boolean): Promise<string | undefined> {
    if (!isSafeSegment(folder)) throw new HttpError(403, 'bad folder');
    const realBase = await fs.promises.realpath(path.join(cfg.root, kind));
    const dir = path.join(realBase, folder);
    if (create) await fs.promises.mkdir(dir, { recursive: true });
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new HttpError(403, 'refused');
    if (!eq(await fs.promises.realpath(dir), dir)) throw new HttpError(403, 'refused');
    return dir;
  }

  async function checkFloor(size: number): Promise<void> {
    const s = await statfs(cfg.root);
    const bs = Number(s.bsize);
    const total = Number(s.blocks) * bs;
    if (Number(s.bavail) * bs - size < cfg.freeFloor * total) throw new HttpError(507, 'not enough free disk space');
  }

  async function receive(req: http.IncomingMessage, kind: Kind, c: TokenClaims): Promise<unknown> {
    const { size, sha256 } = c;
    // A browser upload token carries no sha256 (the browser would have to hash a multi-GB file in memory): the digest is computed here while receiving and returned.
    const wantHash = sha256 === undefined && kind === 'in' ? undefined : (sha256 ?? '');
    if (
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      (wantHash !== undefined && !/^[0-9a-f]{64}$/i.test(wantHash))
    )
      throw new HttpError(401, 'token lacks size/sha256');
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) !== size)
      throw new HttpError(Number(declared) > size ? 413 : 400, 'size mismatch');
    // Every check before anything is created on disk: a refused request must leave no folder behind.
    if (!isSafeSegment(c.folder)) throw new HttpError(403, 'bad folder');
    await checkFloor(size);
    if (kind === 'in' && !rateOk(c.thread)) throw new HttpError(429, 'too many uploads');
    if (!claim(c)) throw new HttpError(401, 'token already used');
    // counted in the same synchronous step as the check: parallel uploads cannot all pass rateOk before any is recorded
    if (kind === 'in') rateHit(c.thread);
    let dir: string | undefined;
    try {
      dir = await resolveDir(kind, c.folder, true);
      if (!dir) throw new HttpError(500, 'no folder');
    } catch (e) {
      release(c);
      throw e;
    }
    const tmp = path.join(dir, `.upload-${crypto.randomBytes(8).toString('hex')}.part`);
    const hash = crypto.createHash('sha256');
    let n = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        n += chunk.length;
        if (n > size) return cb(new HttpError(413, 'size exceeded'));
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    const ws = fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    const cleanup = async (): Promise<void> => {
      if (!ws.closed) await new Promise<void>((r) => (ws.destroy(), ws.once('close', () => r())));
      await fs.promises.rm(tmp, { force: true, maxRetries: 3, retryDelay: 25 });
    };
    try {
      await pipeline(req, counter, ws);
      if (n !== size) throw new HttpError(400, 'size mismatch');
      const digest = hash.digest('hex');
      if (wantHash !== undefined && digest !== wantHash.toLowerCase()) throw new HttpError(422, 'sha256 mismatch');
      const want = sanitizeFileName(c.name ?? 'file');
      const ext = path.extname(want);
      const stem = want.slice(0, want.length - ext.length);
      let name = want;
      let final = path.join(dir, name);
      // link() fails with EEXIST instead of overwriting, so the name is claimed atomically.
      for (let i = 0; ; i++) {
        try {
          await fs.promises.link(tmp, final);
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
          name = `${stem}-${now()}${i ? `-${i}` : ''}${ext}`;
          final = path.join(dir, name);
        }
      }
      commit(c); // the file is stored: burn the token before anything that could fail
      await fs.promises.rm(tmp, { force: true }).catch(() => {}); // best-effort; the sweep reaps leftovers
      log.info('drop: stored', { kind, thread: c.thread, folder: c.folder, name, size, jti: c.jti });
      return { path: final, size, sha256: digest, name, folder: c.folder };
    } catch (e) {
      release(c);
      await cleanup().catch(() => {}); // a cleanup failure must not mask the original error
      if (e instanceof HttpError) throw e;
      // a client that hung up is a client fault; anything else (ENOSPC, EIO, EPERM) is ours and becomes a 500
      if (CLIENT_ABORT.has((e as NodeJS.ErrnoException).code ?? ''))
        throw new HttpError(400, 'upload aborted by the client');
      throw e;
    }
  }

  async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const parts: Buffer[] = [];
    let n = 0;
    for await (const ch of req) {
      n += (ch as Buffer).length;
      if (n > 8192) throw new HttpError(413, 'body too large');
      parts.push(ch as Buffer);
    }
    try {
      const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (v && typeof v === 'object') return v as Record<string, unknown>;
    } catch {
      /* fall through */
    }
    throw new HttpError(400, 'bad json');
  }

  function sessionClaims(req: http.IncomingMessage, thread: string): TokenClaims {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const i = part.indexOf('=');
      if (part.slice(0, i).trim() !== SESSION_COOKIE) continue;
      const c = verifyToken(part.slice(i + 1).trim(), sessionKey, now());
      if (c && c.op === 'read' && c.thread === thread && isSafeSegment(c.folder)) return c;
    }
    throw new HttpError(401, 'no session');
  }

  const esc = (s: string): string => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

  async function list(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    thread: string,
    kind: Kind,
  ): Promise<void> {
    const c = sessionClaims(req, thread);
    const dir = await resolveDir(kind, c.folder, false);
    const files: { name: string; size: number; mtime: number }[] = [];
    if (dir) {
      for (const name of await fs.promises.readdir(dir)) {
        if (name.startsWith('.upload-')) continue;
        const st = await fs.promises.lstat(path.join(dir, name)).catch(() => undefined);
        if (st && st.isFile() && !st.isSymbolicLink()) files.push({ name, size: st.size, mtime: st.mtimeMs });
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    if (url.searchParams.get('format') === 'json' || (req.headers.accept ?? '').includes('application/json'))
      return send(res, 200, { thread, kind, folder: c.folder, files });
    const rows = files
      .map(
        (f) =>
          `<li><a href="/file/${thread}/${kind}/${encodeURIComponent(f.name)}">${esc(f.name)}</a> (${f.size} bytes)</li>`,
      )
      .join('');
    res.writeHead(200, {
      ...baseHeaders(),
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox allow-downloads",
      'Content-Type': 'text/html; charset=utf-8',
    });
    res.end(
      `<!doctype html><meta charset="utf-8"><title>${esc(kind)}\\${esc(c.folder)}</title><h1>${esc(kind)}\\${esc(c.folder)}</h1><ul>${rows}</ul>`,
    );
  }

  async function download(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    thread: string,
    kind: Kind,
    name: string,
  ): Promise<void> {
    const c = sessionClaims(req, thread);
    if (!isSafeSegment(name)) throw new HttpError(400, 'bad name');
    const dir = await resolveDir(kind, c.folder, false);
    if (!dir) throw new HttpError(404, 'not found');
    const file = path.join(dir, name);
    const st = await fs.promises.lstat(file).catch(() => undefined);
    if (!st) throw new HttpError(404, 'not found');
    if (st.isSymbolicLink() || !st.isFile() || !eq(await fs.promises.realpath(file), file))
      throw new HttpError(403, 'refused');
    // Open once, then check what was opened is the file that was checked (a link swapped in meanwhile has another identity).
    const fh = await fs.promises.open(file, 'r');
    const st2 = await fh.stat().catch(() => undefined);
    if (!st2 || !st2.isFile() || (st.ino && st2.ino && (st.ino !== st2.ino || st.dev !== st2.dev))) {
      await fh.close();
      throw new HttpError(403, 'refused');
    }
    const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    res.writeHead(200, {
      ...baseHeaders(),
      'Content-Type': 'application/octet-stream',
      'Content-Length': st2.size,
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    });
    try {
      await pipeline(fh.createReadStream(), res); // closes fh when done
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (!CLIENT_ABORT.has(code)) throw e;
    }
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://drop.invalid');
    let seg: string[];
    try {
      seg = url.pathname.split('/').slice(1).map(decodeURIComponent);
    } catch {
      throw new HttpError(400, 'bad url');
    }
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      requireOrigin(req);
      res.writeHead(204, {
        ...cors(req),
        'Access-Control-Allow-Methods': 'GET, POST',
        'Access-Control-Allow-Headers': 'Authorization, X-Drop-Token, Content-Type',
        'Access-Control-Max-Age': '600',
      });
      return void res.end();
    }
    if (method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });
    if (method === 'POST' && url.pathname === '/upload') {
      const origin = requireOrigin(req);
      const c = claimsFor(req, 'upload');
      if (c.origin !== origin) throw new HttpError(403, 'origin not allowed');
      const { name, size, sha256, folder } = (await receive(req, 'in', c)) as Record<string, unknown>;
      return send(res, 200, { name, size, sha256, folder }, cors(req)); // no filesystem path to the browser
    }
    if (method === 'POST' && url.pathname === '/put') {
      return send(res, 200, await receive(req, 'out', claimsFor(req, 'put')));
    }
    if (method === 'POST' && url.pathname === '/session') {
      requireOrigin(req);
      const body = await readJsonBody(req);
      const c = typeof body.token === 'string' ? verifyToken(body.token, o.secret, now()) : null;
      if (!c || c.op !== 'read' || !THREAD_RE.test(c.thread) || !isSafeSegment(c.folder))
        throw new HttpError(401, 'invalid token');
      if (!claim(c)) throw new HttpError(401, 'token already used'); // a read token mints one cookie only
      commit(c);
      log.info('drop: session minted', { thread: c.thread, folder: c.folder, jti: c.jti });
      const exp = now() + cfg.sessionTtlMs; // the single-use read token only gates minting; the session lasts sessionTtlMs
      const value = signToken({ op: 'read', thread: c.thread, folder: c.folder, exp, jti: c.jti }, sessionKey);
      const attrs = `HttpOnly; SameSite=Strict${cfg.devInsecureLoopback ? '' : '; Secure'}; Max-Age=${Math.floor((exp - now()) / 1000)}`;
      return send(
        res,
        200,
        { ok: true, folder: c.folder, expiresAt: exp },
        {
          ...cors(req),
          'Set-Cookie': [
            `${SESSION_COOKIE}=${value}; Path=/list/${c.thread}; ${attrs}`,
            `${SESSION_COOKIE}=${value}; Path=/file/${c.thread}; ${attrs}`,
          ],
        },
      );
    }
    if (method === 'GET' && seg[0] === 'list' && seg.length === 3) {
      const [, thread = '', kind = ''] = seg;
      if (!THREAD_RE.test(thread) || (kind !== 'in' && kind !== 'out')) throw new HttpError(404, 'not found');
      return list(req, res, url, thread, kind);
    }
    if (method === 'GET' && seg[0] === 'file' && seg.length === 4) {
      const [, thread = '', kind = '', name = ''] = seg;
      if (!THREAD_RE.test(thread) || (kind !== 'in' && kind !== 'out')) throw new HttpError(404, 'not found');
      return download(req, res, thread, kind, name);
    }
    throw new HttpError(404, 'not found');
  }

  const logRefusal = makeLogGate(now); // every refusal: once per status, reason and address per minute
  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    route(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      {
        // every refusal is logged (the log is the operator's view); repeats are gated, server errors never
        try {
          const addr = req.socket.remoteAddress ?? '';
          if (status >= 500 || logRefusal(`${status} ${(e as Error).message} ${addr}`)) {
            // pathname only: the query string may carry a token
            const where = {
              method: req.method,
              path: new URL(req.url ?? '/', 'http://drop.invalid').pathname,
              status,
              addr,
            };
            if (e instanceof HttpError && status < 500)
              log.warn('drop: request refused', { ...where, reason: e.message });
            else log.error('drop: request failed', { ...where, detail: e });
          }
        } catch {
          /* logging must not break the reply */
        }
      }
      if (res.headersSent) return void res.destroy();
      const headers: http.OutgoingHttpHeaders = { ...cors(req) };
      if (status === 413 || status === 507 || status === 429) headers.Connection = 'close';
      send(res, status, { error: e instanceof HttpError ? e.message : 'internal error' }, headers);
      if (headers.Connection) res.once('finish', () => req.destroy());
    });
  };
  const server =
    cfg.tlsCert && cfg.tlsKey
      ? https.createServer({ cert: fs.readFileSync(cfg.tlsCert), key: fs.readFileSync(cfg.tlsKey) }, handler)
      : http.createServer(handler);
  server.requestTimeout = 0; // uploads have no size cap; the idle timeout below stops stalled clients
  server.setTimeout(120_000);
  return server;
}
