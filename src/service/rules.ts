// Global rules delivery. A session only reads the rules when its claude process starts, but threads live for days.
// snapshot() fingerprints every rules file; the service remembers which fingerprint each thread last got and sends the
// difference (a "bundle") to live sessions at once and to stopped ones with their next message.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureOwnerOnlyDir } from '../util/store.ts';

export interface RulesConfig {
  files: string[];
  sourceRoot: string;
}
export interface RulesSnapshot {
  hash: string;
  map: Record<string, string>;
}

/** Claude Code loads these itself; the hub only fingerprints them to tell live sessions what changed. The rules dir is listed at each read. */
export function defaultRulesConfig(sourceRoot: string, homeDir: string): RulesConfig {
  const rulesDir = path.join(sourceRoot, '.claude', 'rules');
  return {
    get files(): string[] {
      let rules: string[] = [];
      try {
        rules = fs
          .readdirSync(rulesDir)
          .filter((n) => n.endsWith('.md'))
          .sort()
          .map((n) => path.join(rulesDir, n));
      } catch {
        /* no rules dir yet */
      }
      return [path.join(homeDir, '.claude', 'CLAUDE.md'), path.join(sourceRoot, 'CLAUDE.md'), ...rules];
    },
    sourceRoot,
  };
}

// A missing file is an empty file; any other failure (permissions, I/O) is reported as its error code and returns null.
const read = (f: string, onError: (code: string) => void): string | null => {
  try {
    return fs.readFileSync(f, 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? (e as Error).name;
    if (code === 'ENOENT') return '';
    onError(code);
    return null;
  }
};

/** An unreadable file keeps its text from prev (the last good snapshot) and is reported via warn, so the hash does not flip to "empty". */
export function snapshot(
  files: string[],
  prev?: Record<string, string>,
  warn?: (file: string, code: string) => void,
): RulesSnapshot {
  const map: Record<string, string> = {};
  for (const f of files) map[f] = read(f, (code) => warn?.(f, code)) ?? prev?.[f] ?? '';
  const hash = crypto.createHash('sha256').update(JSON.stringify(map)).digest('hex').slice(0, 12);
  return { hash, map };
}

const dir = (stateDir: string) => path.join(stateDir, 'rules');

export function store(stateDir: string, snap: RulesSnapshot): void {
  ensureOwnerOnlyDir(dir(stateDir));
  const f = path.join(dir(stateDir), `${snap.hash}.json`);
  try {
    fs.writeFileSync(f, JSON.stringify(snap.map), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; // content-addressed: an existing file is the same snapshot
  }
}

export function load(stateDir: string, hash: string): Record<string, string> | null {
  if (!/^[0-9a-f]{12}$/.test(hash)) return null; // the hash becomes a file name
  try {
    return JSON.parse(fs.readFileSync(path.join(dir(stateDir), `${hash}.json`), 'utf8')) as Record<string, string>;
  } catch {
    return null;
  }
}

/** Deletes snapshot files older than maxAgeMs whose hash is not in keep (a thread may still diff against it). */
export function prune(stateDir: string, keep: Set<string>, maxAgeMs: number, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir(stateDir));
  } catch {
    return; // no snapshots yet
  }
  for (const n of names) {
    const m = /^([0-9a-f]{12}).json$/.exec(n);
    if (!m || keep.has(m[1]!)) continue;
    try {
      const f = path.join(dir(stateDir), n);
      if (now - fs.statSync(f).mtimeMs > maxAgeMs) fs.rmSync(f, { force: true });
    } catch {
      /* best effort */
    }
  }
}

