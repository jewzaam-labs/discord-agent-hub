// Outgoing file attachments. Paths come from the service (model output, steerable by untrusted content), so every path is checked again here:
// allowlisted roots, extension allowlist, secret-looking names and folders denied, size and count caps, symlinks resolved first.
// Scope: this stops accidental or naive attachment of secrets. It is not a boundary against a session that is actively hostile:
// sessions run as the same OS user with shell and network access, so such a session could copy a secret under an allowed
// name or send it elsewhere directly. Containment for that case is the session sandbox, not this list.
import fs from 'node:fs';
import path from 'node:path';

export const EXT = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.txt',
  '.md',
  '.log',
  '.csv',
  '.json',
  '.pdf',
  '.zip',
  '.mp4',
]);
const DENY_DIR =
  /(^|[\\/])(\.ssh|\.aws|\.azure|\.kube|\.docker|\.gnupg|\.git|\.claude|\.config[\\/]gh|secrets|channels|node_modules)([\\/]|$)/i;
const DENY_NAME = new RegExp(
  [
    'secret',
    'token',
    'passw',
    'credential',
    'id_rsa',
    'id_ed25519',
    'rustdesk',
    '\\.env\\b',
    '\\.pem$',
    '\\.key$',
    '\\.pfx$',
    '\\.npmrc$',
    '\\.netrc$',
    'config\\.json$',
  ].join('|'),
  'i',
);
export const MAX_FILES = 10;
export const MAX_REQUEST_BYTES = 25 * 1024 * 1024; // per message

/** Why a file NAME (a path in a session sandbox, never read here) cannot be attached, or null: the type and secret-name rules of validate(), so a refused file is never fetched. */
export function nameRefusal(p: string): string | null {
  const ext = path.posix.extname(p).toLowerCase();
  if (!EXT.has(ext)) return `type ${ext || '(none)'} not allowed`;
  if (DENY_DIR.test(p) || p.split('/').some((s) => DENY_NAME.test(s))) return 'looks like a secret or system file';
  return null;
}

export interface FileOptions {
  roots: string[];
  maxBytes: number; // per file
  maxTotalBytes?: number; // per message
  deny?: string[]; // paths (files or folders) never attached; an entry '!<folder>' exempts that folder from the deny entries that contain it
}
// The hub's gzip copies of oversize files live here: inside the default file root, so they pass the root check.
export const hubGzDir = (stateDir: string): string => path.join(stateDir, 'out', 'gz');

// Immutable copies of files shown in board chat messages (see Hub.snapshotFile). Inside out/, so the deny list's out/ exemption covers it.
export const chatFilesDir = (stateDir: string): string => path.join(stateDir, 'out', 'chat-files');

export interface Validated {
  ok: { path: string; name: string; size: number }[];
  rejected: { path: string; reason: string }[];
}

const win = process.platform === 'win32';
const norm = (p: string): string => (win ? p.toLowerCase() : p);
const inside = (root: string, p: string): boolean => {
  const r = path.relative(norm(root), norm(p));
  return !!r && !r.startsWith('..') && !path.isAbsolute(r);
};
const mb = (n: number): string => (n / 1048576).toFixed(n % 1048576 ? 1 : 0);

// DENY_NAME against every segment below the matching root (a secret-looking folder name hides its whole subtree; the root itself is trusted config).
function secretSegment(real: string, roots: string[]): boolean {
  const root = roots.find((r) => inside(r, real));
  const rel = root ? path.relative(norm(root), norm(real)) : path.basename(real);
  return rel.split(/[\\/]/).some((s) => DENY_NAME.test(s)); // both separators: Windows relative paths use '\'
}

export function validate(requested: string[], o: FileOptions): Validated {
  const ok: Validated['ok'] = [];
  const rejected: Validated['rejected'] = [];
  const total = o.maxTotalBytes ?? MAX_REQUEST_BYTES;
  let sum = 0;
  const realRoots = o.roots.map((r) => {
    try {
      return fs.realpathSync(r);
    } catch {
      return r;
    }
  });
  const denied = (real: string): boolean => {
    const entries = (o.deny ?? []).filter(Boolean);
    const except = entries.filter((d) => d.startsWith('!')).map((d) => path.resolve(d.slice(1)));
    return entries
      .filter((d) => !d.startsWith('!'))
      .some((d) => {
        const dir = path.resolve(d);
        const hit = norm(dir) === norm(real) || inside(dir, real);
        return hit && !except.some((e) => inside(dir, e) && inside(e, real));
      });
  };
  for (const p of requested) {
    const no = (reason: string): number => rejected.push({ path: p, reason });
    if (ok.length >= MAX_FILES) {
      no(`more than ${MAX_FILES} files`);
      continue;
    }
    if (!path.isAbsolute(p)) {
      no('path must be absolute');
      continue;
    }
    let real: string;
    let st: fs.Stats;
    try {
      real = fs.realpathSync(p);
      st = fs.statSync(real);
    } catch {
      no('file not found');
      continue;
    }
    const ext = path.extname(real).toLowerCase();
    if (!st.isFile()) no('not a file');
    else if (!EXT.has(ext)) no(`type ${ext || '(none)'} not allowed`);
    else if (!realRoots.some((r) => inside(r, real))) no('outside the allowed folders');
    else if (DENY_DIR.test(real) || secretSegment(real, realRoots) || denied(real))
      no('looks like a secret or system file');
    else if (st.size > o.maxBytes) no(`larger than ${mb(o.maxBytes)} MB (goes to the drop)`);
    else if (st.size === 0) no('empty file');
    else if (sum + st.size > total) no(`message total over ${mb(total)} MB: send in a later message`);
    else {
      sum += st.size;
      ok.push({ path: real, name: path.basename(real), size: st.size });
    }
  }
  return { ok, rejected };
}

// Resolves a deny entry the way validate() resolves the file: symlinks followed, via the nearest existing ancestor when the entry does not exist yet.
export function realDeny(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(realDeny(parent), path.basename(abs));
  }
}

// Files that must never be attached: tokens, the bot's secrets.env, and the whole hub state folder except its out/ folder (the default file root).
export function denyList(s: {
  stateDir: string;
  tokenFile?: string;
  secretFile?: string;
  hubToolsFile?: string;
  configDir?: string;
}): string[] {
  return [
    s.tokenFile ?? '',
    s.secretFile ?? '',
    s.hubToolsFile ?? '',
    s.configDir ? path.join(s.configDir, 'secrets.env') : '',
    s.stateDir,
  ]
    .filter(Boolean)
    .map(realDeny)
    .concat('!' + realDeny(path.join(s.stateDir, 'out')));
}
