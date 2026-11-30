// Minimal promise wrapper around IndexedDB. Every bit of Gleaner's data lives here.
const DB_NAME = 'gleaner';
const VERSION = 2;
let dbp;

export function openDB() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = e => {
      const db = req.result;
      if (e.oldVersion < 2) {
        db.createObjectStore('outbox', { keyPath: 'key' });   // pending sync changes
        db.createObjectStore('reads', { keyPath: 'id' });     // synced read/unread state per item
      }
      if (e.oldVersion >= 1) return;
      db.createObjectStore('categories', { keyPath: 'id' });
      const feeds = db.createObjectStore('feeds', { keyPath: 'id' });
      feeds.createIndex('url', 'url', { unique: true });
      feeds.createIndex('categoryId', 'categoryId');
      const items = db.createObjectStore('items', { keyPath: 'id' });
      items.createIndex('feedId', 'feedId');
      items.createIndex('published', 'published');
      const favs = db.createObjectStore('favorites', { keyPath: 'id' });
      favs.createIndex('savedAt', 'savedAt');
      const hl = db.createObjectStore('highlights', { keyPath: 'id' });
      hl.createIndex('articleId', 'articleId');
      hl.createIndex('createdAt', 'createdAt');
      db.createObjectStore('settings', { keyPath: 'key' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); location.reload(); };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Database blocked — close other Gleaner tabs.'));
  });
  return dbp;
}

const wrap = req => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
const done = tx => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('aborted')); });

export async function get(store, key) {
  const db = await openDB();
  return wrap(db.transaction(store).objectStore(store).get(key));
}
export async function getAll(store, index, query) {
  const db = await openDB();
  const os = db.transaction(store).objectStore(store);
  return wrap((index ? os.index(index) : os).getAll(query));
}
// ---- change tracking for sync ----
export const SYNCED = { categories: 'id', feeds: 'id', favorites: 'id', highlights: 'id', settings: 'key', reads: 'id' };
export const SYNC_SETTINGS = new Set(['sort', 'time', 'unreadOnly', 'retention', 'autoRefresh', 'markOnOpen']);
const okey = (store, id) => store + '\u0001' + id;
let changeListener = null;
export function onLocalChange(fn) { changeListener = fn; }

/** Prepare a write: stamps updatedAt and returns the outbox entry (or null if not synced). */
function track(store, value, opts) {
  if (opts.fromSync || opts.sync === false) return null;
  if (store === 'items') return null; // read state is tracked through the 'reads' store
  if (!SYNCED[store]) return null;
  if (store === 'settings' && !SYNC_SETTINGS.has(value.key)) return null;
  value.updatedAt = Math.max(Date.now(), (value.updatedAt || 0) + 1);
  return { key: okey(store, value[SYNCED[store]]), store, id: value[SYNCED[store]], updatedAt: value.updatedAt, deleted: false };
}
function writeTx(db, stores) { return db.transaction([...new Set(stores)], 'readwrite'); }

export async function put(store, value, opts = {}) {
  return putMany(store, [value], opts).then(() => value);
}
export async function putMany(store, values, opts = {}) {
  if (!values.length) return;
  const db = await openDB();
  const tracked = values.map(v => track(store, v, opts));
  const readEntries = [];
  if (store === 'items' && !opts.fromSync && opts.sync !== false) {
    for (const v of values) {
      const r = { id: v.id, read: !!v.read, updatedAt: Date.now() };
      readEntries.push(r);
      tracked.push({ key: okey('reads', v.id), store: 'reads', id: v.id, updatedAt: r.updatedAt, deleted: false });
    }
  }
  const outs = tracked.filter(Boolean);
  const tx = writeTx(db, [store, ...(outs.length ? ['outbox'] : []), ...(readEntries.length ? ['reads'] : [])]);
  const os = tx.objectStore(store);
  for (const v of values) os.put(v);
  for (const r of readEntries) tx.objectStore('reads').put(r);
  for (const o of outs) tx.objectStore('outbox').put(o);
  await done(tx);
  if (outs.length) changeListener?.();
}
export async function del(store, key, opts = {}) { return delMany(store, [key], opts); }
export async function delMany(store, keys, opts = {}) {
  if (!keys.length) return;
  const db = await openDB();
  const tracking = SYNCED[store] && store !== 'reads' && !opts.fromSync && opts.sync !== false && (store !== 'settings');
  const tx = writeTx(db, tracking ? [store, 'outbox'] : [store]);
  const os = tx.objectStore(store);
  const now = Date.now();
  for (const k of keys) {
    os.delete(k);
    if (tracking) tx.objectStore('outbox').put({ key: okey(store, k), store, id: k, updatedAt: now, deleted: true });
  }
  await done(tx);
  if (tracking) changeListener?.();
}
export async function getKeys(store, index, query) {
  const db = await openDB();
  const os = db.transaction(store).objectStore(store);
  return wrap((index ? os.index(index) : os).getAllKeys(query));
}
/** Insert new items without clobbering read state on existing ones (applies synced read state). Returns count added. */
export async function mergeItems(items) {
  if (!items.length) return 0;
  const db = await openDB();
  const tx = db.transaction(['items', 'reads'], 'readwrite');
  const os = tx.objectStore('items'), reads = tx.objectStore('reads');
  let added = 0;
  for (const it of items) {
    const r = os.get(it.id);
    r.onsuccess = () => {
      const old = r.result;
      if (!old) {
        const rs = reads.get(it.id);
        rs.onsuccess = () => { os.put(rs.result ? { ...it, read: rs.result.read } : it); };
        added++;
      } else {
        // refresh content/title but keep user state and first-seen date
        os.put({ ...it, read: old.read, fetchedAt: old.fetchedAt, published: old.published || it.published });
      }
    };
  }
  await done(tx);
  return added;
}

export async function getSetting(key, fallback) {
  const r = await get('settings', key);
  return r ? r.value : fallback;
}
export function setSetting(key, value, opts) { return put('settings', { key, value }, opts); }

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

/** Stable short hash (FNV-1a 53-bit-ish) for ids derived from URLs/guids. */
export function hash(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
