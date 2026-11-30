// Feed parsing (RSS 2.0, RSS 1.0/RDF, Atom, JSON Feed), autodiscovery, refresh, OPML.
import * as db from './db.js';
import { fetchText } from './net.js';
import { textOf } from './sanitize.js';

const FEED_ACCEPT = 'application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.7, */*;q=0.5';

const txt = (el, sel) => {
  if (!el) return '';
  for (const s of sel.split(',')) {
    const n = childNS(el, s.trim());
    if (n) return (n.textContent || '').trim();
  }
  return '';
};
// querySelector chokes on namespaced tags like dc:creator, so walk children by localName/prefix.
function childNS(el, name) {
  const [pfx, local] = name.includes(':') ? name.split(':') : [null, name];
  for (const c of el.children) {
    if (c.localName !== local) continue;
    if (pfx === null ? !c.prefix : c.prefix === pfx) return c;
  }
  return null;
}
function childrenNamed(el, local) { return [...el.children].filter(c => c.localName === local); }

function parseDate(s) {
  if (!s) return 0;
  let t = Date.parse(s);
  if (isNaN(t)) t = Date.parse(s.replace(/\s+(\w{3,4})$/, ' GMT')); // odd TZ abbreviations
  return isNaN(t) ? 0 : t;
}
const abs = (u, base) => { try { return new URL(u, base).toString(); } catch { return u || ''; } };

export function parseFeed(text, baseUrl) {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{')) return parseJSONFeed(JSON.parse(trimmed), baseUrl);
  const doc = new DOMParser().parseFromString(text.replace(/^\uFEFF/, ''), 'application/xml');
  if (doc.querySelector('parsererror')) return null;
  const root = doc.documentElement;
  const name = root.localName.toLowerCase();
  if (name === 'feed') return parseAtom(root, baseUrl);
  if (name === 'rss' || name === 'rdf') return parseRSS(root, baseUrl);
  return null;
}

function parseRSS(root, baseUrl) {
  const channel = childrenNamed(root, 'channel')[0] || root;
  const link = txt(channel, 'link');
  const site = abs(link, baseUrl);
  const itemEls = [...childrenNamed(channel, 'item'), ...(channel === root ? [] : childrenNamed(root, 'item'))];
  const items = itemEls.map(it => {
    const enc = childNS(it, 'enclosure');
    const media = [...it.getElementsByTagNameNS('*', 'content'), ...it.getElementsByTagNameNS('*', 'thumbnail')]
      .find(m => m.namespaceURI && m.namespaceURI.includes('search.yahoo.com/mrss') && (m.getAttribute('medium') === 'image' || /image/.test(m.getAttribute('type') || '') || m.localName === 'thumbnail'));
    const linkVal = txt(it, 'link') || (childNS(it, 'guid')?.getAttribute('isPermaLink') !== 'false' ? txt(it, 'guid') : '');
    return {
      guid: txt(it, 'guid') || linkVal || txt(it, 'title'),
      title: txt(it, 'title'),
      link: abs(linkVal, site || baseUrl),
      author: txt(it, 'dc:creator, author'),
      published: parseDate(txt(it, 'pubDate, dc:date, date, updated')),
      summary: txt(it, 'description'),
      content: txt(it, 'content:encoded, encoded'),
      image: media?.getAttribute('url') || (enc && /image/.test(enc.getAttribute('type') || '') ? enc.getAttribute('url') : ''),
    };
  });
  return { title: txt(channel, 'title') || site, siteUrl: site, items };
}

function atomLink(el, rel = 'alternate') {
  const links = childrenNamed(el, 'link');
  const l = links.find(l => (l.getAttribute('rel') || 'alternate') === rel && (!l.getAttribute('type') || /html/.test(l.getAttribute('type'))))
    || links.find(l => (l.getAttribute('rel') || 'alternate') === rel) || (rel === 'alternate' ? links[0] : null);
  return l ? l.getAttribute('href') : '';
}
function atomText(el, name) {
  const n = childNS(el, name);
  if (!n) return '';
  const type = n.getAttribute('type');
  if (type === 'xhtml') { const div = n.firstElementChild; return div ? div.innerHTML : n.textContent; }
  return n.textContent.trim();
}
function parseAtom(root, baseUrl) {
  const site = abs(atomLink(root), baseUrl);
  const items = childrenNamed(root, 'entry').map(e => {
    const media = e.getElementsByTagNameNS('*', 'thumbnail')[0];
    return {
      guid: txt(e, 'id') || atomLink(e),
      title: atomText(e, 'title').replace(/<[^>]+>/g, ''),
      link: abs(atomLink(e), site || baseUrl),
      author: txt(childNS(e, 'author'), 'name'),
      published: parseDate(txt(e, 'published') || txt(e, 'updated') || txt(e, 'issued')),
      summary: atomText(e, 'summary'),
      content: atomText(e, 'content'),
      image: media?.getAttribute('url') || '',
    };
  });
  return { title: atomText(root, 'title') || site, siteUrl: site, items };
}

function parseJSONFeed(j, baseUrl) {
  if (!j.version || !String(j.version).includes('jsonfeed')) return null;
  return {
    title: j.title || baseUrl, siteUrl: j.home_page_url || baseUrl,
    items: (j.items || []).map(i => ({
      guid: String(i.id || i.url), title: i.title || '', link: abs(i.url || i.external_url || '', baseUrl),
      author: (i.authors?.[0] || i.author || {}).name || '', published: parseDate(i.date_published || i.date_modified),
      summary: i.summary || '', content: i.content_html || (i.content_text ? escapeHTML(i.content_text) : ''), image: i.image || '',
    })),
  };
}
const escapeHTML = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Find feed URLs advertised by an HTML page. */
function discover(html, baseUrl) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const found = [...doc.querySelectorAll('link[rel~="alternate"][href]')]
    .filter(l => /(rss|atom|feed)\+?(xml|json)?/i.test(l.getAttribute('type') || ''))
    .map(l => abs(l.getAttribute('href'), baseUrl));
  // Prefer non-comment feeds
  found.sort((a, b) => /comment/i.test(a) - /comment/i.test(b));
  return [...new Set(found)];
}

