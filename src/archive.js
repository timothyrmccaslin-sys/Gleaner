// Favorites: save the *whole* article so it survives the original disappearing.
// Stores: Readability-extracted content, a static snapshot of the full page (scripts
// stripped, stylesheets inlined), the untouched raw HTML, and every image as a Blob.
import * as db from './db.js';
import { fetchText, fetchBlob } from './net.js';
import { sanitize, clean, bestFromSrcset } from './sanitize.js';
import { Readability } from '../vendor/readability-esm.js';

const MAX_IMG = 6 * 1024 * 1024, MAX_TOTAL = 40 * 1024 * 1024, MAX_IMAGES = 60;

export async function saveFavorite(item, feed, onStep = () => {}) {
  const base = { id: item.id, itemId: item.id, feedId: item.feedId, feedTitle: feed?.title || '', url: item.link, title: item.title, author: item.author, published: item.published, savedAt: Date.now(), favoritedAt: Date.now(), feedContent: item.content || item.summary || '' };
  let raw = '', finalUrl = item.link, article = null, snapshot = '', fetchError = null;
  try {
    onStep('Fetching page…');
    const r = await fetchText(item.link, { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', ms: 25000 });
    raw = r.text; finalUrl = r.finalUrl;
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    const b = doc.createElement('base'); b.href = finalUrl; doc.head.prepend(b);
    onStep('Extracting article…');
    try { article = new Readability(doc.cloneNode(true), { charThreshold: 300 }).parse(); } catch { article = null; }
    snapshot = await buildSnapshot(doc, finalUrl, onStep);
  } catch (e) { fetchError = e.message; }

  const contentHtml = sanitize(article?.content || base.feedContent, finalUrl);
  if (!article && !base.feedContent) throw new Error(fetchError || 'Could not extract the article');

  onStep('Saving images…');
  const assets = [];
  const contentDoc = new DOMParser().parseFromString(`<body>${contentHtml}`, 'text/html');
  const snapDoc = snapshot ? new DOMParser().parseFromString(snapshot, 'text/html') : null;
  const imgs = [...contentDoc.querySelectorAll('img')];
  const snapImgs = snapDoc ? [...snapDoc.querySelectorAll('img')] : [];
  const urlOf = img => { const s = img.getAttribute('srcset'); return (s && bestFromSrcset(s)) || img.getAttribute('src') || ''; };
  const wanted = [...new Set([...imgs, ...snapImgs].map(urlOf).filter(u => /^https?:/.test(u)))].slice(0, MAX_IMAGES);
  const map = new Map();
  let total = 0, failed = 0;
  const queue = [...wanted];
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (queue.length) {
      const u = queue.shift();
      try {
        const blob = await fetchBlob(u);
        if (!blob.type.startsWith('image/') && !/\.(png|jpe?g|gif|webp|avif|svg)(\?|$)/i.test(u)) throw new Error('not an image');
        if (blob.size > MAX_IMG || total + blob.size > MAX_TOTAL) throw new Error('too big');
        total += blob.size;
        map.set(u, assets.length);
        assets.push({ url: u, blob, type: blob.type });
        onStep(`Saving images… ${assets.length}/${wanted.length}`);
      } catch { failed++; }
    }
  }));
  const rewrite = img => {
    const k = map.get(urlOf(img));
    if (k === undefined) return;
    img.setAttribute('data-asset', String(k));
    img.setAttribute('data-src-orig', img.getAttribute('src') || '');
    img.removeAttribute('src'); img.removeAttribute('srcset'); img.removeAttribute('sizes');
  };
  imgs.forEach(rewrite); snapImgs.forEach(rewrite);
  contentDoc.querySelectorAll('picture source').forEach(s => s.remove());
  snapDoc?.querySelectorAll('picture source').forEach(s => s.remove());

  const fav = {
    ...base,
    url: finalUrl || item.link,
    title: article?.title || item.title,
    byline: article?.byline || item.author || '',
    siteName: article?.siteName || feed?.title || '',
    excerpt: article?.excerpt || '',
    lang: article?.lang || '',
    thumbAsset: (() => { const i = contentDoc.querySelector('img[data-asset]'); return i ? +i.dataset.asset : (assets.length ? 0 : null); })(),
    contentHtml: contentDoc.body.innerHTML,
    textContent: contentDoc.body.textContent.replace(/\s+/g, ' ').trim(),
    snapshotHtml: snapDoc ? '<!doctype html>\n' + snapDoc.documentElement.outerHTML : '',
    rawHtml: raw,
    assets,
    stats: { images: assets.length, failedImages: failed, bytes: total + raw.length * 2, extracted: !!article, fetchError },
  };
  await db.put('favorites', fav);
  return fav;
}

