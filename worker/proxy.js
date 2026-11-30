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
 */

const MAX_BYTES = 15 * 1024 * 1024;
const TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 5;
const DEFAULT_ORIGINS = 'https://timothyrmccaslin-sys.github.io';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 GleanerRSS/1.0 (+https://github.com/timothyrmccaslin-sys/Gleaner)';

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = isAllowedOrigin(origin, env);
    const cors = allowed ? {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Accept, X-Gleaner-Key',
      'Access-Control-Expose-Headers': 'X-Final-URL, Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    } : { 'Vary': 'Origin' };

    if (request.method === 'OPTIONS') return new Response(null, { status: allowed ? 204 : 403, headers: cors });
    if (request.method !== 'GET' && request.method !== 'HEAD') return err(405, 'Method not allowed', cors);
    if (!allowed) return err(403, 'Origin not allowed', cors);
    if (!(await keyOk(request.headers.get('X-Gleaner-Key'), env && env.ACCESS_KEY))) {
      return err(401, 'Access key required', { ...cors, 'WWW-Authenticate': 'X-Gleaner-Key' });
    }

    const reqUrl = new URL(request.url);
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
