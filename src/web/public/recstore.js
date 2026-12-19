// A voice recording must outlive a failed upload, a closed tab and a crash: every finished segment (part) is written to IndexedDB before it is
// sent and deleted only after the hub answered 2xx for it. A 'meta' row per recording remembers how many parts there are, until the hub
// accepted the finish. Nothing here talks to the network.
import { planLive } from './voice.js';

const DB = 'hub-recordings';
const STORE = 'parts';

function open() {
  return new Promise((resolve, reject) => {
    const q = indexedDB.open(DB, 2);
    q.onupgradeneeded = () => {
      const db = q.result;
      if (db.objectStoreNames.contains('chunks')) db.deleteObjectStore('chunks'); // an unreleased earlier layout
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'k' });
    };
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
}

function run(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

async function withDb(mode, fn) {
  const db = await open();
  try {
    return await run(db, mode, fn);
  } finally {
    db.close();
  }
}

const partKey = (rid, n) => rid + ':' + String(n).padStart(4, '0');
const metaKey = (rid) => rid + ':meta';
const livePrefix = (rid, seg) => rid + ':live:' + (seg === undefined ? '' : String(seg).padStart(4, '0') + ':');
const liveKey = (rid, seg, idx) => livePrefix(rid, seg) + String(idx).padStart(6, '0');

/** Keeps one timeslice chunk of the segment being recorded, so a crash loses only the last few seconds (same store, own key prefix). */
export function putLiveChunk(rid, seg, idx, mime, blob, tid) {
  return withDb('readwrite', (s) =>
    s.put({ k: liveKey(rid, seg, idx), rid, tid, live: true, seg, idx, mime, blob, t: Date.now() }),
  );
}

/** The segment became a part (or was sent): forget its live chunks. */
export function dropLive(rid, seg) {
  const p = livePrefix(rid, seg);
  return withDb('readwrite', (s) => s.delete(IDBKeyRange.bound(p, p + String.fromCharCode(0xffff))));
}

// Segments whose recorder never stopped (tab closed, crash) become ordinary parts, numbered after the highest part the recording has had
// (the meta count), in one transaction, so a number is never reused after the hub has it.
function adoptLive() {
  return withDb('readwrite', (s) => {
    const q = s.getAll();
    q.onsuccess = () => {
      const by = new Map();
      for (const c of q.result) by.set(c.rid, [...(by.get(c.rid) || []), c]);
      for (const [rid, rows] of by) {
        const cut = new Set(rows.filter((c) => !c.live && !c.meta && c.seg !== undefined).map((c) => c.seg));
        for (const c of rows) if (c.live && cut.has(c.seg)) s.delete(c.k); // a crash between storing the part and dropping the chunks: the part is the segment
        const live = rows.filter((c) => c.live && !cut.has(c.seg));
        if (!live.length) continue;
        let base = 0;
        let t = Math.min(...live.map((c) => c.t));
        for (const c of rows) {
          if (c.meta) {
            base = Math.max(base, c.count);
            t = c.t;
          } else if (!c.live) base = Math.max(base, c.n + 1);
        }
        const tid = live[0].tid;
        const plan = planLive(live, base);
        for (const o of plan) {
          const blob = new Blob(
            o.rows.map((c) => c.blob),
            { type: o.rows[0].mime },
          );
          if (blob.size) s.put({ k: partKey(rid, o.n), rid, tid, mime: o.rows[0].mime, n: o.n, blob });
        }
        s.put({ k: metaKey(rid), rid, tid, meta: true, count: base + plan.length, t });
        for (const c of live) s.delete(c.k);
      }
    };
    return q;
  });
}

/** Keeps part n of a recording (and the recording's part count). */
export function putPart(rid, tid, mime, n, blob, seg) {
  return withDb('readwrite', (s) => {
    s.put({ k: metaKey(rid), rid, tid, meta: true, count: n + 1, t: Date.now() });
    s.put({ k: partKey(rid, n), rid, tid, mime, n, blob, seg }); // seg: the segment it was cut from, so its live chunks are never adopted a second time
  });
}

/** The hub has part n: forget it here. */
export function dropPart(rid, n) {
  return withDb('readwrite', (s) => s.delete(partKey(rid, n)));
}

async function all() {
  return (await withDb('readonly', (s) => s.getAll())) || [];
}

/** Recordings kept on this device, oldest first: [{ rid, tid, t, count, parts: [{ n, mime, blob }] }]; count = parts the recording has in all. */
export async function listRecordings() {
  await adoptLive();
  const by = new Map();
  for (const c of await all()) {
    const r = by.get(c.rid) || { rid: c.rid, tid: c.tid, t: 0, count: 0, parts: [] };
    if (c.meta) {
      r.t = c.t;
      r.count = Math.max(r.count, c.count);
    } else {
      r.parts.push({ n: c.n, mime: c.mime, blob: c.blob });
      r.count = Math.max(r.count, c.n + 1);
    }
    by.set(c.rid, r);
  }
  for (const r of by.values()) r.parts.sort((a, b) => a.n - b.n);
  return [...by.values()].sort((a, b) => a.t - b.t);
}

/** The recording is finished at the hub (or thrown away): forget all of it here. */
export function dropRecording(rid) {
  return withDb('readwrite', (s) => {
    const q = s.getAllKeys();
    q.onsuccess = () => {
      for (const k of q.result) if (String(k).startsWith(rid + ':')) s.delete(k);
    };
  });
}
