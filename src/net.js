// Network layer: direct fetch first, then the CORS proxy.
import { getSetting } from './db.js';

export const DEFAULT_PROXY = 'https://gleaner-proxy.timothymccaslin.workers.dev/';
const directBlocked = new Set(); // hosts that failed a direct (CORS) fetch this session

async function proxyBase() {
  const p = await getSetting('proxy', DEFAULT_PROXY);
  return (p || '').trim();
}

function timeout(ms) { return AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined; }

/**
 * Fetch a cross-origin URL. Returns { res, finalUrl, via }.
 * opts.accept sets Accept; opts.ms sets timeout.
 */
export async function xfetch(url, opts = {}) {
  const u = new URL(url);
  const headers = opts.accept ? { Accept: opts.accept } : undefined;
  const ms = opts.ms || 25000;
  let lastErr;
  if (!directBlocked.has(u.host) && opts.direct !== false) {
    try {
      const res = await fetch(u, { headers, mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal: timeout(ms) });
      if (res.ok) return { res, finalUrl: res.url || url, via: 'direct' };
      lastErr = new Error(`HTTP ${res.status}`);
      if (res.status === 404 || res.status === 410) throw lastErr;
    } catch (e) {
      if (e === lastErr) throw e;
      lastErr = e;
      directBlocked.add(u.host);
    }
  }
  const base = await proxyBase();
  if (!base) throw new Error('This site blocks direct browser access. Set a fetch proxy in Settings.');
  const pu = new URL(base);
  pu.searchParams.set('url', u.toString());
  const key = (await getSetting('accessKey', '') || '').trim();
  const res = await fetch(pu, { headers: { ...(headers || {}), ...(key ? { 'X-Gleaner-Key': key } : {}) }, credentials: 'omit', signal: timeout(ms + 5000) });
  if (res.status === 401) {
    dispatchEvent(new CustomEvent('gleaner:needkey', { detail: { hadKey: !!key } }));
    const e = new Error(key ? 'Access key rejected — check it in Settings' : 'Access key required — add it in Settings');
    e.code = 'NEED_KEY';
    throw e;
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = await res.clone().json(); if (j.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  return { res, finalUrl: res.headers.get('X-Final-URL') || url, via: 'proxy' };
}

export async function fetchText(url, opts) {
  const { res, finalUrl, via } = await xfetch(url, opts);
  const buf = await res.arrayBuffer();
  const type = res.headers.get('Content-Type') || '';
  return { text: decode(buf, type), type, finalUrl, via };
}

export async function fetchBlob(url, opts) {
  const { res } = await xfetch(url, { ms: 20000, ...opts });
  return res.blob();
}

/** Decode respecting charset from header, XML prolog or <meta charset>. */
function decode(buf, type) {
  let cs = (type.match(/charset=["']?([\w-]+)/i) || [])[1];
  if (!cs) {
    const head = new TextDecoder('latin1').decode(buf.slice(0, 2048));
    cs = (head.match(/<\?xml[^>]+encoding=["']([\w-]+)/i) || head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1];
  }
  try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}
