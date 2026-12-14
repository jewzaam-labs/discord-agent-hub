// Thread folder names for the drop (docs/architecture/design.md section 13). Pure functions; the state service owns the map.

// Leading status icons and other pictographs (hourglass etc.), joiners, selectors and spaces.
const EMOJI_PREFIX = /^(?:[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Regional_Indicator}️‍⃣\s])+/u;
const CONTROLS = /[\u0000-\u001f\u007f]/g;
const FORBIDDEN = /[\\/:*?"<>|]/g;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export const MAX_FOLDER_CHARS = 80;
const MAX_FILE_CHARS = 120;

/** True for Windows device names, with or without extension (CON, nul.txt). */
export function isReservedName(name: string): boolean {
  return RESERVED.test((name.split('.')[0] ?? '').trimEnd());
}

function clean(s: string): string {
  return s.normalize('NFC').replace(CONTROLS, '').replace(FORBIDDEN, '_').trim();
}

const stripTrailing = (s: string): string => s.replace(/[. ]+$/, '');

export function folderName(threadName: string, threadId: string): string {
  let n = clean(threadName.normalize('NFC').replace(EMOJI_PREFIX, ''));
  n = stripTrailing(Array.from(n).slice(0, MAX_FOLDER_CHARS).join('').trim());
  return n === '' || isReservedName(n) ? threadId : n;
}

export function sanitizeFileName(name: string): string {
  let n = stripTrailing(clean(name));
  if (n === '') return 'file';
  if (isReservedName(n)) n = `_${n}`;
  const chars = Array.from(n);
  if (chars.length > MAX_FILE_CHARS) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 20 ? n.slice(dot) : '';
    n =
      stripTrailing(
        Array.from(n.slice(0, ext ? dot : undefined))
          .slice(0, MAX_FILE_CHARS - ext.length)
          .join(''),
      ) + ext;
  }
  return n;
}

const key = (s: string): string => s.normalize('NFC').toLowerCase();

export class FolderMap {
  private byThread = new Map<string, string>();

  constructor(initial?: Record<string, string>) {
    for (const [id, f] of Object.entries(initial ?? {})) this.byThread.set(id, f);
  }

  private pick(threadId: string, threadName: string): string {
    let base = folderName(threadName, threadId);
    // 'Main' belongs to the main thread; any other thread that sanitizes to it gets the suffix.
    if (threadId !== 'main' && key(base) === 'main') base = `${base} - ${threadId}`;
    const taken = new Set<string>();
    for (const [id, f] of this.byThread) if (id !== threadId) taken.add(key(f));
    let name = base;
    if (taken.has(key(name))) name = `${base} - ${threadId}`;
    while (taken.has(key(name))) name = `${name} - ${threadId}`;
    return name;
  }

  assign(threadId: string, threadName: string): string {
    const cur = this.byThread.get(threadId);
    if (cur !== undefined) {
      const base = key(folderName(threadName, threadId));
      if (key(cur) === base || key(cur) === key(`${base} - ${threadId}`)) return cur;
      const r = this.rename(threadId, threadName);
      return r ? r.to : cur;
    }
    const f = this.pick(threadId, threadName);
    this.byThread.set(threadId, f);
    return f;
  }

  rename(threadId: string, newName: string): { from: string; to: string } | null {
    const from = this.byThread.get(threadId);
    if (from === undefined) {
      this.assign(threadId, newName);
      return null;
    }
    const to = this.pick(threadId, newName);
    if (to === from) return null;
    this.byThread.set(threadId, to);
    return { from, to };
  }

  get(threadId: string): string | undefined {
    return this.byThread.get(threadId);
  }

  release(threadId: string): void {
    this.byThread.delete(threadId);
  }

  toJSON(): Record<string, string> {
    return Object.fromEntries(this.byThread);
  }
}
