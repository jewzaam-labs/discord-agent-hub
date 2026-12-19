// Voice and attachments, shared by the Discord adapter and the service. Everything downloaded or uploaded is untrusted data.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureOwnerOnlyDir } from '../util/store.ts';
import { run as realRun } from './review.ts';
import type { Run } from './review.ts';

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
// Chunked browser recordings: one id per recording, parts numbered from 0.
export const VOICE_RID = /^[A-Za-z0-9_-]{4,40}$/;
export const VOICE_MAX_PARTS = 3000;
export const VOICE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

// Default transcriber: this repo's scripts/transcribe.ps1 (wraps the owner's local-transcribe; takes a file or a folder of parts).
const HUB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_TRANSCRIBE: string[] = [
  'powershell',
  '-NoProfile',
  '-NonInteractive',
  '-File',
  path.join(HUB_DIR, 'scripts', 'transcribe.ps1'),
  '-Path',
  '{file}',
];
export const transcribeDefault = (_sourceRoot?: string): string[] => [...DEFAULT_TRANSCRIBE];

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function safeFileName(name: string): string {
  let n =
    String(name ?? '')
      .split(/[\\/]/)
      .pop() ?? '';
  n = n
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  if (!n || /^\.+$/.test(n)) return 'file';
  if (RESERVED.test(n.split('.')[0] ?? '')) n = `_${n}`;
  if (n.length > 120) {
    const ext = path.extname(n);
    n = ext.length > 0 && ext.length <= 20 ? n.slice(0, 120 - ext.length) + ext : n.slice(0, 120);
  }
  return n;
}

const startsWith = (b: Uint8Array, at: number, sig: number[]) => sig.every((v, i) => b[at + i] === v);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

// By magic bytes, never by the declared mime.
/** The part-file extensions a voice recording folder can hold: exactly what sniffAudio returns. scripts/transcribe.ps1 must accept every one of them (a test checks). */
export const VOICE_PART_EXTS = ['webm', 'ogg', 'mp4', 'wav', 'mp3'] as const;
export function sniffAudio(b: Uint8Array): (typeof VOICE_PART_EXTS)[number] | null {
  if (startsWith(b, 0, [0x1a, 0x45, 0xdf, 0xa3])) return 'webm';
  if (startsWith(b, 0, ascii('OggS'))) return 'ogg';
  if (startsWith(b, 4, ascii('ftyp'))) return 'mp4';
  if (startsWith(b, 0, ascii('RIFF')) && startsWith(b, 8, ascii('WAVE'))) return 'wav';
  if (startsWith(b, 0, ascii('ID3')) || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0)) return 'mp3';
  return null;
}

export const isAudio = (a: { name?: string | null; contentType?: string | null }): boolean =>
  /^audio\//i.test(a.contentType ?? '') || /\.(ogg|oga|opus|mp3|m4a|wav)$/i.test(a.name ?? '');

export async function download(
  url: string,
  dest: string,
  o: { max?: number; timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<void> {
  const { max = MAX_AUDIO_BYTES, timeoutMs = 60_000, fetchFn = fetch } = o;
  const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  if (Number(res.headers.get('content-length')) > max) throw new Error('file too large');
  // The cap counts streamed bytes whatever Content-Length says; nothing reaches the disk until the body is within it.
  const chunks: Uint8Array[] = [];
  let n = 0;
  if (res.body?.getReader) {
    const reader = res.body.getReader(); // the timeout signal also covers the body read
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) {
        await reader.cancel().catch(() => {});
        throw new Error('file too large');
      }
      chunks.push(value);
    }
  } else {
    const b = new Uint8Array(await res.arrayBuffer()); // shortcut: test doubles without a stream body
    if (b.length > max) throw new Error('file too large');
    chunks.push(b);
  }
  fs.writeFileSync(dest, Buffer.concat(chunks), { mode: 0o600, flag: 'wx' }); // never overwrite (or follow a link planted at) dest
}

export function quarantineDir(root: string, id: string): string {
  const dir = path.join(
    root,
    `hub-${
      String(id)
        .replace(/[^A-Za-z0-9._-]/g, '_')
        .replace(/^\.+/, '_')
        .slice(0, 80) || 'x'
    }`,
  );
  // The root is locked down once (its ACL inherits); per-message dirs only need a mkdir, not a blocking ACL call each.
  ensureOwnerOnlyDir(root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function saveBytes(
  dir: string,
  name: string,
  bytes: Uint8Array,
): { path: string; name: string; size: number; sha256: string } {
  const root = path.resolve(dir);
  const clean = safeFileName(name);
  const ext = path.extname(clean);
  const stem = clean.slice(0, clean.length - ext.length);
  for (let i = 0; i < 100; i++) {
    const n = i === 0 ? clean : `${stem}-${Date.now()}${i > 1 ? `-${i}` : ''}${ext}`;
    const p = path.resolve(root, n);
    if (path.dirname(p) !== root) throw new Error('unsafe file name');
    try {
      fs.writeFileSync(p, bytes, { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue; // never overwrite
      throw e;
    }
    return { path: p, name: n, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  }
  throw new Error('could not find a free file name');
}

export async function transcribe(
  file: string,
  o: { command: string[]; run?: Run; timeoutMs?: number },
): Promise<string> {
  const [cmd, ...args] = o.command.map((a) => a.replaceAll('{file}', file));
  if (!cmd) throw new Error('no transcribe command configured');
  const r = await (o.run ?? realRun)(cmd, args, { timeoutMs: o.timeoutMs ?? 1_900_000 });
  if (r.timedOut) throw new Error('transcription timed out');
  if (r.code !== 0)
    throw new Error(`transcription failed: ${r.stderr.trim().split('\n')[0]?.slice(0, 200) || `exit ${r.code}`}`);
  const text = r.stdout.trim();
  if (!text) throw new Error('transcript is empty');
  return text;
}

export class RateLimit {
  private hits = new Map<string, number[]>();
  private max: number;
  private windowMs: number;
  private now: () => number;
  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }
  get size(): number {
    return this.hits.size;
  }
  /** Whether take() would succeed now; consumes nothing. */
  canTake(key: string): boolean {
    const t = this.now();
    return (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs).length < this.max;
  }
  /** Gives back the most recent hit of `key` (an accepted request that then failed). */
  refund(key: string): void {
    const v = this.hits.get(key);
    if (!v) return;
    v.pop();
    if (!v.length) this.hits.delete(key);
  }
  take(key: string): boolean {
    const t = this.now();
    for (const [k, v] of this.hits) if (v.every((x) => t - x >= this.windowMs)) this.hits.delete(k); // bounded by live keys
    const live = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    const ok = live.length < this.max;
    if (ok) live.push(t);
    if (live.length) this.hits.set(key, live);
    return ok;
  }
}
