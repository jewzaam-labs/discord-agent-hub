import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { validateSettings } from './public/settings.js';
import { hostStats } from '../util/host-stats.ts';
import { VoiceError } from '../service/types.ts';
import { MAX_PINS } from '../service/state.ts';
import type { HubApi, HubEvent } from '../service/types.ts';
import { RateLimit, MAX_AUDIO_BYTES, VOICE_RID } from '../service/media.ts';
import { makeLogGate } from '../util/log-dedupe.ts';
import type { HubTools } from './hubtools.ts';
import { HttpError, readBody, readJson, str } from './http.ts';
import { full } from '../util/errors.ts';
import type { Logger } from '../util/logger.ts';

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_SSE = 50;
const PING_MS = 20_000;

export interface ServerSettings {
  host: string;
  port: number;
  tlsCert?: string;
  tlsKey?: string;
  origin?: string;
  /** Port of the /hub-api listener; absent = no listener. */
  hubToolsPort?: number;
}

export interface ServerOptions {
  hub: HubApi;
  settings: ServerSettings;
  /** The single exception to HTTPS-only: loopback, plain HTTP, no TLS. */
  devInsecureLoopback?: boolean;
  publicDir?: string;
  /** Origin of the drop service, allowed in connect-src. */
  dropOrigin?: string;
  /** Bearer-token door for the hub scripts of a session that cannot reach the state folder (/hub-api/*). Absent = 404. */
  hubTools?: HubTools;
  now?: () => number;
  /** Unexpected request failures (method and path only; never query). */
  log?: Logger;
}

const STATIC: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/board.css': ['board.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/favicon.ico': ['favicon.svg', 'image/svg+xml'], // browsers ask for it by default; serve the same icon
  '/board.js': ['board.js', 'text/javascript; charset=utf-8'],
  '/format.js': ['format.js', 'text/javascript; charset=utf-8'],
  '/markdown.js': ['markdown.js', 'text/javascript; charset=utf-8'],
  '/order.js': ['order.js', 'text/javascript; charset=utf-8'],
  '/files.js': ['files.js', 'text/javascript; charset=utf-8'],
  '/imageview.js': ['imageview.js', 'text/javascript; charset=utf-8'],
  '/viewer.js': ['viewer.js', 'text/javascript; charset=utf-8'],
  '/groups.js': ['groups.js', 'text/javascript; charset=utf-8'],
  '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'],
  '/unread.js': ['unread.js', 'text/javascript; charset=utf-8'],
  '/pins.js': ['pins.js', 'text/javascript; charset=utf-8'],
  '/qtimer.js': ['qtimer.js', 'text/javascript; charset=utf-8'],
  '/tabdot.js': ['tabdot.js', 'text/javascript; charset=utf-8'],
  '/version.js': ['version.js', 'text/javascript; charset=utf-8'],
  '/host.js': ['host.js', 'text/javascript; charset=utf-8'],
  '/recstore.js': ['recstore.js', 'text/javascript; charset=utf-8'],
  '/voice.js': ['voice.js', 'text/javascript; charset=utf-8'],
};

// The answers object is keyed by the question text, so the key limit is the question limit.
const MAX_QUESTION = 2000;

const ID = /^[\w-]{1,64}$/;

function fit(v: string, max: number, what = 'field'): string {
  if (v.length > max) throw new HttpError(400, `${what} too long (max ${max})`);
  return v;
}

function bool(v: unknown): boolean {
  if (typeof v !== 'boolean') throw new HttpError(400, 'invalid field');
  return v;
}

