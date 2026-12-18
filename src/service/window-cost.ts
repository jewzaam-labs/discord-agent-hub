// API-equivalent cost of ALL Claude Code usage on this host inside a window, read from the transcripts Claude Code writes under ~/.claude/projects
// (every session, sub-agent and background run is there, whoever started it). One number comes out: no thread, session or model breakdown leaves this file.
// Cost = the tokens of each assistant message at API list price (https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-18); a
// subscription is metered in usage limits, not dollars, so this is a yardstick, not an invoice.
// The scan is incremental: per transcript file the cache keeps how far it was read and the cost per 10-minute bucket, so a run only reads what was appended.
import fs from 'node:fs';
import path from 'node:path';

/** USD per million tokens: input, output, cache write 5m, cache write 1h, cache read. */
type Price = [number, number, number, number, number];
const FABLE_52: Price = [8, 40, 10, 16, 0.2];
const FABLE_51: Price = [10, 50, 12.5, 20, 0.25];
const FABLE_5: Price = [10, 50, 12.5, 20, 1];
const OPUS_4_5_UP: Price = [5, 25, 6.25, 10, 0.5];
const OPUS_4: Price = [15, 75, 18.75, 30, 1.5];
const SONNET_4: Price = [3, 15, 3.75, 6, 0.3];
const HAIKU_55: Price = [0.1, 0.5, 0.125, 0.2, 0.01];
const HAIKU_55_LONG: Price = [0.5, 2.5, 0.625, 1, 0.05]; // a request whose prompt is over 100,000 tokens
// A model id is claude-<family>-<major>[-<minor>][-<date>] (date = 8 digits, e.g. claude-opus-4-20250514). "No minor version follows" must not reject a date.
const NO_MINOR = '(?!-\\d{1,2}(?!\\d))';
const id = (re: string) => new RegExp(re.replace('NO_MINOR', NO_MINOR));
const PRICES: [RegExp, Price][] = [
  [/^claude-(fable|mythos)-5-2(?!\d)/, FABLE_52],
  [/^claude-(fable|mythos)-5-1(?!\d)/, FABLE_51],
  [id('^claude-(fable|mythos)-5NO_MINOR'), FABLE_5],
  [/^claude-opus-5-5(?!\d)/, [4, 20, 5, 8, 0.2]],
  [/^claude-opus-(5|4-[5-9])(?!\d)/, OPUS_4_5_UP],
  [id('^claude-opus-4(-1)?NO_MINOR'), OPUS_4],
  [/^claude-sonnet-5-5(?!\d)/, [2, 10, 2.5, 4, 0.1]],
  [id('^claude-sonnet-5NO_MINOR'), [2, 10, 2.5, 4, 0.2]],
  [/^claude-sonnet-4/, SONNET_4],
  [/^claude-haiku-5-5(?!\d)/, HAIKU_55],
  [/^claude-haiku-4-5(?!\d)/, [1, 5, 1.25, 2, 0.1]],
];

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number };
}

/** Price of one message in USD; null when the model is not in the table (synthetic or unknown: not counted, and reported as unpriced). */
export function messageCost(model: string, u: Usage): number | null {
  const m = model.toLowerCase();
  const hit = PRICES.find(([re]) => re.test(m));
  if (!hit) return null;
  const inp = u.input_tokens ?? 0;
  const out = u.output_tokens ?? 0;
  const cr = u.cache_read_input_tokens ?? 0;
  const cc = u.cache_creation_input_tokens ?? 0;
  const c1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const c5 = u.cache_creation?.ephemeral_5m_input_tokens ?? cc - c1h;
  const p = /^claude-haiku-5-5(?!\d)/.test(m) && inp + cc + cr > 100_000 ? HAIKU_55_LONG : hit[1];
  return (inp * p[0] + out * p[1] + c5 * p[2] + c1h * p[3] + cr * p[4]) / 1e6;
}

const BUCKET_MS = 10 * 60_000;
const CACHE_VERSION = 1;

interface FileEntry {
  size: number; // bytes read so far: complete lines only
  b: Record<string, number>; // bucket start (ms) -> USD
  last?: { id: string; bucket: number; usd: number; out: number }; // the last message of the previous read: a streamed message can continue across reads
}
interface Cache {
  v: number;
  files: Record<string, FileEntry>;
}
export interface WindowCost {
  costUsd: number;
  files: number; // transcript files that overlap the window
  unpriced: number; // assistant messages of a model that is not in the price table
}

