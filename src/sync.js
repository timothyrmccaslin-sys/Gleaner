// Device sync: local-first. IndexedDB stays the UI's source of truth; changes are pushed
// from the outbox and pulled by server sequence number. Last-write-wins per record
// (updatedAt), deletions are tombstones. Favorites' full content travels as a gzip'd
// bundle split into 1 MB parts.
import * as db from './db.js';
import { DEFAULT_PROXY } from './net.js';

const PUSH_BATCH = 20;
export const WINDOW_DAYS = 30;
const windowCutoff = () => Date.now() - WINDOW_DAYS * 864e5;
export const favAt = f => f.favoritedAt || f.savedAt || f.updatedAt || 0;
/** Favorites (by favorited date) and highlights (by last edit) only sync inside the rolling window. */
export const inWindow = (store, rec) => store === 'favorites' ? favAt(rec) >= windowCutoff() : store === 'highlights' ? (rec.updatedAt || 0) >= windowCutoff() : true;
const PART = 900 * 1024;
const LOCAL_ONLY_FEED = ['lastFetched', 'error'];
const FAV_HEAVY = ['contentHtml', 'snapshotHtml', 'rawHtml', 'assets', 'feedContent', 'textContent'];

const state = { running: null, again: false, lastError: null, status: 'idle' };
export const syncState = state;
const emit = (type, detail) => dispatchEvent(new CustomEvent(type, { detail }));

async function endpoint() {
  const proxy = (await db.getSetting('proxy', DEFAULT_PROXY) || '').trim();
  const key = (await db.getSetting('accessKey', '') || '').trim();
  if (!proxy || !key) return null;
  return { base: new URL('sync/', new URL(proxy).origin + '/').toString(), key };
}
function space() { try { return localStorage.getItem('gl-sync-space') || ''; } catch { return ''; } }
async function api(ep, path, init = {}) {
  const headers = { 'X-Gleaner-Key': ep.key, ...(init.headers || {}) };
  if (space()) headers['X-Gleaner-Space'] = space();
  const res = await fetch(ep.base + path, { ...init, headers, credentials: 'omit', signal: AbortSignal.timeout?.(45000) });
  if (res.status === 401) { emit('gleaner:needkey', { hadKey: true }); throw Object.assign(new Error('Access key rejected'), { code: 'NEED_KEY' }); }
  if (!res.ok) { let m = `HTTP ${res.status}`; try { m = (await res.json()).error || m; } catch {} throw new Error(m); }
  return res;
}

