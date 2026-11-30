// "Sync from device": copy favorites (all of them, including ones older than the cloud
// window) straight from another of your devices over a WebRTC data channel.
// Signaling (presence + offer/answer) goes through the Worker, gated by the access key.
import * as db from './db.js';
import { DEFAULT_PROXY } from './net.js';
import { packFavorite, unpackFavorite, gunzip } from './sync.js';

const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }] };
const CHUNK = 16 * 1024;
const IDLE_MS = 10000, ACTIVE_MS = 1000;
const FAV_HEAVY = ['contentHtml', 'snapshotHtml', 'rawHtml', 'assets', 'feedContent', 'textContent', '_pending'];

const S = { deviceId: null, devices: [], timer: null, active: 0, waiters: new Map(), consent: null, serving: false };
export const p2pState = S;

function space() { try { return localStorage.getItem('gl-sync-space') || ''; } catch { return ''; } }
async function endpoint() {
  const proxy = (await db.getSetting('proxy', DEFAULT_PROXY) || '').trim();
  const key = (await db.getSetting('accessKey', '') || '').trim();
  if (!proxy || !key) return null;
  return { base: new URL('sync/', new URL(proxy).origin + '/').toString(), key };
}
async function api(path, body) {
  const ep = await endpoint();
  if (!ep) throw new Error('Add your access key first');
  const headers = { 'X-Gleaner-Key': ep.key, 'Content-Type': 'application/json' };
  if (space()) headers['X-Gleaner-Space'] = space();
  const res = await fetch(ep.base + path, { method: 'POST', headers, body: JSON.stringify(body), credentials: 'omit' });
  if (!res.ok) { let m = `HTTP ${res.status}`; try { m = (await res.json()).error || m; } catch {} throw new Error(m); }
  return res.json();
}

export async function deviceId() {
  if (S.deviceId) return S.deviceId;
  let id = await db.getSetting('deviceId', '');
  if (!id) { id = 'd-' + db.uid().replace(/[^a-zA-Z0-9]/g, '').slice(0, 24); await db.setSetting('deviceId', id); }
  return (S.deviceId = id);
}
export function deviceName() {
  const ua = navigator.userAgent;
  const os = /iPad|Macintosh.*Mobile|Macintosh(?=.*Safari)(?!.*Chrome)/.test(ua) && navigator.maxTouchPoints > 1 ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  return `${os} · ${br}${standalone ? ' (app)' : ''}`;
}
async function summary() {
  const favs = await db.getAll('favorites');
  let last = 0;
  for (const f of favs) last = Math.max(last, f.updatedAt || 0, f.savedAt || 0);
  return { favCount: favs.length, lastUpdated: last };
}

// ---------- presence / signaling loop ----------
async function heartbeat() {
  if (!(await endpoint()) || document.visibilityState !== 'visible') return S.devices;
  const me = await deviceId();
  const r = await api('presence', { deviceId: me, name: (await db.getSetting('deviceName', '')) || deviceName(), ...(await summary()) });
  S.devices = r.devices.filter(d => d.device_id !== me).sort((a, b) => b.last_updated - a.last_updated);
  for (const sig of r.signals) handleSignal(sig);
  return S.devices;
}
function schedule() {
  clearTimeout(S.timer);
  S.timer = setTimeout(async () => { try { await heartbeat(); } catch {} schedule(); }, S.active ? ACTIVE_MS : IDLE_MS);
}
export function startPresence(consentFn) {
  S.consent = consentFn;
  schedule();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') heartbeat().catch(() => {}); });
  heartbeat().catch(() => {});
}
export async function listDevices() { return heartbeat(); }

function handleSignal(sig) {
  const payload = JSON.parse(sig.payload || 'null');
  if (sig.kind === 'offer') serve(sig.from_device, payload).catch(e => console.warn('p2p serve failed', e));
  else S.waiters.get(sig.from_device)?.(sig.kind, payload);
}
const send = (to, kind, payload) => deviceId().then(from => api('signal', { to, from, kind, payload }));

