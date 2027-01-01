// HTTP client for the runner (contract: discord-agent-runner docs/architecture/api.md). Never logs or exposes the token.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { isLoopbackHost } from '../config.ts';
import { RunnerError } from '../service/types.ts';
import type { RunnerEvent, RunnerPort, RunnerSession } from '../service/types.ts';
import { makeLogGate } from '../util/log-dedupe.ts';
import type { Logger } from '../util/logger.ts';

/** %APPDATA%\discord-agent-runner\token on Windows, ~/.config/discord-agent-runner/token elsewhere. */
export function defaultTokenFile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const base = env.APPDATA || path.win32.join(home, 'AppData', 'Roaming');
    return path.win32.join(base, 'discord-agent-runner', 'token');
  }
  return path.posix.join(home, '.config', 'discord-agent-runner', 'token');
}

/**
 * Hard ceiling on one file fetched from a session sandbox. The sandbox is an untrusted boundary and the bytes go to the hub's disk: this
 * bounds the damage of a runaway or hostile file. It is a disk-safety bound, not a policy: the hub's own limits (20 MiB attach, the drop
 * above it) decide what happens to any file below it.
 */
export const MAX_FETCH_BYTES = 1024 * 1024 * 1024;

export interface RunnerClientOptions {
  /** Test hook: replaces MAX_FETCH_BYTES. */
  maxFetchBytes?: number;
  url: string;
  /** Literal token (tests); otherwise read from tokenFile. */
  token?: string;
  tokenFile?: string;
  timeoutMs?: number; // per command, default 15 s
  sseIdleMs?: number; // silence on the event stream before it is dropped, default 90 s
  /** Optional sink for stream errors and the reason a stream closed (never carries the token). */
  log?: Logger;
}

const SSE_MAX = 4 * 1024 * 1024; // chars, per line buffer and per joined event

/** Incremental Server-Sent Events parser: feed text in any chunking, get one callback per dispatched event. */
export function sseParser(onData: (data: string, id: string | undefined) => void): (chunk: string) => void {
  let buf = '';
  let data: string[] = [];
  let id: string | undefined;
  let size = 0;
  const line = (l: string) => {
    if (l === '') {
      if (data.length) onData(data.join('\n'), id);
      data = [];
      size = 0; // the cap is per event
      return;
    }
    if (l.startsWith(':')) return;
    const i = l.indexOf(':');
    const field = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? '' : l.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      size += value.length;
      if (size > SSE_MAX) throw new RunnerError(0, 'event too large');
      data.push(value);
    } else if (field === 'id') id = value;
  };
  return (chunk) => {
    buf += chunk;
    if (buf.length > SSE_MAX) throw new RunnerError(0, 'event line too large');
    for (;;) {
      const m = /\r\n|\n|\r/.exec(buf);
      // a trailing \r may be the first half of \r\n
      if (!m || (m[0] === '\r' && m.index === buf.length - 1)) return;
      line(buf.slice(0, m.index));
      buf = buf.slice(m.index + m[0].length);
    }
  };
}

export class RunnerClient implements RunnerPort {
  private base: URL;
  private lib: typeof http | typeof https;
  private token?: string;
  private tokenFromFile = false; // a literal token stays; one read from the file is dropped on a 401 (it may have been rotated)
  private tokenFile: string;
  private timeoutMs: number;
  private sseIdleMs: number;
  private log?: Logger;
  private maxFetch: number;
  private healthGate = makeLogGate(Date.now);

  constructor(o: RunnerClientOptions) {
    this.base = new URL(o.url);
    if (this.base.protocol !== 'http:' && this.base.protocol !== 'https:')
      throw new Error('runner url must be http(s)');
    if (this.base.protocol === 'http:' && !isLoopbackHost(this.base.hostname))
      throw new Error('runner url must be https unless it is 127.0.0.1, ::1 or localhost');
    this.lib = this.base.protocol === 'https:' ? https : http;
    this.token = o.token;
    this.tokenFile = o.tokenFile ?? defaultTokenFile();
    this.timeoutMs = o.timeoutMs ?? 15_000;
    this.sseIdleMs = o.sseIdleMs ?? 90_000;
    this.log = o.log;
    this.maxFetch = o.maxFetchBytes ?? MAX_FETCH_BYTES;
  }

  private bearer(): string {
    if (!this.token) {
      try {
        this.token = fs.readFileSync(this.tokenFile, 'utf8').trim();
      } catch {
        throw new RunnerError(0, `cannot read runner token file ${this.tokenFile}`);
      }
      if (!this.token) throw new RunnerError(0, `runner token file ${this.tokenFile} is empty`);
      this.tokenFromFile = true;
    }
    return this.token;
  }