export function createServer(o: ServerOptions) {
  const { hub } = o;
  const dev = o.devInsecureLoopback === true;
  const now = o.now ?? Date.now;
  let tls: https.ServerOptions | undefined;
  if (!dev) {
    if (!o.settings.tlsCert || !o.settings.tlsKey) {
      throw new Error(
        'HTTPS is required: set board.tlsCert and board.tlsKey (or use --dev-insecure-loopback on 127.0.0.1)',
      );
    }
    if (!o.settings.origin)
      throw new Error(
        'board.origin is required (the exact https origin users open, e.g. https://hub.example:8443) unless --dev-insecure-loopback',
      );
    tls = { cert: fs.readFileSync(o.settings.tlsCert), key: fs.readFileSync(o.settings.tlsKey) };
  }
  const host = dev ? '127.0.0.1' : o.settings.host;
  const publicDir = o.publicDir ?? path.resolve(import.meta.dirname, 'public');
  let port = o.settings.port;
  let hubPort: number | undefined;

  const connect = ["'self'", o.dropOrigin].filter(Boolean).join(' ');
  // style-src allows inline styles because the board sets style attributes; scripts stay external-only.
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src ${connect}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');

  const uploadLimit = new RateLimit(30, 10 * 60_000, now);
  const hubToolsLimit = new RateLimit(30, 60_000, now); // refused bearer attempts per source
  const alertLimit = new RateLimit(30, 60_000, now); // Alertmanager groups and repeats; 30 a minute per source is far above its rate
  const pingLimit = new RateLimit(120, 60_000, now); // recording start/stop/heartbeat pings: one heartbeat per 30 s is the norm
  const decodeSegment = (s: string): string => {
    try {
      return decodeURIComponent(s);
    } catch {
      throw new HttpError(400, 'bad url');
    }
  };
  let streams = 0;
  // distinct failures on one path must each log: the gate key carries a bounded slice of the cause
  const errKey = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 80);
  // Anything a client can trigger repeatedly is logged at most once a minute per key (status and address, stream cap, path).
  const logRefusal = makeLogGate(now);

  const allowedOrigins = (): string[] =>
    dev ? [`http://127.0.0.1:${port}`, `http://localhost:${port}`] : [o.settings.origin!];

  function send(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string | string[]> = {},
  ) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
      ...headers,
    });
    res.end(data);
  }

  async function requireThread(id: unknown): Promise<string> {
    const t = str(id, 64);
    if (!ID.test(t)) throw new HttpError(400, 'invalid thread');
    if (t !== 'main' && !hub.hasThread(t)) throw new HttpError(404, 'unknown thread');
    return t;
  }

  function events(req: http.IncomingMessage, res: http.ServerResponse) {
    if (streams >= MAX_SSE) {
      if (logRefusal('sse cap')) o.log?.warn('sse refused: stream cap reached', { streams, max: MAX_SSE });
      return send(res, 503, { error: 'too many streams' });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let closed = false;
    const write = (s: string) => {
      if (closed) return;
      if (res.writableLength > 1024 * 1024) {
        if (logRefusal('sse backpressure')) o.log?.warn('sse stopped: client not reading (backpressure)', { streams });
        return stop(); // client is not reading
      }
      res.write(s);
    };
    const emit = (e: HubEvent) => {
      if (e.type === 'state') write(`event: state\ndata: ${JSON.stringify(e.state)}\n\n`);
      else if (e.type === 'chat') write(`event: chat\ndata: ${JSON.stringify(e.message)}\n\n`);
      else if (e.type === 'prefs')
        write(`event: prefs
data: ${JSON.stringify(e.prefs)}

`);
      else write(`event: typing\ndata: ${JSON.stringify({ threadId: e.threadId, on: e.on })}\n\n`);
    };
    const unsub = hub.subscribe(emit);
    streams++; // only once subscribed: a throwing subscribe must not leak a stream slot
    const timer = setInterval(() => {
      write(': ping\n\n');
    }, PING_MS);
    timer.unref();
    function stop() {
      if (closed) return;
      closed = true;
      streams--;
      clearInterval(timer);
      unsub();
      res.end();
    }
    req.on('close', stop);
    emit({ type: 'state', state: hub.snapshot() });
    emit({ type: 'prefs', prefs: hub.prefs() });
  }

  // Files on chat messages: only the allowlisted types (src/util/files.ts EXT, plus the hub's .gz), never more than the upload cap, always sandboxed
  // (an SVG or HTML cannot run script). Images, text and pdf/mp4 open inline; csv and zip are downloads. ?dl=1 forces a download.
  const FILE_TYPES: Record<string, [string, boolean]> = {
    '.png': ['image/png', true],
    '.jpg': ['image/jpeg', true],
    '.jpeg': ['image/jpeg', true],
    '.gif': ['image/gif', true],
    '.webp': ['image/webp', true],
    '.txt': ['text/plain; charset=utf-8', true],
    '.md': ['text/plain; charset=utf-8', true],
    '.log': ['text/plain; charset=utf-8', true],
    '.json': ['application/json; charset=utf-8', true],
    '.csv': ['text/csv; charset=utf-8', false],
    '.pdf': ['application/pdf', true],
    '.mp4': ['video/mp4', true],
    '.zip': ['application/zip', false],
    '.gz': ['application/gzip', false], // the hub's gzip copy of an oversize file
  };
  /** A recording can be gigabytes: streamed, always a download. */
  function serveStream(res: http.ServerResponse, a: { path: string; name: string; type: string }): void {
    let size: number;
    try {
      size = fs.statSync(a.path).size;
    } catch (e) {
      // ENOENT is the normal 404; another failure is logged once a minute per recording, not per playback attempt
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && logRefusal(`stat ${a.path}`))
        o.log?.error('voice', { detail: full(e) });
      throw new HttpError(404, 'this recording no longer exists (it was transcribed, discarded or deleted)');
    }
    res.writeHead(200, {
      'Content-Type': a.type,
      'Content-Length': size,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`,
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    const rs = fs.createReadStream(a.path);
    rs.on('error', (e) => {
      // headers are out already: the client sees a cut download, the log says why
      if (logRefusal(`500 ${a.name}`)) o.log?.error('voice', { detail: full(e) });
      res.destroy();
    });
    rs.pipe(res);
  }
  function serveChatFile(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    f: { path: string; name: string } | { error: string },
    download: boolean,
  ): void {
    if ('error' in f) throw new HttpError(404, f.error);
    const kind = FILE_TYPES[path.extname(f.path).toLowerCase()];
    if (!kind) throw new HttpError(404, `${f.name}: this file type cannot be served`);
    let data: Buffer;
    try {
      const size = fs.statSync(f.path).size;
      if (size > MAX_UPLOAD_BYTES) throw new HttpError(404, `${f.name} is over 20 MiB: fetch it from the drop`);
      data = fs.readFileSync(f.path);
    } catch (e) {
      throw e instanceof HttpError ? e : new HttpError(404, `${f.name} could not be read`);
    }
    const name = encodeURIComponent(f.name).replace(/['()]/g, escape);
    const headers: Record<string, string | number> = {
      'Content-Type': kind[0],
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `${kind[1] && !download ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`,
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    };
    // one byte range (mobile browsers need it to play or seek a video)
    const r = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (r && (r[1] || r[2])) {
      const start = r[1] ? Number(r[1]) : Math.max(0, data.length - Number(r[2]));
      const end = r[1] && r[2] ? Math.min(Number(r[2]), data.length - 1) : data.length - 1;
      if (start >= data.length || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': end - start + 1,
      });
      res.end(data.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': data.length });
    res.end(data);
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const method = req.method ?? 'GET';
    const source = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');

    if (method === 'GET' && p in STATIC) {
      const [file, type] = STATIC[p]!;
      let data: Buffer;
      try {
        data = fs.readFileSync(path.join(publicDir, file));
      } catch {
        throw new HttpError(404, 'not found');
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-cache' });
      res.end(data);
      return;
    }
    // liveness (always 200 while the process serves) with the dependency states; readiness is 503 while one is down
    if (method === 'GET' && (p === '/healthz' || p === '/readyz')) {
      const h = hub.snapshot().health;
      const ready = h.runner && h.drop !== false;
      if (p === '/healthz') return send(res, 200, { ok: true, ...h });
      return send(res, ready ? 200 : 503, { ready, ...h });
    }

    // POST /api/alert is exempt from the Origin check: Alertmanager sends no Origin. It is only a doorbell that
    // triggers a Prometheus read; the request body is never used. Tailnet-only and rate limited.
    if (method === 'POST' && p !== '/api/alert') {
      const origin = req.headers.origin;
      if (typeof origin !== 'string' || !allowedOrigins().includes(origin)) throw new HttpError(403, 'bad origin');
    }

    if (!p.startsWith('/api/')) throw new HttpError(404, 'not found');

    if (method === 'GET') {
      if (p === '/api/me') return send(res, 200, { ok: true });
      if (p === '/api/state') return send(res, 200, hub.snapshot());
      if (p === '/api/prefs') return send(res, 200, hub.prefs());
      if (p === '/api/host') return send(res, 200, hostStats()); // CPU and memory of this machine, polled by the board
      if (p === '/api/host/procs') return send(res, 200, await hub.hostProcs()); // top consumers per thread, read when a CPU or MEM popup opens
      if (p === '/api/events') return events(req, res);
      const fm = /^\/api\/file\/([^/]+)\/([^/]+)\/(\d{1,3})$/.exec(p);
      if (fm)
        return serveChatFile(
          req,
          res,
          hub.chatFile(await requireThread(decodeSegment(fm[1]!)), decodeSegment(fm[2]!), Number(fm[3])),
          url.searchParams.get('dl') === '1',
        );
      if (p === '/api/voice/audio') {
        const rid = url.searchParams.get('rid') ?? '';
        if (!VOICE_RID.test(rid)) throw new HttpError(400, 'invalid recording id');
        const a = await hub.voiceAudio(await requireThread(url.searchParams.get('threadId')), rid).catch((e) => {
          throw e instanceof VoiceError ? new HttpError(e.status, e.message) : e;
        });
        if ('error' in a) throw new HttpError(a.status, a.error);
        return serveStream(res, a);
      }
      const m = /^\/api\/chat\/([^/]+)$/.exec(p);
      if (m) return send(res, 200, hub.history(await requireThread(decodeSegment(m[1]!))));
      throw new HttpError(404, 'not found');
    }
    if (method !== 'POST') throw new HttpError(404, 'not found');

    if (p === '/api/alert') {
      if (!hub.alertsConfigured?.()) throw new HttpError(404, 'alerts are not configured'); // first: an unconfigured hub answers 404 whatever the request looks like
      if (!alertLimit.take(source)) throw new HttpError(429, 'rate limit');
      const ct = req.headers['content-type'];
      if (ct && !/json/i.test(ct)) throw new HttpError(415, 'json expected');
      const body = await readBody(req, 1024 * 1024);
      const text = body.toString('utf8');
      if (text.trim()) {
        try {
          JSON.parse(text);
        } catch {
          throw new HttpError(400, 'invalid json');
        }
      }
      if (!hub.alertsDoorbell?.()) throw new HttpError(404, 'alerts are not configured');
      return send(res, 200, { ok: true });
    }

    if (
      p === '/api/voice/part' ||
      p === '/api/voice/finish' ||
      p === '/api/voice/drop' ||
      p === '/api/voice/start' ||
      p === '/api/voice/stop'
    ) {
      const threadId = await requireThread(url.searchParams.get('threadId'));
      const rid = url.searchParams.get('rid') ?? '';
      if (!VOICE_RID.test(rid)) throw new HttpError(400, 'invalid recording id');
      const num = (k: string): number => {
        const v = url.searchParams.get(k) ?? '';
        if (!/^\d{1,4}$/.test(v)) throw new HttpError(400, 'invalid ' + k);
        return Number(v);
      };
      try {
        if (p === '/api/voice/start' || p === '/api/voice/stop') {
          if (!pingLimit.take(source)) throw new HttpError(429, 'rate limit');
          await (p === '/api/voice/start' ? hub.voiceStart(threadId, rid) : hub.voiceStop(threadId, rid));
          return send(res, 200, { ok: true });
        }
        if (p === '/api/voice/part') {
          const n = num('n');
          const body = await readBody(req, MAX_AUDIO_BYTES).catch((e) => {
            throw e instanceof HttpError && e.status === 413 ? new HttpError(413, 'audio too large (limit 25 MB)') : e;
          });
          if (body.length === 0) throw new HttpError(400, 'empty body');
          await hub.voicePart(threadId, rid, n, body);
          return send(res, 200, { ok: true });
        }
        if (p === '/api/voice/finish') {
          await hub.voiceFinish(threadId, rid, num('parts'));
          return send(res, 202, { ok: true });
        }
        await hub.voiceDrop(threadId, rid);
        return send(res, 200, { ok: true });
      } catch (e) {
        throw e instanceof VoiceError ? new HttpError(e.status, e.message) : e;
      }
    }

    if (p === '/api/voice' || p === '/api/upload') {
      const voice = p === '/api/voice';
      const threadId = await requireThread(url.searchParams.get('threadId'));
      const name = voice ? '' : str(url.searchParams.get('name'), 255);
      if (!voice && !uploadLimit.canTake(source)) throw new HttpError(429, 'rate limit'); // before the body is read; consumed once accepted
      const body = await readBody(req, voice ? MAX_AUDIO_BYTES : MAX_UPLOAD_BYTES).catch((e) => {
        throw voice && e instanceof HttpError && e.status === 413
          ? new HttpError(413, 'audio too large (limit 25 MB)')
          : e;
      });
      if (body.length === 0) throw new HttpError(400, 'empty body');
      if (voice) {
        try {
          await hub.voice(threadId, body); // sniffing and the rate limit live in the hub
        } catch (e) {
          throw e instanceof VoiceError ? new HttpError(e.status, e.message) : e;
        }
        return send(res, 200, { ok: true });
      }
      if (!uploadLimit.take(source)) throw new HttpError(429, 'rate limit'); // concurrent uploads can pass the early check
      try {
        return send(res, 200, await hub.saveUpload(threadId, name, body));
      } catch (e) {
        uploadLimit.refund(source); // a failed save costs no quota
        throw e;
      }
    }

    const b = await readJson(req);
    if (p === '/api/send') {
      const threadId = await requireThread(b.threadId);
      const text = str(b.text, 100_000);
      let attachments: string[] | undefined;
      if (b.attachments !== undefined) {
        if (!Array.isArray(b.attachments) || b.attachments.length > 20) throw new HttpError(400, 'invalid attachments');
        attachments = b.attachments.map((a) => str(a, 1024));
      }
      const result = await hub.incoming({ threadId, text, origin: 'web', attachments });
      // delivered=false: nothing reached the session (the upload handles stay valid), so the board keeps the draft
      return send(res, 200, { ok: true, delivered: !(result.kind === 'text' && result.failed), result });
    }
    if (p === '/api/new') {
      const title = str(b.title, 100);
      if (!title.trim()) throw new HttpError(400, 'invalid title');
      return send(res, 200, await hub.newThreadFromBoard(title));
    }
    if (p === '/api/reopen') {
      const threadId = str(b.threadId, 64);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(threadId)) throw new HttpError(400, 'invalid threadId');
      return send(res, 200, await hub.reopen(threadId));
    }
    if (p === '/api/order') {
      // unknown ids are ignored (a thread may have closed meanwhile); malformed input is refused
      if (!Array.isArray(b.order) || b.order.length > 1000) throw new HttpError(400, 'invalid order');
      const ids = b.order.map((x) => str(x, 64));
      if (!ids.every((x) => ID.test(x) && x !== 'main') || new Set(ids).size !== ids.length)
        throw new HttpError(400, 'invalid order');
      hub.setOrder(ids);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/groups') {
      // the whole list at once; the hub drops closed or unknown threads
      if (!Array.isArray(b.groups) || b.groups.length > 100) throw new HttpError(400, 'invalid groups');
      const seen = new Set<string>();
      const groups = b.groups.map((g: unknown) => {
        const o = (typeof g === 'object' && g !== null ? g : {}) as Record<string, unknown>;
        const id = str(o.id, 64);
        const name = str(o.name, 40).trim();
        if (!ID.test(id) || !name || !Array.isArray(o.members) || o.members.length > 1000)
          throw new HttpError(400, 'invalid groups');
        const members = o.members.map((x) => str(x, 64));
        for (const x of [id, ...members.map((m) => '@' + m)]) {
          if (seen.has(x)) throw new HttpError(400, 'invalid groups');
          seen.add(x);
        }
        if (!members.every((x) => ID.test(x) && x !== 'main')) throw new HttpError(400, 'invalid groups');
        return { id, name, members };
      });
      hub.setGroups(groups);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/rename') {
      const threadId = await requireThread(b.threadId);
      if (threadId === 'main') throw new HttpError(400, 'invalid thread');
      const r = await hub.rename(threadId, str(b.name, 100));
      if (!r.ok) throw new HttpError(400, r.text);
      return send(res, 200, r);
    }
    if (p === '/api/review/dismiss' || p === '/api/review/restore') {
      const url = str(b.url, 200);
      if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/.test(url))
        throw new HttpError(400, 'invalid url');
      const act = {
        '/api/review/dismiss': hub.dismissReview,
        '/api/review/restore': hub.restoreReview,
      }[p]!;
      return send(res, 200, await act.call(hub, url));
    }
    if (p === '/api/inter-thread') {
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'invalid on');
      hub.setInterThread(b.on);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/idle-prep') {
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'invalid on');
      hub.setIdlePrep(b.on);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/prs/refresh') return send(res, 200, await hub.refreshPrs());
    if (p === '/api/answer') {
      const threadId = await requireThread(b.threadId);
      const a = b.answers;
      if (typeof a !== 'object' || a === null || Array.isArray(a)) throw new HttpError(400, 'invalid answers');
      const answers: Record<string, string> = {};
      // refused, never cut: a shortened answer would reach the session as if it were what the user typed
      for (const [k, v] of Object.entries(a))
        answers[fit(k, MAX_QUESTION, 'answer key')] = typeof v === 'string' ? fit(v, 5000, 'answer') : '';
      const requestId = str(b.requestId, 200);
      const ok = await hub.answer(threadId, requestId, answers);
      return send(res, 200, ok ? { ok } : { ok, expired: hub.questionExpired(threadId, requestId) });
    }
    if (p === '/api/prefs') {
      const s = validateSettings(b);
      if (!s) throw new HttpError(400, 'invalid settings');
      hub.setSettings(s);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/read') {
      const threadId = await requireThread(b.threadId);
      const upTo = b.upTo === null ? null : str(b.upTo, 64);
      if (b.force !== undefined && typeof b.force !== 'boolean') throw new HttpError(400, 'invalid field');
      if (!hub.markRead(threadId, upTo, b.force === true)) throw new HttpError(404, 'unknown message');
      return send(res, 200, { ok: true });
    }
    if (p === '/api/pin') {
      const threadId = await requireThread(b.threadId);
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'invalid field');
      // the hub snapshots the message itself: no text from the client is stored
      const r = hub.setPin(threadId, str(b.msgId, 64), b.on);
      if (r === 'unknown') throw new HttpError(404, 'unknown message');
      if (r === 'full') throw new HttpError(409, `too many pins (max ${MAX_PINS})`);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/alarm/clear') {
      const threadId = await requireThread(b.threadId);
      if (typeof b.id !== 'number' || !Number.isInteger(b.id)) throw new HttpError(400, 'invalid field');
      if (!hub.clearAlarm(threadId, b.id)) throw new HttpError(404, 'unknown alarm');
      return send(res, 200, { ok: true });
    }
    if (p === '/api/stop') {
      await hub.stop(await requireThread(b.threadId));
      return send(res, 200, { ok: true });
    }
    let m = /^\/api\/schedule\/(\d{1,12})\/(cancel|restore)$/.exec(p);
    if (m) {
      const id = Number(m[1]);
      return send(res, 200, { ok: m[2] === 'cancel' ? hub.cancelSchedule(id) : hub.restoreSchedule(id) });
    }
    m = /^\/api\/todo\/(\d{1,12})\/done$/.exec(p);
    if (m) return send(res, 200, { ok: hub.setTodoDone(Number(m[1]), bool(b.done)) });
    if (p === '/api/drop-token') {
      const threadId = await requireThread(b.threadId);
      if (b.op !== 'upload' && b.op !== 'read') throw new HttpError(400, 'invalid op');
      let file: { name: string; size: number; sha256?: string } | undefined;
      if (b.file !== undefined) {
        const f = b.file as Record<string, unknown>;
        if (typeof f !== 'object' || f === null) throw new HttpError(400, 'invalid file');
        if (typeof f.size !== 'number' || !Number.isSafeInteger(f.size) || f.size < 0)
          throw new HttpError(400, 'invalid file');
        // optional: the drop hashes the stream itself (a browser cannot hash a multi-GB file in memory)
        const sha256 = f.sha256 === undefined ? undefined : str(f.sha256, 64);
        if (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)) throw new HttpError(400, 'invalid file');
        file = { name: str(f.name, 255), size: f.size, ...(sha256 && { sha256 }) };
      }
      if (b.op === 'upload' && !file) throw new HttpError(400, 'file required for upload');
      if (!hub.dropConfigured()) throw new HttpError(404, 'no drop configured');
      const t = hub.dropToken(threadId, b.op, file);
      if (!t) throw new HttpError(404, 'thread has no drop folder');
      return send(res, 200, t);
    }
    throw new HttpError(404, 'not found');
  }

  const refusalReason = new WeakMap<http.ServerResponse, string>(); // the HttpError message, for the 'web refused' log
  // One request wrapper (headers, refusal log, error mapping) for the board and the /hub-api listener; only the router differs.
  const makeHandler =
    (routeFn: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) =>
    (req: http.IncomingMessage, res: http.ServerResponse) => {
      res.setHeader('Content-Security-Policy', csp);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
      if (!(req.method === 'GET' && (req.url ?? '') in STATIC)) res.setHeader('Cache-Control', 'no-store');
      res.on('finish', () => {
        // every refusal is logged (the log is the operator's view); repeats per status and address are gated
        if (
          res.statusCode >= 400 &&
          (res.statusCode < 500 || refusalReason.has(res)) && // a 5xx the code chose (HttpError, e.g. 503) is a refusal; an unexpected 500 is logged as an error below
          logRefusal(`${res.statusCode} ${req.socket.remoteAddress ?? ''}`)
        )
          o.log?.warn('web refused', {
            status: res.statusCode,
            reason: refusalReason.get(res),
            method: req.method,
            path: (req.url ?? '').split('?')[0],
            addr: req.socket.remoteAddress ?? '',
          });
      });
      routeFn(req, res).catch((e: unknown) => {
        const path = (req.url ?? '').split('?')[0];
        if (res.headersSent) {
          // failed mid-response (SSE, streamed body): the client sees a cut connection, the log says why
          if (logRefusal(`500 ${path} ${errKey(e)}`))
            o.log?.error('request failed after headers were sent', { method: req.method, path, detail: full(e) });
          return res.destroy();
        }
        if (e instanceof HttpError) {
          refusalReason.set(res, e.message);
          // a file opened in a browser tab (Accept: text/html) gets a readable page, not raw JSON
          if (
            (path?.startsWith('/api/file/') || path === '/api/voice/audio') &&
            String(req.headers.accept).includes('text/html')
          ) {
            const msg = e.message;
            const html = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>File unavailable</title><body style="font:16px system-ui;padding:2em;max-width:36em"><h3>File unavailable</h3><p>${msg.replace(/[&<>]/g, (c) => '&#' + c.charCodeAt(0) + ';')}</p><p><a href="/">Open the board</a></p>`;
            res.writeHead(e.status, {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Length': Buffer.byteLength(html),
              'Content-Security-Policy': 'sandbox',
            });
            return res.end(html);
          }
          return send(res, e.status, { error: e.message });
        }
        if (logRefusal(`500 ${path} ${errKey(e)}`))
          o.log?.error('request failed', { method: req.method, path, detail: full(e) });
        send(res, 500, { error: 'internal error' });
      });
    };

  const handler = makeHandler(route);
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);

  // /hub-api lives on its own port (hubToolsPort) and nothing else does: sandboxes are admitted to that port only, never to the board's.
  // No browser here, so no Origin check: the bearer token is the only credential. A source over the limit is refused before its token is looked at.
  async function hubRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    const source = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (!p.startsWith('/hub-api/')) throw new HttpError(404, 'not found');
    if (!hubToolsLimit.canTake(source)) throw new HttpError(429, 'too many requests');
    if (!o.hubTools!.authorized(req)) {
      hubToolsLimit.take(source);
      throw new HttpError(401, 'bad token');
    }
    if (req.method === 'POST' && p === '/hub-api/inject') {
      await o.hubTools!.inject(req);
      return send(res, 202, { ok: true });
    }
    if (req.method === 'GET') return send(res, 200, o.hubTools!.read(p.slice('/hub-api/'.length), url.searchParams));
    throw new HttpError(404, 'not found');
  }
  const hubHandler = makeHandler(hubRoute);
  // A bind failure of the /hub-api port is fatal like the board's: a hub that looks up but cannot take its scripts would fail silently.
  const hubServer =
    o.hubTools && o.settings.hubToolsPort !== undefined
      ? tls
        ? https.createServer(tls, hubHandler)
        : http.createServer(hubHandler)
      : undefined;

  return {
    /** The /hub-api port actually bound (0 asks for any free port); undefined when it is off. */
    hubToolsPort: () => hubPort,
    listen(): Promise<{ host: string; port: number }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const a = server.address();
          if (a && typeof a === 'object') port = a.port;
          if (!hubServer) return resolve({ host, port });
          hubServer.once('error', reject);
          hubServer.listen(o.settings.hubToolsPort, host, () => {
            const h = hubServer.address();
            if (h && typeof h === 'object') hubPort = h.port;
            resolve({ host, port });
          });
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        hubServer?.close();
        hubServer?.closeAllConnections();
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
