// A voice recording must outlive a failed upload, a closed tab and a crash: every finished segment (part) is written to IndexedDB before it is
// sent and deleted only after the hub answered 2xx for it. A 'meta' row per recording remembers how many parts there are, until the hub
// accepted the finish. Nothing here talks to the network.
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

/** Keeps part n of a recording (and the recording's part count). */
export function putPart(rid, tid, mime, n, blob) {
  return withDb('readwrite', (s) => {
    s.put({ k: metaKey(rid), rid, tid, meta: true, count: n + 1, t: Date.now() });
    s.put({ k: partKey(rid, n), rid, tid, mime, n, blob });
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