  private opts(method: string, p: string, auth: boolean, body?: string): http.RequestOptions {
    const headers: Record<string, string | number> = { Accept: 'application/json' };
    if (auth) headers.Authorization = `Bearer ${this.bearer()}`;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    return {
      method,
      hostname: this.base.hostname.replace(/^\[|\]$/g, ''),
      port: this.base.port,
      path: p,
      headers,
      timeout: this.timeoutMs,
    };
  }

  private errorFrom(status: number, text: string): RunnerError {
    if (status === 401 && this.tokenFromFile) {
      this.token = undefined; // the next request re-reads the token file
      this.tokenFromFile = false;
    }
    let msg = '';
    try {
      msg = String((JSON.parse(text) as { error?: unknown }).error ?? '');
    } catch {
      /* not JSON */
    }
    return new RunnerError(status, (msg || `HTTP ${status}`).slice(0, 300));
  }

  private async call(
    method: string,
    p: string,
    body?: unknown,
    auth = true,
  ): Promise<{ status: number; json: unknown }> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const opts = this.opts(method, p, auth, payload);
    return new Promise((resolve, reject) => {
      const req = this.lib.request(opts, (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 16 * 1024 * 1024) req.destroy(new RunnerError(0, 'runner response too large'));
          else parts.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status >= 400) return reject(this.errorFrom(status, text));
          let json: unknown = null;
          if (text) {
            try {
              json = JSON.parse(text);
            } catch {
              return reject(new RunnerError(status, 'runner returned invalid JSON'));
            }
          }
          resolve({ status, json });
        });
        res.on('error', (e) => reject(new RunnerError(0, e.message)));
      });
      req.on('timeout', () => req.destroy(new RunnerError(0, `runner request timed out after ${this.timeoutMs} ms`)));
      req.on('error', (e) => reject(e instanceof RunnerError ? e : new RunnerError(0, e.message)));
      req.end(payload);
    });
  }

  async health(): Promise<boolean> {
    try {
      const r = await this.call('GET', '/v1/health', undefined, false);
      return (r.json as { ok?: unknown } | null)?.ok === true;
    } catch (e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      if (this.healthGate(msg)) this.log?.warn('health probe failed', { detail: msg }); // the probe runs every 30 s: once a minute per distinct failure
      return false;
    }
  }

  async listSessions(): Promise<RunnerSession[]> {
    const r = await this.call('GET', '/v1/sessions');
    if (!Array.isArray(r.json)) throw new RunnerError(r.status, 'runner returned an unexpected session list');
    return r.json as RunnerSession[];
  }

  async putSession(
    key: string,
    body: { model: string; cwd: string; appendSystemPrompt?: string; sessionId?: string; backend?: 'claude' | 'local' },
  ): Promise<RunnerSession> {
    return (await this.call('PUT', `/v1/sessions/${encodeURIComponent(key)}`, body)).json as RunnerSession;
  }

  async send(key: string, text: string, attachments?: string[]): Promise<void> {
    await this.call('POST', `/v1/sessions/${encodeURIComponent(key)}/messages`, { text, attachments });
  }

  async answer(key: string, requestId: string, answers: Record<string, string>): Promise<void> {
    await this.call('POST', `/v1/sessions/${encodeURIComponent(key)}/answer`, { requestId, answers });
  }

  async expire(key: string, requestId: string, message: string): Promise<void> {
    await this.call('POST', `/v1/sessions/${encodeURIComponent(key)}/answer`, { requestId, expired: message });
  }

  async interrupt(key: string): Promise<void> {
    await this.call('POST', `/v1/sessions/${encodeURIComponent(key)}/interrupt`, {});
  }

  async stop(key: string): Promise<void> {
    await this.call('POST', `/v1/sessions/${encodeURIComponent(key)}/stop`, {});
  }

  async remove(key: string): Promise<void> {
    await this.call('DELETE', `/v1/sessions/${encodeURIComponent(key)}`);
  }

  async features(): Promise<{ files: boolean }> {
    const r = await this.call('GET', '/v1/health');
    return { files: (r.json as { files?: unknown } | null)?.files === true };
  }

  /** One request with a streamed body or response (file bytes). The timeout is idle time, not total time, so a big file may take long. */
  private stream(
    method: string,
    p: string,
    send: ((req: http.ClientRequest) => Promise<void>) | undefined,
    onOk: (res: http.IncomingMessage) => Promise<unknown>,
  ): Promise<unknown> {
    const o = this.opts(method, p, true);
    o.timeout = Math.max(this.timeoutMs, 60_000);
    return new Promise((resolve, reject) => {
      const req = this.lib.request(o, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 400) {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.length < 64 && parts.push(c));
          res.on('end', () => reject(this.errorFrom(status, Buffer.concat(parts).toString('utf8'))));
          res.on('error', () => reject(this.errorFrom(status, '')));
          return;
        }
        onOk(res).then(resolve, (e: unknown) =>
          reject(e instanceof RunnerError ? e : new RunnerError(0, (e as Error).message)),
        );
      });
      req.on('timeout', () => req.destroy(new RunnerError(0, 'runner request timed out')));
      req.on('error', (e) => reject(e instanceof RunnerError ? e : new RunnerError(0, e.message)));
      if (send) send(req).catch((e: unknown) => req.destroy(e as Error));
      else req.end();
    });
  }

  async upload(key: string, name: string, file: string): Promise<string> {
    const size = fs.statSync(file).size;
    const p = `/v1/sessions/${encodeURIComponent(key)}/upload?name=${encodeURIComponent(name)}`;
    const body = (await this.stream(
      'PUT',
      p,
      async (req) => {
        req.setHeader('Content-Type', 'application/octet-stream');
        req.setHeader('Content-Length', size);
        await pipeline(fs.createReadStream(file), req);
      },
      async (res) => {
        const parts: Buffer[] = [];
        for await (const c of res) parts.push(c as Buffer);
        return Buffer.concat(parts).toString('utf8');
      },
    )) as string;
    const r = JSON.parse(body) as { path?: unknown };
    if (typeof r.path !== 'string') throw new RunnerError(0, 'runner returned no upload path');
    return r.path;
  }

  async fetchFile(key: string, sandboxPath: string, dest: string, maxBytes?: number): Promise<void> {
    const limit = Math.min(this.maxFetch, maxBytes ?? Infinity);
    const p = `/v1/sessions/${encodeURIComponent(key)}/file?path=${encodeURIComponent(sandboxPath)}`;
    try {
      await this.stream('GET', p, undefined, async (res) => {
        const tooBig = () => new RunnerError(413, 'too large for the hub');
        if (Number(res.headers['content-length']) > limit) {
          res.destroy();
          throw tooBig();
        }
        let n = 0;
        const cap = new Transform({
          transform: (c: Buffer, _enc, cb) => ((n += c.length) > limit ? cb(tooBig()) : cb(null, c)),
        });
        await pipeline(res, cap, fs.createWriteStream(dest, { mode: 0o600 }));
        if (!res.complete) throw new RunnerError(0, 'the file arrived incomplete');
      });
    } catch (e) {
      fs.rmSync(dest, { force: true });
      throw e;
    }
  }

  events(
    since: number | undefined,
    onEvent: (e: RunnerEvent) => void,
    signal: AbortSignal,
    onOpen?: () => void,
  ): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    const q = since === undefined ? '' : `?since=${encodeURIComponent(String(since))}`;
    let opts: http.RequestOptions;
    try {
      opts = this.opts('GET', `/v1/events${q}`, true);
    } catch (e) {
      return Promise.reject(e);
    }
    (opts.headers as Record<string, string>).Accept = 'text/event-stream';
    return new Promise((resolve, reject) => {
      let done = false;
      let connected = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        req.destroy();
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => finish();
      const req = this.lib.request(opts, (res) => {
        const status = res.statusCode ?? 0;
        connected = true;
        if (status >= 400) {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.length < 64 && parts.push(c));
          res.on('end', () => finish(this.errorFrom(status, Buffer.concat(parts).toString('utf8'))));
          res.on('error', () => finish(this.errorFrom(status, '')));
          return;
        }
        try {
          onOpen?.();
        } catch (err) {
          return finish(err instanceof Error ? err : new Error(String(err)));
        }
        req.setTimeout(this.sseIdleMs); // keeps the idle timer for the open stream
        const dec = new StringDecoder('utf8');
        const feed = sseParser((data) => {
          let e: unknown;
          try {
            e = JSON.parse(data);
          } catch {
            return; // malformed event: skip it, keep the stream
          }
          const o = e as Partial<RunnerEvent> | null;
          if (typeof o !== 'object' || o === null || typeof o.seq !== 'number' || typeof o.type !== 'string') return;
          if (done) return;
          try {
            onEvent(o as RunnerEvent);
          } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err))); // streamLoop logs it and backs off
          }
        });
        res.on('data', (c: Buffer) => {
          try {
            feed(dec.write(c));
          } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err))); // overflow: caller reconnects with backoff
          }
        });
        res.on('end', () => finish());
        res.on('close', () => finish());
        res.on('error', (e) => {
          if (done) return; // the client ended the stream itself: not an error worth logging
          this.log?.warn('events stream error', { detail: e.message });
          finish(new RunnerError(0, `event stream error: ${e.message}`)); // an error close must back off, not look clean
        });
      });
      // idle stream: drop it and resolve, the caller reconnects with the last seq
      req.on('timeout', () => {
        if (connected) this.log?.info('events stream idle, reconnecting', { detail: `${this.sseIdleMs} ms` });
        finish(connected ? undefined : new RunnerError(0, `runner request timed out after ${this.timeoutMs} ms`));
      });
      req.on('error', (e) => finish(e instanceof RunnerError ? e : new RunnerError(0, e.message)));
      signal.addEventListener('abort', onAbort, { once: true });
      req.end();
    });
  }
}
