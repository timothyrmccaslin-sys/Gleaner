/**
 * Gleaner fetch proxy — a tiny, locked-down Cloudflare Worker.
 *
 * Browsers can't read most RSS feeds or article pages from another origin (CORS).
 * This Worker fetches a public http(s) URL on the app's behalf and returns it with
 * CORS headers for the Gleaner origin only.
 *
 *   GET /?url=https%3A%2F%2Fexample.com%2Ffeed.xml
 *
 * Safeguards: GET/HEAD/OPTIONS only · http(s) on default ports only · no credentials
 * in URLs · private / loopback / link-local / internal hosts blocked (literal IPs and
 * DNS answers, checked on every redirect hop) · 20 s timeout · 15 MB cap · cookies
 * never forwarded either way · CORS limited to ALLOWED_ORIGINS (+ localhost).
 *
 * Private access: every non-OPTIONS request must carry the header
 *   X-Gleaner-Key: <ACCESS_KEY>
 * where ACCESS_KEY is a Worker *secret* (never stored in this repo). Set it with
 *   npx wrangler secret put ACCESS_KEY
 * If the secret is missing the proxy refuses everything (fails closed).
 *
 * Sync (same key): /sync/pull, /sync/push, /sync/blob/:favId[/:part], /sync/prune backed by D1
 * (binding DB). Favorites and highlights sync inside a rolling window (SYNC_WINDOW_DAYS, default 30):
 * older rows are hard-deleted by a daily cron (no tombstones), so devices keep their copies.
 */

const MAX_BYTES = 15 * 1024 * 1024;
const TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 5;
const DEFAULT_ORIGINS = 'https://timothyrmccaslin-sys.github.io';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 GleanerRSS/1.0 (+https://github.com/timothyrmccaslin-sys/Gleaner)';

export default {
  async scheduled(event, env, ctx) {
    if (env.DB) ctx.waitUntil(pruneWindow(env, null));
  },
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = isAllowedOrigin(origin, env);
    const reqUrl = new URL(request.url);
    const isSync = reqUrl.pathname.startsWith('/sync/');
    const cors = allowed ? {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Accept, Content-Type, X-Gleaner-Key, X-Gleaner-Space',
      'Access-Control-Expose-Headers': 'X-Final-URL, Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    } : { 'Vary': 'Origin' };

    if (request.method === 'OPTIONS') return new Response(null, { status: allowed ? 204 : 403, headers: cors });
    const okMethods = isSync ? ['GET', 'POST', 'PUT', 'DELETE'] : ['GET', 'HEAD'];
    if (!okMethods.includes(request.method)) return err(405, 'Method not allowed', cors);
    if (!allowed) return err(403, 'Origin not allowed', cors);
    if (!(await keyOk(request.headers.get('X-Gleaner-Key'), env && env.ACCESS_KEY))) {
      return err(401, 'Access key required', { ...cors, 'WWW-Authenticate': 'X-Gleaner-Key' });
    }
    if (isSync) {
      try { return await syncHandler(request, env, reqUrl, cors); }
      catch (e) { return err(500, 'Sync error: ' + String(e && e.message || e).slice(0, 200), cors); }
    }

    if (reqUrl.pathname === '/health') return json({ ok: true }, cors);
    const raw = reqUrl.searchParams.get('url');
    if (!raw) return err(400, 'Missing ?url=', cors);

    let target;
    try { target = new URL(raw); } catch { return err(400, 'Bad URL', cors); }

    try {
      let res, hops = 0;
      while (true) {
        const problem = await checkTarget(target);
        if (problem) return err(403, problem, cors);
        res = await fetch(target.toString(), {
          method: request.method,
          redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: {
            'User-Agent': UA,
            'Accept': request.headers.get('Accept') || 'application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.8',
          },
          cf: { cacheTtl: 300, cacheEverything: true },
        });
        if (res.status >= 300 && res.status < 400 && res.headers.get('Location')) {
          if (++hops > MAX_REDIRECTS) return err(508, 'Too many redirects', cors);
          target = new URL(res.headers.get('Location'), target);
          continue;
        }
        break;
      }

      const len = Number(res.headers.get('Content-Length') || 0);
      if (len > MAX_BYTES) return err(413, 'Response too large', cors);

      const headers = new Headers(cors);
      headers.set('Content-Type', res.headers.get('Content-Type') || 'application/octet-stream');
      headers.set('X-Final-URL', target.toString());
      headers.set('Cache-Control', 'private, max-age=120');
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Content-Security-Policy', "default-src 'none'; sandbox");

      if (request.method === 'HEAD' || !res.body) return new Response(null, { status: res.status, headers });

      // Stream through, aborting if the body exceeds the cap.
      let seen = 0;
      const limiter = new TransformStream({
        transform(chunk, ctl) {
          seen += chunk.byteLength;
          if (seen > MAX_BYTES) ctl.error(new Error('Response too large'));
          else ctl.enqueue(chunk);
        },
      });
      return new Response(res.body.pipeThrough(limiter), { status: res.status, headers });
    } catch (e) {
      const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
      return err(timeout ? 504 : 502, timeout ? 'Upstream timed out' : 'Upstream fetch failed', cors);
    }
  },
};

/** Constant-time key check (hash both sides to equal length, then XOR-compare). */
async function keyOk(given, expected) {
  if (!expected || typeof given !== 'string' || !given) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, expected].map(v => crypto.subtle.digest('SHA-256', enc.encode(v))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function isAllowedOrigin(origin, env) {
  if (!origin) return false;
  const list = String((env && env.ALLOWED_ORIGINS) || DEFAULT_ORIGINS).split(',').map(s => s.trim()).filter(Boolean);
  if (list.includes(origin)) return true;
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch { return false; }
}

async function checkTarget(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http(s) URLs are allowed';
  if (u.username || u.password) return 'Credentials in URLs are not allowed';
  if (u.port && !['80', '443'].includes(u.port)) return 'Only default ports are allowed';
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host.includes('.') && !host.includes(':')) return 'Single-label hosts are not allowed';
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/.test(host)) return 'Internal hosts are not allowed';
  if (isIPv4(host)) return isPrivateV4(host) ? 'Private addresses are not allowed' : null;
  if (host.includes(':')) return isPrivateV6(host) ? 'Private addresses are not allowed' : null;
  // Resolve via DNS-over-HTTPS and reject names that point at private space.
  for (const type of ['A', 'AAAA']) {
    try {
      const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(4000),
      });
      const j = await r.json();
      for (const a of j.Answer || []) {
        if (a.type === 1 && isPrivateV4(a.data)) return 'Host resolves to a private address';
        if (a.type === 28 && isPrivateV6(a.data)) return 'Host resolves to a private address';
      }
    } catch { /* DNS check is best effort; Workers can't reach private networks anyway */ }
  }
  return null;
}