// ---------- favorite bundles ----------
async function gzip(bytes) {
  if (typeof CompressionStream === 'undefined') return { bytes, enc: 'raw' };
  const out = await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  return { bytes: new Uint8Array(out), enc: 'gzip' };
}
export async function gunzip(bytes, enc) {
  if (enc !== 'gzip') return bytes;
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}
export async function packFavorite(fav) {
  const assets = fav.assets || [];
  const bins = await Promise.all(assets.map(a => a.blob.arrayBuffer()));
  const header = new TextEncoder().encode(JSON.stringify({
    v: 1, contentHtml: fav.contentHtml, snapshotHtml: fav.snapshotHtml, rawHtml: fav.rawHtml, feedContent: fav.feedContent, textContent: fav.textContent,
    assets: assets.map((a, i) => ({ url: a.url, type: a.type || a.blob.type, size: bins[i].byteLength })),
  }));
  const total = 4 + header.length + bins.reduce((s, b) => s + b.byteLength, 0);
  const buf = new Uint8Array(total);
  new DataView(buf.buffer).setUint32(0, header.length);
  buf.set(header, 4);
  let off = 4 + header.length;
  for (const b of bins) { buf.set(new Uint8Array(b), off); off += b.byteLength; }
  return gzip(buf);
}
export function unpackFavorite(buf) {
  const hlen = new DataView(buf.buffer, buf.byteOffset).getUint32(0);
  const h = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + hlen)));
  let off = 4 + hlen;
  const assets = h.assets.map(a => { const blob = new Blob([buf.slice(off, off + a.size)], { type: a.type }); off += a.size; return { url: a.url, type: a.type, blob }; });
  return { contentHtml: h.contentHtml, snapshotHtml: h.snapshotHtml, rawHtml: h.rawHtml, feedContent: h.feedContent, textContent: h.textContent, assets };
}
async function uploadBundle(ep, fav) {
  const { bytes, enc } = await packFavorite(fav);
  const parts = Math.max(1, Math.ceil(bytes.length / PART));
  if (parts > 60) throw new Error('Favorite too large to sync');
  const id = encodeURIComponent(fav.id);
  await api(ep, `blob/${id}`, { method: 'DELETE' });
  for (let i = 0; i < parts; i++) {
    await api(ep, `blob/${id}/${i}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes.slice(i * PART, (i + 1) * PART) });
  }
  return { parts, size: bytes.length, enc, ver: fav.updatedAt };
}
export async function downloadBundle(fav) {
  const ep = await endpoint();
  if (!ep || !fav.bundle) throw new Error('Not available');
  const chunks = [];
  for (let i = 0; i < fav.bundle.parts; i++) chunks.push(new Uint8Array(await (await api(ep, `blob/${encodeURIComponent(fav.id)}/${i}`)).arrayBuffer()));
  const all = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  const full = { ...fav, ...unpackFavorite(await gunzip(all, fav.bundle.enc)) };
  delete full._pending;
  await db.put('favorites', full, { fromSync: true });
  return full;
}

// ---------- push ----------
function toWire(store, rec) {
  const r = { ...rec };
  if (store === 'feeds') for (const k of LOCAL_ONLY_FEED) delete r[k];
  if (store === 'favorites') { for (const k of FAV_HEAVY) delete r[k]; delete r._pending; }
  return r;
}
async function push(ep) {
  let pushed = 0;
  for (;;) {
    const entries = (await db.getAll('outbox')).sort((a, b) => a.updatedAt - b.updatedAt).slice(0, PUSH_BATCH);
    if (!entries.length) return pushed;
    const changes = [], skipped = [];
    for (const e of entries) {
      if (e.deleted) { changes.push({ store: e.store, id: e.id, updatedAt: e.updatedAt, deleted: true }); continue; }
      const rec = await db.get(e.store, e.id);
      if (!rec) { changes.push({ store: e.store, id: e.id, updatedAt: e.updatedAt, deleted: true }); continue; }
      if (!inWindow(e.store, rec)) { skipped.push(e); continue; } // older than the window: stays on this device only
      if (e.store === 'favorites' && !rec._pending && (!rec.bundle || rec.bundle.ver !== rec.updatedAt)) {
        state.status = `Uploading “${(rec.title || '').slice(0, 40)}”…`; emit('gleaner:syncstatus', state);
        rec.bundle = await uploadBundle(ep, rec);
        await db.put('favorites', rec, { fromSync: true }); // keep updatedAt; just remember the bundle
      }
      changes.push({ store: e.store, id: e.id, updatedAt: rec.updatedAt || e.updatedAt, data: JSON.stringify(toWire(e.store, rec)), ...(e.store === 'favorites' ? { favoritedAt: favAt(rec) } : {}) });
    }
    if (!changes.length) { await db.delMany('outbox', skipped.map(e => e.key)); pushed += entries.length; continue; }
    await api(ep, 'push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changes }) });
    // remove entries unless they changed again meanwhile
    const now = await Promise.all(entries.map(e => db.get('outbox', e.key)));
    await db.delMany('outbox', entries.filter((e, i) => now[i] && now[i].updatedAt === e.updatedAt).map(e => e.key));
    pushed += entries.length;
  }
}

// ---------- pull ----------
async function applyChange(c, ctx) {
  const store = c.store, id = c.id, updatedAt = c.updated_at;
  if (!db.SYNCED[store]) return;
  const pending = await db.get('outbox', store + '\u0001' + id);
  if (pending && pending.updatedAt >= updatedAt) return; // our newer local change wins
  const local = await db.get(store, id);
  if (local && (local.updatedAt || 0) >= updatedAt && !(store === 'favorites' && local._pending)) return;
  if (pending) await db.del('outbox', pending.key);
  ctx.changed = true;
  if (c.deleted) {
    if (!local) return;
    if (store === 'feeds') { const F = await import('./feeds.js'); await F.deleteFeed(id, { fromSync: true }); }
    else await db.del(store, id, { fromSync: true });
    return;
  }
  const data = JSON.parse(c.data);
  data.updatedAt = updatedAt;
  if (store === 'settings' && !db.SYNC_SETTINGS.has(data.key)) return;
  if (store === 'feeds') {
    const dup = (await db.getAll('feeds', 'url', data.url))[0];
    if (dup && dup.id !== id) { const F = await import('./feeds.js'); await F.deleteFeed(dup.id, { fromSync: true }); }
    data.lastFetched = local?.lastFetched || 0; data.error = local?.error || null;
    if (!local) ctx.newFeeds = true;
  }
  if (store === 'reads') {
    await db.put('reads', data, { fromSync: true });
    const item = await db.get('items', id);
    if (item && item.read !== data.read) { item.read = data.read; await db.put('items', item, { fromSync: true }); }
    return;
  }
  if (store === 'favorites') {
    const sameBundle = local && local.bundle && data.bundle && local.bundle.ver === data.bundle.ver && !local._pending;
    const rec = sameBundle ? { ...local, ...data } : { ...data, _pending: true };
    await db.put('favorites', rec, { fromSync: true });
    if (!sameBundle) ctx.bundles.push(rec);
    return;
  }
  await db.put(store, data, { fromSync: true });
}
async function pull(ep) {
  const ctx = { changed: false, newFeeds: false, bundles: [], count: 0 };
  let since = await db.getSetting('syncSeq', 0);
  for (;;) {
    const r = await (await api(ep, `pull?since=${since}&limit=500`)).json();
    for (const c of r.changes) { await applyChange(c, ctx); ctx.count++; }
    since = r.next;
    await db.setSetting('syncSeq', since);
    if (!r.more) break;
  }
  for (const fav of ctx.bundles) {
    state.status = `Downloading “${(fav.title || '').slice(0, 40)}”…`; emit('gleaner:syncstatus', state);
    try { await downloadBundle(fav); } catch (e) { console.warn('bundle download failed', fav.id, e); }
  }
  return ctx;
}

/** First sync on this device: queue everything that already exists locally. */
async function seedOutbox() {
  if (await db.getSetting('syncSeeded', false)) return;
  const t = Date.now();
  for (const store of ['categories', 'feeds', 'favorites', 'highlights']) {
    const recs = await db.getAll(store);
    for (const r of recs) if (!r.updatedAt) { r.updatedAt = r.savedAt || r.createdAt || r.addedAt || t; await db.put(store, r, { fromSync: true }); }
    await db.putMany('outbox', recs.map(r => ({ key: store + '\u0001' + r.id, store, id: r.id, updatedAt: r.updatedAt, deleted: false })), { sync: false });
  }
  const reads = (await db.getAll('items')).filter(i => i.read).map(i => ({ id: i.id, read: true, updatedAt: t }));
  await db.putMany('reads', reads, { fromSync: true });
  await db.putMany('outbox', reads.map(r => ({ key: 'reads\u0001' + r.id, store: 'reads', id: r.id, updatedAt: t, deleted: false })), { sync: false });
  for (const k of db.SYNC_SETTINGS) {
    const s = await db.get('settings', k);
    if (s) { s.updatedAt = s.updatedAt || 1; await db.put('settings', s, { fromSync: true }); await db.put('outbox', { key: 'settings\u0001' + k, store: 'settings', id: k, updatedAt: s.updatedAt, deleted: false }, { sync: false }); }
  }
  await db.setSetting('syncSeeded', true);
}

/** Run one sync (pull, then push). Coalesces concurrent calls. */
export function syncNow(reason = 'manual') {
  if (state.running) { state.again = true; return state.running; }
  state.running = (async () => {
    let result = null;
    try {
      const ep = await endpoint();
      if (!ep) { state.status = 'Add your access key to sync'; return null; }
      if (!navigator.onLine) { state.status = 'Offline — will sync when back online'; return null; }
      state.status = 'Syncing…'; emit('gleaner:syncstatus', state);
      await seedOutbox();
      const ctx = await pull(ep);
      const pushed = await push(ep);
      const t = Date.now();
      await db.setSetting('lastSync', t);
      state.lastError = null; state.status = 'Synced';
      result = { ...ctx, pushed, at: t, reason };
      emit('gleaner:synced', result);
    } catch (e) {
      state.lastError = e.message; state.status = 'Sync failed: ' + e.message;
    } finally {
      emit('gleaner:syncstatus', state);
      state.running = null;
      if (state.again) { state.again = false; setTimeout(() => syncNow('again'), 200); }
    }
    return result;
  })();
  return state.running;
}

let timer;
export function scheduleSync(ms = 2500) { clearTimeout(timer); timer = setTimeout(() => syncNow('change'), ms); }
export async function pendingCount() { return (await db.getKeys('outbox')).length; }

export function startAutoSync() {
  db.onLocalChange(() => scheduleSync());
  addEventListener('online', () => syncNow('online'));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow('visible'); });
  setInterval(() => { if (document.visibilityState === 'visible') syncNow('interval'); }, 5 * 60e3);
}