async function buildSnapshot(srcDoc, baseUrl, onStep) {
  const doc = srcDoc.cloneNode(true);
  doc.querySelectorAll('script, iframe, frame, object, embed, noscript, link[rel~="preload"], link[rel~="modulepreload"], link[rel~="prefetch"], meta[http-equiv]').forEach(n => n.remove());
  for (const el of doc.querySelectorAll('*')) {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || (/^(href|src|action|formaction)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) el.removeAttribute(a.name);
    }
  }
  // absolutize image + link URLs, fix lazy images
  for (const img of doc.querySelectorAll('img')) {
    const lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original');
    if (lazy && (!img.getAttribute('src') || img.getAttribute('src').startsWith('data:'))) img.setAttribute('src', lazy);
    if (img.getAttribute('src')) try { img.setAttribute('src', new URL(img.getAttribute('src'), baseUrl).toString()); } catch {}
    if (img.getAttribute('srcset')) img.setAttribute('srcset', img.getAttribute('srcset').split(',').map(s => { const [u, ...r] = s.trim().split(/\s+/); try { return [new URL(u, baseUrl), ...r].join(' '); } catch { return ''; } }).join(', '));
    img.removeAttribute('loading');
  }
  for (const a of doc.querySelectorAll('a[href]')) { try { a.href = new URL(a.getAttribute('href'), baseUrl).toString(); a.target = '_blank'; } catch {} }
  // inline stylesheets so the snapshot keeps its look offline
  const sheets = [...doc.querySelectorAll('link[rel~="stylesheet"][href]')].slice(0, 8);
  let i = 0;
  for (const l of sheets) {
    onStep(`Saving page styles… ${++i}/${sheets.length}`);
    try {
      const href = new URL(l.getAttribute('href'), baseUrl).toString();
      const r = await fetchText(href, { accept: 'text/css,*/*;q=0.1', ms: 10000 });
      if (r.text.length > 1.5e6) throw 0;
      const style = doc.createElement('style');
      style.textContent = r.text.replace(/url\(\s*(['"]?)(?!data:)([^'")]+)\1\s*\)/g, (m, q, u) => { try { return `url("${new URL(u, href)}")`; } catch { return m; } })
        .replace(/@import[^;]+;/g, '');
      if (l.media) style.media = l.media;
      l.replaceWith(style);
    } catch { l.remove(); }
  }
  return doc.documentElement.outerHTML;
}

/** Convert stored image blobs back into object URLs for display. Returns a revoke() fn. */
export function hydrateAssets(root, fav) {
  const urls = [];
  root.querySelectorAll('img[data-asset]').forEach(img => {
    const a = fav.assets?.[+img.dataset.asset];
    if (!a) return;
    const u = URL.createObjectURL(a.blob);
    urls.push(u);
    img.src = u;
  });
  return () => urls.forEach(u => URL.revokeObjectURL(u));
}

/** Snapshot HTML with images embedded as data URLs (for the sandboxed iframe view). */
export async function snapshotForFrame(fav) {
  if (!fav.snapshotHtml) return '';
  const doc = new DOMParser().parseFromString(fav.snapshotHtml, 'text/html');
  const toData = blob => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
  const cache = new Map();
  for (const img of doc.querySelectorAll('img[data-asset]')) {
    const k = +img.dataset.asset, a = fav.assets?.[k];
    if (!a) continue;
    if (!cache.has(k)) cache.set(k, await toData(a.blob));
    img.src = cache.get(k);
  }
  return '<!doctype html>\n' + doc.documentElement.outerHTML;
}

export function removeFavorite(id) { return db.del('favorites', id); }