function isIPv4(h) { return /^\d{1,3}(\.\d{1,3}){3}$/.test(h); }
function isPrivateV4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => n > 255)) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}
function isPrivateV6(ip) {
  const h = ip.toLowerCase();
  if (h === '::' || h === '::1') return true;
  const m = h.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (m) return isPrivateV4(m[1]);
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(h) || h.startsWith('64:ff9b') || h.startsWith('2001:db8');
}

function err(status, message, cors) { return json({ error: message }, cors, status); }
function json(obj, cors, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

// ---------------- Sync (D1) ----------------
const STORES = new Set(['categories', 'feeds', 'favorites', 'highlights', 'settings', 'reads']);
const MAX_PUSH = 24;              // worst case 24 upserts + 24 blob deletes + 1 = 49 D1 queries (free plan cap: 50)
const DAY = 864e5;
const windowMs = env => Math.max(1, Number((env && env.SYNC_WINDOW_DAYS) || 30)) * DAY;
// Window-limited stores: favorites age by when they were favorited, highlights by their last edit.
const WINDOW_SQL = `NOT ((store = 'favorites' AND COALESCE(fav_at, updated_at) < ?) OR (store = 'highlights' AND updated_at < ?))`;

/** Hard-delete rows that aged out of the sync window (all spaces, or one). Never writes tombstones. */
async function pruneWindow(env, space) {
  const cutoff = Date.now() - windowMs(env);
  const db = env.DB;
  const sp = space === null ? '' : 'AND space = ?2';
  const bind = st => space === null ? st.bind(cutoff) : st.bind(cutoff, space);
  const res = await db.batch([
    bind(db.prepare(`DELETE FROM blobs WHERE (space, fav_id) IN (SELECT space, id FROM records WHERE store = 'favorites' AND COALESCE(fav_at, updated_at) < ?1 ${sp})`)),
    bind(db.prepare(`DELETE FROM records WHERE store = 'favorites' AND COALESCE(fav_at, updated_at) < ?1 ${sp}`)),
    bind(db.prepare(`DELETE FROM records WHERE store = 'highlights' AND updated_at < ?1 ${sp}`)),
  ]);
  return { cutoff, blobParts: res[0].meta.changes, favorites: res[1].meta.changes, highlights: res[2].meta.changes };
}
const MAX_DATA = 256 * 1024;      // per record JSON
const MAX_PART = 1024 * 1024;     // per blob part (D1 rows max out at 2 MB)
const MAX_PARTS = 64;

async function syncHandler(request, env, url, cors) {
  if (!env.DB) return err(503, 'Sync storage not configured', cors);
  const db = env.DB;
  const path = url.pathname.split('/').filter(Boolean); // ['sync', ...]
  const op = path[1];
  // Optional isolated namespace (used by automated tests); '' is the real data.
  const space = request.headers.get('X-Gleaner-Space') || '';
  if (!/^[a-z0-9-]{0,40}$/.test(space)) return err(400, 'Bad space', cors);

  if (op === 'pull' && request.method === 'GET') {
    const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
    const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '500', 10) || 500));
    const cutoff = Date.now() - windowMs(env);
    // Read one page by seq, then drop aged-out rows (so the cursor still advances past them).
    const { results } = await db.prepare('SELECT store, id, data, updated_at, deleted, seq, fav_at FROM records WHERE space = ? AND seq > ? ORDER BY seq LIMIT ?').bind(space, since, limit).all();
    const next = results.length ? results[results.length - 1].seq : since;
    const changes = results.filter(r => !((r.store === 'favorites' && (r.fav_at ?? r.updated_at) < cutoff) || (r.store === 'highlights' && r.updated_at < cutoff)));
    return json({ changes, next, more: results.length === limit, windowDays: windowMs(env) / DAY }, cors);
  }

  if (op === 'push' && request.method === 'POST') {
    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > MAX_PUSH * MAX_DATA) return err(413, 'Push too large', cors);
    const body = await request.json();
    const changes = Array.isArray(body && body.changes) ? body.changes : null;
    if (!changes || changes.length > MAX_PUSH) return err(400, `Send 1-${MAX_PUSH} changes`, cors);
    const stmts = [];
    const upsert = db.prepare(`INSERT INTO records (space, store, id, data, updated_at, deleted, seq, fav_at)
      VALUES (?7, ?1, ?2, ?3, ?4, ?5, (SELECT v FROM counter WHERE k = 1) + ?6, ?8)
      ON CONFLICT (space, store, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, deleted = excluded.deleted, seq = excluded.seq, fav_at = excluded.fav_at
      WHERE excluded.updated_at > records.updated_at`);
    const cutoff = Date.now() - windowMs(env);
    let n = 0, skipped = 0;
    for (const c of changes) {
      if (!c || !STORES.has(c.store) || typeof c.id !== 'string' || !c.id || c.id.length > 200) return err(400, 'Bad change', cors);
      const updated = Number(c.updatedAt);
      if (!Number.isFinite(updated) || updated <= 0) return err(400, 'Bad updatedAt', cors);
      const deleted = c.deleted ? 1 : 0;
      const data = deleted ? null : (typeof c.data === 'string' ? c.data : JSON.stringify(c.data ?? null));
      if (data && data.length > MAX_DATA) return err(413, 'Record too large', cors);
      // Favorites carry favoritedAt; an explicit unfavorite (tombstone) ages from the moment it happened.
      let favAt = null;
      if (c.store === 'favorites') favAt = deleted ? updated : (Number(c.favoritedAt) || updated);
      const aged = (c.store === 'favorites' && favAt < cutoff) || (c.store === 'highlights' && updated < cutoff);
      if (aged) { skipped++; continue; } // outside the sync window: accepted but not stored
      stmts.push(upsert.bind(c.store, c.id, data, updated, deleted, ++n, space, favAt));
      if (deleted && c.store === 'favorites') stmts.push(db.prepare('DELETE FROM blobs WHERE space = ? AND fav_id = ?').bind(space, c.id));
    }
    if (n) {
      stmts.push(db.prepare('UPDATE counter SET v = v + ? WHERE k = 1').bind(n));
      await db.batch(stmts); // one transaction
    }
    return json({ ok: true, count: n, skipped }, cors);
  }

  // ---- device-to-device (WebRTC) signaling: presence + short-lived offers/answers ----
  if (op === 'presence' && request.method === 'POST') {
    const b = await request.json();
    const id = String(b.deviceId || '');
    if (!/^[a-zA-Z0-9-]{8,64}$/.test(id)) return err(400, 'Bad deviceId', cors);
    const now = Date.now();
    const res = await db.batch([
      db.prepare(`INSERT INTO presence (space, device_id, name, last_updated, fav_count, seen_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (space, device_id) DO UPDATE SET name = excluded.name, last_updated = excluded.last_updated, fav_count = excluded.fav_count, seen_at = excluded.seen_at`)
        .bind(space, id, String(b.name || 'Device').slice(0, 60), Number(b.lastUpdated) || 0, Number(b.favCount) || 0, now),
      db.prepare('SELECT device_id, name, last_updated, fav_count, seen_at FROM presence WHERE space = ? AND seen_at > ?').bind(space, now - 60000),
      db.prepare('SELECT id, from_device, kind, payload, created_at FROM signals WHERE space = ? AND to_device = ? ORDER BY id').bind(space, id),
      db.prepare('DELETE FROM signals WHERE space = ? AND (to_device = ? OR created_at < ?)').bind(space, id, now - 300000),
      db.prepare('DELETE FROM presence WHERE seen_at < ?').bind(now - 7 * 864e5),
    ]);
    return json({ now, devices: res[1].results, signals: res[2].results }, cors);
  }
  if (op === 'signal' && request.method === 'POST') {
    const b = await request.json();
    const okId = v => /^[a-zA-Z0-9-]{8,64}$/.test(String(v || ''));
    if (!okId(b.to) || !okId(b.from)) return err(400, 'Bad device id', cors);
    if (!['offer', 'answer', 'decline', 'bye'].includes(b.kind)) return err(400, 'Bad kind', cors);
    const payload = JSON.stringify(b.payload ?? null);
    if (payload.length > 64 * 1024) return err(413, 'Signal too large', cors);
    await db.prepare('INSERT INTO signals (space, to_device, from_device, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(space, b.to, b.from, b.kind, payload, Date.now()).run();
    return json({ ok: true }, cors);
  }

  if (op === 'prune' && request.method === 'POST') {
    return json({ ok: true, ...(await pruneWindow(env, space)) }, cors);
  }

  if (op === 'blob') {
    const favId = path[2];
    if (!favId || favId.length > 200) return err(400, 'Bad id', cors);
    if (request.method === 'DELETE') {
      await db.prepare('DELETE FROM blobs WHERE space = ? AND fav_id = ?').bind(space, favId).run();
      return json({ ok: true }, cors);
    }
    const part = parseInt(path[3], 10);
    if (!(part >= 0 && part < MAX_PARTS)) return err(400, 'Bad part', cors);
    if (request.method === 'PUT') {
      const len = Number(request.headers.get('Content-Length') || 0);
      if (len > MAX_PART) return err(413, 'Part too large', cors);
      const buf = await request.arrayBuffer();
      if (buf.byteLength > MAX_PART || !buf.byteLength) return err(413, 'Bad part size', cors);
      await db.prepare('INSERT OR REPLACE INTO blobs (space, fav_id, part, data) VALUES (?, ?, ?, ?)').bind(space, favId, part, buf).run();
      return json({ ok: true, bytes: buf.byteLength }, cors);
    }
    if (request.method === 'GET') {
      const row = await db.prepare('SELECT data FROM blobs WHERE space = ? AND fav_id = ? AND part = ?').bind(space, favId, part).first();
      if (!row) return err(404, 'Not found', cors);
      const bytes = row.data instanceof ArrayBuffer ? new Uint8Array(row.data) : new Uint8Array(row.data);
      return new Response(bytes, { headers: { ...cors, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
    }
  }
  return err(404, 'Unknown sync endpoint', cors);
}