function gatherDone(pc, ms = 5000) {
  return new Promise(res => {
    if (pc.iceGatheringState === 'complete') return res();
    const t = setTimeout(res, ms);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
}

// ---------- sending side ----------
async function serve(from, offer) {
  const who = S.devices.find(d => d.device_id === from)?.name || offer?.name || 'Another device';
  if (S.serving) return send(from, 'decline', { reason: 'busy' });
  const ok = S.consent ? await S.consent(who) : false;
  if (!ok) return send(from, 'decline', { reason: 'declined' });
  S.serving = true; S.active++;
  const pc = new RTCPeerConnection(ICE);
  const finish = () => { S.serving = false; S.active = Math.max(0, S.active - 1); try { pc.close(); } catch {} dispatchEvent(new CustomEvent('gleaner:p2p-served')); };
  const timeout = setTimeout(finish, 10 * 60e3);
  pc.ondatachannel = e => {
    const ch = e.channel; ch.binaryType = 'arraybuffer'; ch.bufferedAmountLowThreshold = 256 * 1024;
    const drain = () => new Promise(r => { if (ch.bufferedAmount < 1024 * 1024) return r(); ch.onbufferedamountlow = () => { ch.onbufferedamountlow = null; r(); }; });
    ch.onmessage = async m => {
      const msg = JSON.parse(m.data);
      if (msg.t === 'hello') {
        const favs = (await db.getAll('favorites')).filter(f => !f._pending);
        const hls = await db.getAll('highlights');
        ch.send(JSON.stringify({ t: 'manifest', name: deviceName(), favs: favs.map(f => ({ id: f.id, updatedAt: f.updatedAt || f.savedAt || 0, title: f.title })), hls }));
      } else if (msg.t === 'get') {
        const fav = await db.get('favorites', msg.id);
        if (!fav || fav._pending) { ch.send(JSON.stringify({ t: 'missing', id: msg.id })); return; }
        const { bytes, enc } = await packFavorite(fav);
        const meta = { ...fav }; for (const k of FAV_HEAVY) delete meta[k];
        ch.send(JSON.stringify({ t: 'fav', id: fav.id, meta, enc, size: bytes.length }));
        for (let o = 0; o < bytes.length; o += CHUNK) { await drain(); ch.send(bytes.slice(o, o + CHUNK)); }
        await drain();
        ch.send(JSON.stringify({ t: 'end', id: fav.id }));
      } else if (msg.t === 'done') { clearTimeout(timeout); setTimeout(finish, 500); }
    };
    ch.onclose = () => { clearTimeout(timeout); finish(); };
  };
  await pc.setRemoteDescription(offer.sdp);
  await pc.setLocalDescription(await pc.createAnswer());
  await gatherDone(pc);
  await send(from, 'answer', { sdp: pc.localDescription });
}

// ---------- receiving side ----------
/**
 * Pull every favorite (and all highlights) this device lacks from `target`.
 * onProgress({ phase, done, total, title, bytes }) is called as items arrive.
 */
export async function pullFrom(target, onProgress = () => {}) {
  const me = await deviceId();
  S.active++; schedule();
  const pc = new RTCPeerConnection(ICE);
  const ch = pc.createDataChannel('gleaner', { ordered: true });
  ch.binaryType = 'arraybuffer';
  const cleanup = () => { S.waiters.delete(target); S.active = Math.max(0, S.active - 1); try { ch.close(); pc.close(); } catch {} };
  try {
    onProgress({ phase: 'Asking the other device…' });
    await pc.setLocalDescription(await pc.createOffer());
    await gatherDone(pc);
    const answered = new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('No answer — is Gleaner open on that device, and did it allow the request?')), 75000);
      S.waiters.set(target, (kind, payload) => {
        clearTimeout(t);
        if (kind === 'answer') res(payload); else rej(new Error(payload?.reason === 'busy' ? 'That device is busy with another transfer' : 'The other device declined'));
      });
    });
    await send(target, 'offer', { sdp: pc.localDescription, name: deviceName(), from: me });
    onProgress({ phase: 'Waiting for the other device to allow…' });
    const ans = await answered;
    await pc.setRemoteDescription(ans.sdp);
    onProgress({ phase: 'Connecting…' });
    await new Promise((res, rej) => {
      if (ch.readyState === 'open') return res();
      const t = setTimeout(() => rej(new Error('Couldn’t connect directly. Both devices may be behind strict networks (e.g. cellular) — try the same Wi-Fi.')), 25000);
      ch.onopen = () => { clearTimeout(t); res(); };
    });

    // message pump
    const queue = []; let wake = null;
    ch.onmessage = m => { queue.push(m.data); wake?.(); };
    let closed = false; ch.onclose = () => { closed = true; wake?.(); };
    const next = async () => { while (!queue.length) { if (closed) throw new Error('Connection closed — run it again to resume'); await new Promise(r => (wake = r)); wake = null; } return queue.shift(); };

    ch.send(JSON.stringify({ t: 'hello' }));
    const manifest = JSON.parse(await next());
    // highlights: merge by id, newest edit wins
    let hlAdded = 0;
    for (const h of manifest.hls || []) {
      const local = await db.get('highlights', h.id);
      if (!local || (local.updatedAt || local.createdAt || 0) < (h.updatedAt || h.createdAt || 0)) { await db.put('highlights', h, { fromSync: true }); hlAdded++; }
    }
    const need = [];
    for (const f of manifest.favs) {
      const local = await db.get('favorites', f.id);
      if (!local || local._pending || (local.updatedAt || local.savedAt || 0) < f.updatedAt) need.push(f);
    }
    const skipped = manifest.favs.length - need.length;
    let done = 0, bytes = 0;
    onProgress({ phase: 'Copying', done, total: need.length, skipped });
    for (const f of need) {
      ch.send(JSON.stringify({ t: 'get', id: f.id }));
      const head = JSON.parse(await next());
      if (head.t === 'missing') { done++; continue; }
      const buf = new Uint8Array(head.size); let off = 0;
      for (;;) {
        const m = await next();
        if (typeof m === 'string') { const e = JSON.parse(m); if (e.t === 'end') break; continue; }
        const c = new Uint8Array(m); buf.set(c, off); off += c.length;
        onProgress({ phase: 'Copying', done, total: need.length, skipped, title: f.title, bytes: bytes + off });
      }
      const full = { ...head.meta, ...unpackFavorite(await gunzip(buf, head.enc)) };
      await db.put('favorites', full, { fromSync: true });  // saved per item, so an interrupted run resumes
      done++; bytes += head.size;
      onProgress({ phase: 'Copying', done, total: need.length, skipped, title: f.title, bytes });
    }
    ch.send(JSON.stringify({ t: 'done' }));
    await new Promise(r => setTimeout(r, 300));
    return { copied: done, skipped, highlights: hlAdded, bytes, from: manifest.name };
  } finally { cleanup(); }
}