const lines = (t: string | undefined) =>
  (t ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const cap = (s: string, max: number) =>
  s.length > max ? s.slice(0, max) + '\n... (truncated; read the files for the rest)' : s;
const clip = (l: string, max = 500) => (l.length > max ? `${l.slice(0, max)}... (line truncated)` : l);
const baseName = (f: string) => f.split(/[\\/]/).pop() ?? f; // rule files may come from either OS

// Line-level difference per file: lines now present that were not there before (+), and lines gone (-).
export function diff(oldMap: Record<string, string> | null, newMap: Record<string, string>, max = 6000): string {
  const out: string[] = [];
  for (const f of new Set([...Object.keys(oldMap ?? {}), ...Object.keys(newMap)])) {
    const a = lines(oldMap?.[f]);
    const b = lines(newMap[f]);
    const sa = new Set(a);
    const sb = new Set(b);
    const add = b.filter((l) => !sa.has(l));
    const del = a.filter((l) => !sb.has(l));
    if (!add.length && !del.length) continue;
    out.push(`### ${baseName(f)}`, ...del.map((l) => `- ${clip(l)}`), ...add.map((l) => `+ ${clip(l)}`));
  }
  return cap(out.join('\n'), max);
}

// No earlier version to diff against: every rules file under .claude/rules, in full.
export function full(map: Record<string, string>, max = 9000): string {
  const s = Object.entries(map)
    .filter(([f]) => /[\\/]\.claude[\\/]rules[\\/]/.test(f))
    .map(([f, t]) => `### ${baseName(f)} (complete)\n${t}`)
    .join('\n\n');
  return cap(s, max);
}

// ack: true = a message of its own (reply with one line); false = prefix of the user's next message.
export function bundle(changes: string, o: { ack: boolean }): string {
  const head =
    '[Hub notice: the global rules changed after your session last read them. They are binding now and override anything earlier in this conversation. Changed lines (+ added, - removed):]';
  return o.ack
    ? `${head}\n${changes}\n\nThis is a background notice, not a new task. Do NOT stop or abandon what you are doing: if a turn is running, keep working on it and apply the new rules from now on, starting your next reply with ONE line "Rules updated: ..." saying what changes for your work here. If you are idle, reply with just that one line.`
    : `${head}\n${changes}\n\n[End of rules notice. The user's message follows; start your reply with one line "Rules updated: ..." saying what changes for you.]\n`;
}

// First message of the thread !rule opens: the session curates the rule files; the hub then delivers the change to every session.
export function curatorPrompt(text: string, cfg: RulesConfig): string {
  const src = cfg.sourceRoot;
  return [
    'You are the rules curator. The user asserts this as a rule for ALL sessions, in their own words (it may be an addition, a change, or a removal such as "stop doing X"):',
    '<rule>',
    String(text).slice(0, 2000),
    '</rule>',
    `1. Read these files: ${cfg.files.join(', ')}. Claude Code loads them by itself at session start.`,
    '2. Decide: ADD (new rule), MODIFY (an existing rule changes), or REMOVE (the user stops a previous rule; delete or rewrite the line that required it, in whichever file holds it). Find every existing rule it overlaps with, contradicts or makes obsolete.',
    '3. If the intent is ambiguous, it contradicts an existing rule, or a removal could take out more than the user means, ask with the AskUserQuestion tool (recommend one option) BEFORE editing. Otherwise do not ask: just do it.',
    `4. Edit minimally. A new rule is one plain imperative line in the matching file under ${src}/.claude/rules/ (create a file only if no topic fits), with no date, no "(user, ...)" suffix and no provenance. Fix contradictions in place; leave no stale or duplicate rule behind. Keep each file's line endings. Never write secrets.`,
    `5. ${src}/.claude/rules is a git repository (remote jewzaam-labs/agent-hub-rules, branch main). After saving, commit the changed files there with the commit skill, then push at once: git -C ${src}/.claude/rules push origin main. A rule change that is not pushed is not done.`,
    '6. Do NOT message other sessions or restart anything. The hub fingerprints these files and, within about a minute of your file save, sends the changed lines to every live session (posted in each thread) and to stopped ones on their next message.',
    'Final reply (short): ADD/MODIFY/REMOVE, then each changed line as before -> after, and the commit link.',
  ].join('\n');
}
