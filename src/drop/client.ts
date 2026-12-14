// Hub side of the drop: token issue, streaming a local file into out\<folder>\, gzip.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { newJti, signToken } from './tokens.ts';
import type { DropOp } from './tokens.ts';

export function issueDropToken(o: {
  secret: Buffer | string;
  url: string;
  op: DropOp;
  thread: string;
  folder: string;
  file?: { name: string; size: number; sha256?: string };
  origin?: string;
  ttlMs?: number;
  now?: number;
}): { url: string; token: string; folder: string } {
  if (o.op !== 'read' && !o.file) throw new Error(`drop token op ${o.op} needs file`);
  const claims = {
    op: o.op,
    thread: o.thread,
    folder: o.folder,
    exp: (o.now ?? Date.now()) + (o.ttlMs ?? 5 * 60_000),
    jti: newJti(),
    ...(o.file && { size: o.file.size, name: o.file.name, ...(o.file.sha256 && { sha256: o.file.sha256 }) }),
    ...(o.origin && { origin: o.origin }),
  };
  return { url: o.url, token: signToken(claims, o.secret), folder: o.folder };
}

export async function sha256File(file: string): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const ch of fs.createReadStream(file)) h.update(ch as Buffer);
  return h.digest('hex');
}

export async function putToDrop(o: {
  url: string;
  secret: Buffer | string;
  thread: string;
  folder: string;
  file: { name: string; path: string };
  fetchFn?: typeof fetch;
  now?: number;
  timeoutMs?: number; // whole transfer; default 30 minutes, so a stalled drop cannot hang the hub's delivery
}): Promise<{ path: string; size: number; sha256: string }> {
  const size = (await fs.promises.stat(o.file.path)).size;
  const sha256 = await sha256File(o.file.path);
  const { token } = issueDropToken({ ...o, op: 'put', file: { name: o.file.name, size, sha256 } });
  const res = await (o.fetchFn ?? fetch)(`${o.url.replace(/\/+$/, '')}/put`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Length': String(size),
      'Content-Type': 'application/octet-stream',
    },
    body: Readable.toWeb(fs.createReadStream(o.file.path)) as unknown as BodyInit,
    duplex: 'half',
    signal: AbortSignal.timeout(o.timeoutMs ?? 30 * 60_000),
  } as RequestInit);
  const text = await res.text();
  if (!res.ok) throw new Error(`drop put failed: ${res.status} ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text) as { path: string; size: number; sha256: string };
  } catch {
    throw new Error('drop put returned an unreadable reply'); // never the body: a parse error can quote it
  }
}

export async function gzipFile(src: string, dest: string): Promise<void> {
  await pipeline(fs.createReadStream(src), zlib.createGzip(), fs.createWriteStream(dest));
}