/** Resolve user input (feed URL or site URL) to a parsed feed. */
export async function resolveFeed(input) {
  let url = input.trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const first = await fetchText(url, { accept: FEED_ACCEPT });
  let feed = safeParse(first.text, first.finalUrl);
  if (feed) return { url: first.finalUrl, feed };
  const candidates = discover(first.text, first.finalUrl);
  const origin = new URL(first.finalUrl).origin;
  for (const p of ['/feed', '/rss', '/rss.xml', '/atom.xml', '/feed.xml', '/index.xml', '/feeds/posts/default'])
    candidates.push(origin + p);
  for (const c of [...new Set(candidates)].slice(0, 9)) {
    try {
      const r = await fetchText(c, { accept: FEED_ACCEPT, ms: 12000 });
      feed = safeParse(r.text, r.finalUrl);
      if (feed) return { url: r.finalUrl, feed };
    } catch { /* try next */ }
  }
  throw new Error('No RSS or Atom feed found at that address.');
}
function safeParse(text, base) { try { return parseFeed(text, base); } catch { return null; } }

function toItems(feedId, parsed) {
  const now = Date.now();
  return parsed.items.filter(i => i.link || i.title).map((i, idx) => ({
    id: db.hash(feedId + '|' + (i.guid || i.link || i.title)),
    feedId,
    title: i.title || '(untitled)',
    link: i.link,
    author: i.author,
    // Undated items get a stable "first seen" time, ordered as listed.
    published: i.published || now - idx * 1000,
    summary: i.summary,
    content: i.content,
    image: i.image || firstImg(i.content || i.summary, i.link),
    excerpt: textOf(i.summary || i.content).slice(0, 280),
    read: false,
    fetchedAt: now,
  }));
}

function firstImg(html, base) {
  const m = html && html.match(/<img[^>]+src=["']([^"']+)["']/i);
  if (!m || /^data:|feeds\.feedburner|pixel|tracking|\.gif(\?|$)/i.test(m[1])) return '';
  return abs(m[1].replace(/&amp;/g, '&'), base);
}

