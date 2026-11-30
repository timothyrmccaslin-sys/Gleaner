// Minimal promise wrapper around IndexedDB. Every bit of Gleaner's data lives here.
const DB_NAME = 'gleaner';
const VERSION = 1;
let dbp;

export function openDB() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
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
export async function put(store, value) {
  const db = await openDB();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).put(value);
  await done(tx);
  return value;
}
export async function putMany(store, values) {
  if (!values.length) return;
  const db = await openDB();
  const tx = db.transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  for (const v of values) os.put(v);
  await done(tx);
}
export async function del(store, key) {
  const db = await openDB();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).delete(key);
  await done(tx);
}
export async function delMany(store, keys) {
  if (!keys.length) return;
  const db = await openDB();
  const tx = db.transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  for (const k of keys) os.delete(k);
  await done(tx);
}
export async function getKeys(store, index, query) {
  const db = await openDB();
  const os = db.transaction(store).objectStore(store);
  return wrap((index ? os.index(index) : os).getAllKeys(query));
}
/** Insert new items without clobbering read/starred state on existing ones. Returns count added. */
export async function mergeItems(items) {
  if (!items.length) return 0;
  const db = await openDB();
  const tx = db.transaction('items', 'readwrite');
  const os = tx.objectStore('items');
  let added = 0;
  for (const it of items) {
    const r = os.get(it.id);
    r.onsuccess = () => {
      const old = r.result;
      if (!old) { os.put(it); added++; }
      else {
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
export function setSetting(key, value) { return put('settings', { key, value }); }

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