function walk(dir: string, out: { file: string; size: number; mtimeMs: number }[], since: number): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out, since);
    else if (e.name.endsWith('.jsonl')) {
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs >= since) out.push({ file: p, size: st.size, mtimeMs: st.mtimeMs });
      } catch (e2) {
        if ((e2 as NodeJS.ErrnoException).code !== 'ENOENT') throw e2; // vanished between listing and stat
      }
    }
  }
}

function loadCache(file: string): Cache {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8')) as Cache;
    if (c && c.v === CACHE_VERSION && c.files && typeof c.files === 'object') return c;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
      process.stderr.write(`window-cost: cache ${file} unreadable (${(e as Error).message}), rebuilding\n`);
  }
  return { v: CACHE_VERSION, files: {} };
}

/** Reads the part of a transcript that was appended since the last run into its cache entry. Returns the number of unpriced messages seen. */
function readNew(file: string, size: number, ent: FileEntry, since: number): number {
  const fd = fs.openSync(file, 'r');
  let text: string;
  try {
    const len = size - ent.size;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, ent.size);
    text = buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
  const cut = text.lastIndexOf('\n');
  if (cut < 0) return 0; // no complete line yet
  const startBytes = ent.size;
  ent.size = startBytes + Buffer.byteLength(text.slice(0, cut + 1), 'utf8');
  let unpriced = 0;
  // a streamed message appears on several lines with the same id: the line with the most output tokens is final
  const seen = new Map<string, { bucket: number; usd: number; out: number }>();
  for (const line of text.slice(0, cut).split('\n')) {
    if (line.indexOf('"type":"assistant"') < 0) continue;
    let o: { timestamp?: string; uuid?: string; message?: { id?: string; model?: string; usage?: Usage } };
    try {
      o = JSON.parse(line);
    } catch {
      continue; // a damaged line is skipped; the rest of the file still counts
    }
    const ts = Date.parse(o.timestamp ?? '');
    const m = o.message;
    if (!Number.isFinite(ts) || !m?.usage || ts < since - BUCKET_MS) continue;
    const usd = messageCost(m.model ?? '', m.usage);
    if (usd === null) {
      if (m.model && m.model !== '<synthetic>') unpriced++;
      continue;
    }
    const id = m.id ?? o.uuid ?? `${startBytes}:${seen.size}`;
    const out = m.usage.output_tokens ?? 0;
    const bucket = Math.floor(ts / BUCKET_MS) * BUCKET_MS;
    const prev = seen.get(id) ?? (ent.last?.id === id ? ent.last : undefined);
    if (prev && prev.out > out) continue; // an earlier, shorter streamed copy
    if (prev) {
      ent.b[prev.bucket] = (ent.b[prev.bucket] ?? 0) - prev.usd; // replace the earlier copy
    }
    ent.b[bucket] = (ent.b[bucket] ?? 0) + usd;
    seen.set(id, { bucket, usd, out });
    ent.last = { id, bucket, usd, out };
  }
  return unpriced;
}

/** Cost of every assistant message at or after `from` (ms epoch) in the transcripts under `root`. cacheFile keeps the scan incremental. */
export function windowCost(root: string, cacheFile: string, from: number): WindowCost {
  const cache = loadCache(cacheFile);
  const found: { file: string; size: number; mtimeMs: number }[] = [];
  walk(root, found, from - BUCKET_MS);
  const live = new Set(found.map((f) => f.file));
  for (const k of Object.keys(cache.files)) if (!live.has(k)) delete cache.files[k]; // older than the window, or gone
  let unpriced = 0;
  for (const f of found) {
    let ent = cache.files[f.file];
    if (!ent || f.size < ent.size) ent = cache.files[f.file] = { size: 0, b: {} }; // new, or rewritten shorter: read again
    if (f.size > ent.size) unpriced += readNew(f.file, f.size, ent, from);
  }
  let costUsd = 0;
  for (const ent of Object.values(cache.files))
    for (const [b, usd] of Object.entries(ent.b)) if (Number(b) + BUCKET_MS > from) costUsd += usd;
  const tmp = `${cacheFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache));
  fs.renameSync(tmp, cacheFile);
  return { costUsd: Math.max(0, costUsd), files: found.length, unpriced };
}