/** Deterministic feed id so the same feed added on two devices merges into one. */
export const feedIdFor = url => 'f_' + db.hash(url);

export async function addFeed(input, categoryId) {
  const { url, feed } = await resolveFeed(input);
  const existing = (await db.getAll('feeds', 'url', url))[0];
  if (existing) throw new Error(`Already subscribed to “${existing.title}”.`);
  const f = { id: feedIdFor(url), url, title: (feed.title || url).trim(), siteUrl: feed.siteUrl, categoryId: categoryId || null, addedAt: Date.now(), lastFetched: Date.now(), error: null };
  await db.put('feeds', f);
  await db.mergeItems(toItems(f.id, feed));
  return f;
}

export async function refreshFeed(f) {
  try {
    const r = await fetchText(f.url, { accept: FEED_ACCEPT });
    const parsed = parseFeed(r.text, r.finalUrl);
    if (!parsed) throw new Error('Not a feed anymore');
    const added = await db.mergeItems(toItems(f.id, parsed));
    await db.put('feeds', { ...f, lastFetched: Date.now(), error: null }, { sync: false });
    return added;
  } catch (e) {
    if (navigator.onLine !== false) await db.put('feeds', { ...f, error: e.message, lastFetched: Date.now() }, { sync: false });
    throw e;
  }
}

/** Refresh all feeds with limited concurrency. onProgress(done,total). */
export async function refreshAll(onProgress) {
  const feeds = await db.getAll('feeds');
  let doneN = 0, added = 0, failed = 0;
  const queue = [...feeds];
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      try { added += await refreshFeed(f); } catch { failed++; }
      onProgress?.(++doneN, feeds.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, feeds.length) }, worker));
  return { added, failed, total: feeds.length };
}

/** Drop old, read-or-unread items that aren't favorited or highlighted. */
export async function prune(days) {
  if (!days) return;
  const cutoff = Date.now() - days * 864e5;
  const old = await db.getAll('items', 'published', IDBKeyRange.upperBound(cutoff));
  const keep = new Set([...(await db.getKeys('favorites')), ...(await db.getAll('highlights')).map(h => h.articleId)]);
  await db.delMany('items', old.filter(i => !keep.has(i.id) && i.fetchedAt < cutoff).map(i => i.id));
}

export async function deleteFeed(id, opts = {}) {
  const keys = await db.getKeys('items', 'feedId', id);
  const keep = new Set(await db.getKeys('favorites'));
  await db.delMany('items', keys.filter(k => !keep.has(k)));
  await db.del('feeds', id, opts);
}

// ---- OPML ----
export async function exportOPML() {
  const [cats, feeds] = await Promise.all([db.getAll('categories'), db.getAll('feeds')]);
  const x = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const line = f => `    <outline type="rss" text="${x(f.title)}" title="${x(f.title)}" xmlUrl="${x(f.url)}" htmlUrl="${x(f.siteUrl)}"/>`;
  const body = cats.sort((a, b) => a.order - b.order).map(c =>
    `  <outline text="${x(c.name)}" title="${x(c.name)}">\n${feeds.filter(f => f.categoryId === c.id).map(line).join('\n')}\n  </outline>`);
  body.push(...feeds.filter(f => !cats.some(c => c.id === f.categoryId)).map(f => line(f).slice(2)));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n<head><title>Gleaner subscriptions</title><dateCreated>${new Date().toUTCString()}</dateCreated></head>\n<body>\n${body.join('\n')}\n</body>\n</opml>\n`;
}

export function parseOPML(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Not a valid OPML file');
  const out = [];
  const walk = (el, cat) => {
    for (const o of el.children) {
      if (o.localName !== 'outline') continue;
      const url = o.getAttribute('xmlUrl');
      if (url) out.push({ url, title: o.getAttribute('title') || o.getAttribute('text') || url, siteUrl: o.getAttribute('htmlUrl') || '', category: cat });
      else walk(o, o.getAttribute('title') || o.getAttribute('text') || cat);
    }
  };
  walk(doc.querySelector('body') || doc.documentElement, null);
  return out;
}
