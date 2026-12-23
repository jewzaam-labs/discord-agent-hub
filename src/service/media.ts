// Voice and attachments, shared by the Discord adapter and the service. Everything downloaded or uploaded is untrusted data.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { full } from '../util/errors.ts';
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

/** Pixel size from the header of a PNG, GIF, WebP or JPEG (the board reserves the thumbnail's space with it); null when unknown. */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ok = (w: number, h: number) => (w > 0 && h > 0 ? { w, h } : null);
  if (b.length >= 24 && startsWith(b, 0, [0x89, 0x50, 0x4e, 0x47])) return ok(v.getUint32(16), v.getUint32(20));
  if (b.length >= 10 && startsWith(b, 0, ascii('GIF8'))) return ok(v.getUint16(6, true), v.getUint16(8, true));
  if (b.length >= 30 && startsWith(b, 0, ascii('RIFF')) && startsWith(b, 8, ascii('WEBP'))) {
    const k = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
    if (k === 'VP8X')
      return ok(1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)));
    if (k === 'VP8L') {
      const x = v.getUint32(21, true);
      return ok(1 + (x & 0x3fff), 1 + ((x >> 14) & 0x3fff));
    }
    if (k === 'VP8 ') return ok(v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff);
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1]!;
      if (m === 0xff) i++;
      else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc)
        return ok(v.getUint16(i + 7), v.getUint16(i + 5));
      else i += 2 + v.getUint16(i + 2);
    }
  }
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

// ---------- the owner's copy of a recording that is still pending or failed ----------
const AUDIO_TYPES: Record<string, string> = {
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  mp4: 'audio/mp4',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  zip: 'application/zip',
};
/** `detail` is for the hub's log only (an exception with its stack): the web layer sends just `error`. */
export type VoiceJoin =
  { path: string; name: string; type: string } | { error: string; status: number; detail?: string };

let ffmpegCache: Promise<string> | null = null;
/** ffmpeg.exe from the winget package (as scripts/transcribe.ps1 finds it), else `ffmpeg` on PATH. */
export function findFfmpeg(): Promise<string> {
  ffmpegCache ??= (async () => {
    const base = path.join(process.env['LOCALAPPDATA'] ?? '', 'Microsoft', 'WinGet', 'Packages');
    try {
      const all = await fs.promises.readdir(base, { recursive: true });
      const hit = all.find((f) => /(^|[\\/])ffmpeg\.exe$/i.test(f));
      if (hit) return path.join(base, hit);
    } catch {
      // no winget packages: fall through
    }
    return 'ffmpeg';
  })();
  return ffmpegCache;
}

let joinChain: Promise<unknown> = Promise.resolve();

/**
 * One file the owner can download from a recording folder: the single part as is, parts of one container joined losslessly
 * (ffmpeg concat demuxer, -c copy), or a zip of the parts when the containers differ. The result is cached in the folder,
 * keyed by part count and size, so a recording that is still growing is rebuilt. Builds run one at a time.
 */
export function joinVoiceParts(
  dir: string,
  rid: string,
  o: { run?: Run; ffmpeg?: string; timeoutMs?: number } = {},
): Promise<VoiceJoin> {
  const job = joinChain.then(() => joinNow(dir, rid, o));
  joinChain = job.catch(() => {}); // the caller of `job` gets the rejection; this only keeps the queue moving
  return job;
}

async function joinNow(
  dir: string,
  rid: string,
  o: { run?: Run; ffmpeg?: string; timeoutMs?: number },
): Promise<VoiceJoin> {
  const gone: VoiceJoin = {
    error: 'this recording no longer exists (it was transcribed, discarded or deleted)',
    status: 404,
  };
  // a vanished folder is the normal 404; any other read failure is logged by the hub
  const unreadable = (e: unknown): VoiceJoin =>
    (e as NodeJS.ErrnoException).code === 'ENOENT'
      ? gone
      : { error: 'could not read the recording', status: 500, detail: full(e) };
  let names: string[];
  try {
    names = (await fs.promises.readdir(dir)).sort();
  } catch (e) {
    return unreadable(e);
  }
  const parts = names.filter((f) => /^\d{4}\.(webm|ogg|mp4|wav|mp3)$/.test(f));
  if (!parts.length) return { error: 'no audio has reached the hub yet', status: 404 };
  const exts = new Set(parts.map((f) => f.slice(5)));
  const only = parts[0]!;
  if (parts.length === 1)
    return { path: path.join(dir, only), name: `voice-${rid}.${only.slice(5)}`, type: AUDIO_TYPES[only.slice(5)]! };
  let size = 0;
  try {
    for (const f of parts) size += (await fs.promises.stat(path.join(dir, f))).size;
  } catch (e) {
    return unreadable(e);
  }
  const ext = exts.size === 1 ? only.slice(5) : 'zip';
  const out = path.join(dir, `joined-${parts.length}-${size}.${ext}`);
  const result: VoiceJoin = { path: out, name: `voice-${rid}.${ext}`, type: AUDIO_TYPES[ext]! };
  if (fs.existsSync(out)) return result;
  const tmp = path.join(dir, `joining-${process.pid}.${ext}`);
  const run = o.run ?? realRun;
  const list = path.join(dir, 'concat-list.txt');
  try {
    let args: string[];
    let cmd: string;
    if (ext === 'zip') {
      cmd = 'tar'; // bsdtar ships with Windows 10+: -a picks zip from the extension
      args = ['-a', '-c', '-f', tmp, '-C', dir, ...parts];
    } else {
      cmd = o.ffmpeg ?? (await findFfmpeg());
      await fs.promises.writeFile(
        list,
        parts.map((f) => `file '${path.join(dir, f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
      );
      args = ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', tmp];
    }
    const r = await run(cmd, args, { timeoutMs: o.timeoutMs ?? 120_000 });
    if (!fs.existsSync(dir)) return gone; // deleted while ffmpeg ran
    if (r.timedOut || r.code !== 0 || !fs.existsSync(tmp))
      return {
        error: `could not join the audio: ${r.timedOut ? 'timed out' : r.stderr.trim().split('\n').pop()?.slice(0, 200) || `exit ${r.code}`}`,
        status: 500,
      };
    for (const f of names) if (/^joined-/.test(f)) fs.rmSync(path.join(dir, f), { force: true }); // older builds of a growing recording
    fs.renameSync(tmp, out);
    return result;
  } catch (e) {
    return fs.existsSync(dir) ? { error: 'could not join the audio', status: 500, detail: full(e) } : gone;
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(list, { force: true });
  }
}
