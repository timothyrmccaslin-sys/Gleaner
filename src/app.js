// Gleaner — app shell, routing, list + reader UI.
import * as db from './db.js';
import * as F from './feeds.js';
import * as H from './highlights.js';
import { saveFavorite, hydrateAssets, snapshotForFrame, removeFavorite } from './archive.js';
import { sanitize } from './sanitize.js';
import { fetchText, DEFAULT_PROXY } from './net.js';
import { Readability } from '../vendor/readability-esm.js';
import { syncNow, startAutoSync, syncState, downloadBundle, pendingCount, inWindow } from './sync.js';
import { startPresence, listDevices, pullFrom, p2pState } from './p2p.js';

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(e.dataset, v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat().filter(k => k != null && k !== false));
  return e;
};
const PAGE = 40;
function svgIcon(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '20'); svg.setAttribute('height', '20');
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.8'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path'); path.setAttribute('d', d); svg.append(path); return svg;
}

const S = {
  route: { view: 'all', id: null, article: null },
  sort: 'latest', time: 'all', unreadOnly: false,
  cats: [], feeds: [], items: [], favIds: new Set(), hlCount: new Map(),
  list: [], rendered: 0, settings: {},
  revoke: null, current: null, lastRange: null, transient: new Map(),
};
window.Gleaner = S; // handy for debugging/tests

// ---------- utilities ----------
const vt = fn => (document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) ? document.startViewTransition(fn) : fn();
const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
function ago(t) {
  const d = (t - Date.now()) / 1000;
  const units = [[60, 'second'], [60, 'minute'], [24, 'hour'], [7, 'day'], [4.35, 'week'], [12, 'month'], [Infinity, 'year']];
  let v = d;
  for (const [n, u] of units) { if (Math.abs(v) < n) return rtf.format(Math.round(v), u); v /= n; }
}
const fmtDate = t => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let toastTimer;
export function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  try { t.showPopover(); } catch { t.hidden = false; }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { try { t.hidePopover(); } catch {} }, ms);
}
function status(msg) { $('#status').textContent = msg || ''; }
const isNarrow = () => matchMedia('(max-width: 759px)').matches;
const isDrawer = () => matchMedia('(max-width: 1139px)').matches;

function timeCutoff(kind) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  if (kind === 'today') return d.getTime();
  if (kind === 'week') {
    let first = 0; // Sunday
    try { first = (new Intl.Locale(navigator.language).getWeekInfo?.() || new Intl.Locale(navigator.language).weekInfo)?.firstDay % 7 || 0; } catch {}
    d.setDate(d.getDate() - ((d.getDay() - first + 7) % 7));
    return d.getTime();
  }
  if (kind === 'month') { d.setDate(1); return d.getTime(); }
  return 0;
}

async function download(name, text, type) {
  const blob = new Blob([text], { type });
  const file = new File([blob], name, { type });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const slug = s => (s || 'article').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);

// ---------- data loading ----------
async function loadAll() {
  const [cats, feeds, items, favKeys, hls] = await Promise.all([
    db.getAll('categories'), db.getAll('feeds'), db.getAll('items'), db.getKeys('favorites'), db.getAll('highlights'),
  ]);
  S.cats = cats.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  S.feeds = feeds.sort((a, b) => a.title.localeCompare(b.title));
  S.items = items;
  S.favIds = new Set(favKeys);
  S.hlCount = new Map();
  for (const h of hls) S.hlCount.set(h.articleId, (S.hlCount.get(h.articleId) || 0) + 1);
  S.hlTotal = hls.length;
}
const feedById = id => S.feeds.find(f => f.id === id);

// ---------- routing ----------
function parseHash() {
  const p = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const r = { view: 'all', id: null, article: null };
  if (['cat', 'feed'].includes(p[0])) { r.view = p[0]; r.id = p[1]; p.splice(0, 2); }
  else if (['favorites', 'highlights', 'unread', 'all'].includes(p[0])) { r.view = p[0]; p.splice(0, 1); }
  if (p[0] === 'a' && p[1]) r.article = p[1];
  return r;
}
function hashFor(r) {
  let h = '#/' + (r.view === 'cat' || r.view === 'feed' ? `${r.view}/${encodeURIComponent(r.id)}` : r.view);
  if (r.article) h += '/a/' + encodeURIComponent(r.article);
  return h;
}
function go(r, replace = false) {
  const h = hashFor({ ...S.route, ...r });
  if (h === location.hash) return onRoute();
  if (replace) history.replaceState(null, '', h); else history.pushState(null, '', h);
  onRoute();
}
async function onRoute() {
  const r = parseHash();
  const listChanged = r.view !== S.route.view || r.id !== S.route.id || !S.listBuilt;
  const articleChanged = r.article !== S.route.article;
  S.route = r;
  if (listChanged) { renderNav(); buildList(); }
  else if (articleChanged) markCurrentRow();
  if (articleChanged || listChanged) {
    if (r.article) await openArticle(r.article);
    else closeReader();
  }
  if (isDrawer()) toggleNav(false);
}

// ---------- sidebar ----------
function unreadFor(pred) { let n = 0; for (const i of S.items) if (!i.read && pred(i)) n++; return n; }
function renderNav() {
  const nav = $('#nav');
  const cur = S.route;
  const link = (r, ico, name, count, extra) => el('a', { href: hashFor({ ...r, article: null }), 'aria-current': cur.view === r.view && (cur.id || null) === (r.id || null) ? 'page' : null },
    typeof ico === 'string' ? el('span', { class: 'ico', text: ico }) : ico, el('span', { class: 'name', text: name }), extra, count ? el('span', { class: 'count', text: String(count) }) : null);
  const favicon = f => { try { return el('img', { class: 'fav', src: `${new URL(f.siteUrl || f.url).origin}/favicon.ico`, referrerpolicy: 'no-referrer', alt: '', loading: 'lazy', onerror: e => e.target.style.visibility = 'hidden' }); } catch { return el('span', { class: 'ico', text: '•' }); } };
  const feedLink = f => link({ view: 'feed', id: f.id }, favicon(f), f.title, unreadFor(i => i.feedId === f.id), f.error ? el('span', { class: 'err', title: f.error, text: '!' }) : null);
  const kids = [
    link({ view: 'all' }, '☰', 'All articles', unreadFor(() => true)),
    link({ view: 'favorites' }, '★', 'Favorites', S.favIds.size),
    link({ view: 'highlights' }, '✎', 'Highlights', S.hlTotal),
    el('div', { class: 'section-label', text: 'Categories' }),
  ];
  const openState = JSON.parse(localStorage.getItem('gl-open') || '{}');
  for (const c of S.cats) {
    const feeds = S.feeds.filter(f => f.categoryId === c.id);
    const ids = new Set(feeds.map(f => f.id));
    const d = el('details', { open: openState[c.id] !== false, dataset: { cat: c.id } },
      el('summary', {}, el('span', { class: 'ico chev', text: '›' }),
        el('a', { href: hashFor({ view: 'cat', id: c.id }), class: 'name', style: 'padding:0;min-height:0;background:none', 'aria-current': cur.view === 'cat' && cur.id === c.id ? 'page' : null, onclick: e => e.stopPropagation(), text: c.name }),
        el('span', { class: 'count', text: String(unreadFor(i => ids.has(i.feedId)) || '') })),
      el('div', { class: 'feeds' }, feeds.map(feedLink)));
    d.addEventListener('toggle', () => { openState[c.id] = d.open; localStorage.setItem('gl-open', JSON.stringify(openState)); });
    kids.push(d);
  }
  const loose = S.feeds.filter(f => !S.cats.some(c => c.id === f.categoryId));
  if (loose.length) { kids.push(el('div', { class: 'section-label', text: S.cats.length ? 'Uncategorized' : 'Feeds' }), ...loose.map(feedLink)); }
  if (!S.cats.length && !S.feeds.length) kids.push(el('p', { class: 'section-label', style: 'text-transform:none;letter-spacing:0', text: 'Add a feed to get started.' }));
  nav.replaceChildren(...kids);
}
function toggleNav(open) {
  $('#app').classList.toggle('nav-open', open);
  $('#scrim').hidden = !open;
}

// ---------- list ----------
function viewTitle() {
  const r = S.route;
  if (r.view === 'cat') return S.cats.find(c => c.id === r.id)?.name || 'Category';
  if (r.view === 'feed') return feedById(r.id)?.title || 'Feed';
  return { all: 'All articles', favorites: 'Favorites', highlights: 'Highlights', unread: 'Unread' }[r.view];
}

let favMeta = [];
async function buildList() {
  S.listBuilt = true;
  const r = S.route;
  $('#viewTitle').textContent = viewTitle();
  document.title = `${viewTitle()} · Gleaner`;
  $('#toolbar').hidden = r.view === 'highlights';
  const cutoff = timeCutoff(S.time);
  let list;
  if (r.view === 'favorites') {
    const favs = await db.getAll('favorites');
    favMeta = favs.map(f => ({ _local: !inWindow('favorites', f), id: f.id, feedId: f.feedId, title: f.title, link: f.url, published: f.savedAt, pub: f.published, excerpt: f.excerpt || f.textContent?.slice(0, 280), image: '', read: true, feedTitle: f.siteName || f.feedTitle, _fav: true, _img: f.assets?.[f.thumbAsset ?? 0] }));
    list = favMeta.filter(i => i.published >= cutoff);
  } else if (r.view === 'highlights') {
    return renderHighlightsView();
  } else {
    let pred = () => true;
    if (r.view === 'feed') pred = i => i.feedId === r.id;
    if (r.view === 'cat') { const ids = new Set(S.feeds.filter(f => f.categoryId === r.id).map(f => f.id)); pred = i => ids.has(i.feedId); }
    list = S.items.filter(i => pred(i) && i.published >= cutoff && (!S.unreadOnly || !i.read || i.id === S.route.article));
  }
  list.sort(S.sort === 'latest' ? (a, b) => b.published - a.published : (a, b) => a.published - b.published);
  S.list = list;
  S.rendered = 0;
  $('#items').replaceChildren();
  $('#listPane').scrollTop = 0;
  renderMore();
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  if (!list.length) renderEmpty(empty);
}
function renderEmpty(box) {
  if (!S.feeds.length && S.route.view !== 'favorites') {
    const starters = [['Hacker News', 'https://hnrss.org/frontpage'], ['NASA', 'https://www.nasa.gov/feed/'], ['The Verge', 'https://www.theverge.com/rss/index.xml'], ['NPR News', 'https://feeds.npr.org/1001/rss.xml']];
    box.replaceChildren(el('h2', { text: 'Welcome to Gleaner' }), el('p', { text: 'Add any RSS or Atom feed — or just a website address — and sort feeds into categories.' }),
      el('div', { class: 'starters' }, el('button', { class: 'btn primary', onclick: () => openAdd(), text: '＋ Add a feed' }),
        starters.map(([n, u]) => el('button', { class: 'btn', onclick: () => quickAdd(u), text: n }))));
  } else {
    const msg = S.route.view === 'favorites' ? 'No favorites yet. Tap ☆ on an article to save the whole thing for offline reading.' : S.time !== 'all' || S.unreadOnly ? 'Nothing in this time range. Try “All”.' : 'No articles yet. Pull fresh ones with ⟳.';
    box.replaceChildren(el('p', { text: msg }));
  }
}
function rowFor(i) {
  const feed = i.feedTitle || feedById(i.feedId)?.title || '';
  const img = i._img ? URL.createObjectURL(i._img.blob) : i.image;
  return el('li', { class: 'item' + (i.read ? ' read' : ''), dataset: { id: i.id }, 'aria-current': i.id === S.route.article ? 'true' : null },
    el('a', { href: hashFor({ ...S.route, article: i.id }) },
      el('div', { class: 'meta' }, !i.read ? el('span', { class: 'dot', 'aria-label': 'unread' }) : null, el('span', { class: 'feed', text: feed }), el('span', { text: '· ' + ago(i.published) }),
        S.favIds.has(i.id) ? el('span', { class: 'star', 'aria-label': 'favorite', text: '★' }) : null,
        S.hlCount.get(i.id) ? el('span', { title: 'highlights', text: `✎${S.hlCount.get(i.id)}` }) : null,
        i._local ? el('span', { class: 'local-badge', title: 'Favorited more than 30 days ago — kept on this device, no longer in cloud sync', text: 'this device' }) : null),
      el('div', { class: 'title', text: i.title }),
      i.excerpt ? el('div', { class: 'excerpt', text: i.excerpt }) : null,
      img ? el('img', { class: 'thumb', src: img, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer', onerror: e => e.target.remove() }) : null));
}
function renderMore() {
  const slice = S.list.slice(S.rendered, S.rendered + PAGE);
  S.rendered += slice.length;
  $('#items').append(...slice.map(rowFor));
}
function markCurrentRow() {
  for (const li of $('#items').querySelectorAll('[aria-current="true"]')) li.removeAttribute('aria-current');
  const li = S.route.article && $(`#items [data-id="${CSS.escape(S.route.article)}"]`);
  if (li) { li.setAttribute('aria-current', 'true'); if (!isNarrow()) li.scrollIntoView({ block: 'nearest' }); }
}
function updateRow(id) {
  const li = $(`#items [data-id="${CSS.escape(id)}"]`);
  const it = S.list.find(i => i.id === id);
  if (li && it) li.replaceWith(rowFor(it));
}

async function renderHighlightsView() {
  const all = (await db.getAll('highlights')).sort((a, b) => b.createdAt - a.createdAt);
  S.list = []; $('#empty').hidden = all.length > 0;
  if (!all.length) $('#empty').replaceChildren(el('p', { text: 'No highlights yet. Select text in any article and tap “Highlight”.' }));
  const groups = new Map();
  for (const h of all) { if (!groups.has(h.articleId)) groups.set(h.articleId, []); groups.get(h.articleId).push(h); }
  const top = all.length ? el('li', { class: 'hl-group' }, el('button', { class: 'btn primary', onclick: () => exportHighlights(), text: `Export all ${all.length} highlights (JSON)` })) : null;
  $('#items').replaceChildren(top || '', ...[...groups].map(([aid, hs]) => el('li', { class: 'hl-group' },
    el('h3', {}, el('a', { href: hashFor({ ...S.route, article: aid }), text: hs[0].articleTitle })),
    el('div', { class: 'src' }, el('span', { text: hs[0].feedTitle }), el('span', { text: `${hs.length} highlight${hs.length > 1 ? 's' : ''}` }),
      el('button', { class: 'btn small', onclick: () => exportHighlights(aid, hs[0].articleTitle), text: 'Export JSON' })),
    hs.sort((a, b) => a.start - b.start).map(h => [el('blockquote', { text: h.quote.trim() }), h.note ? el('div', { class: 'note', text: '✎ ' + h.note }) : null]))));
}

// ---------- reader ----------
function closeReader() {
  S.revoke?.(); S.revoke = null; S.current = null;
  $('#selbar').hidden = true;
  if ($('#app').classList.contains('reading')) vt(() => $('#app').classList.remove('reading'));
  $('#reader').hidden = true; $('#readerEmpty').hidden = false;
  markCurrentRow();
}

async function openArticle(id) {
  const item = S.items.find(i => i.id === id);
  let fav = S.favIds.has(id) ? await db.get('favorites', id) : null;
  if (fav?._pending) {
    status('Downloading saved article…');
    try { fav = await downloadBundle(fav); } catch { toast('Saved copy not downloaded yet — showing feed text'); }
    status('');
  }
  if (!item && !fav) { toast('Article not found'); return go({ article: null }, true); }
  const feed = feedById(item?.feedId || fav?.feedId);
  const art = {
    id, title: fav?.title || item.title, url: fav?.url || item.link, feedTitle: feed?.title || fav?.feedTitle || '', feedId: item?.feedId || fav?.feedId,
    author: fav?.byline || item?.author, published: item?.published || fav?.published, item, fav, feed,
  };
  S.current = art;
  if (item && !item.read && S.settings.markOnOpen !== false) {
    item.read = true; db.put('items', item); updateRow(id); renderNavCounts();
  }
  await renderArticle(art);
  markCurrentRow();
  if (isNarrow() && !$('#app').classList.contains('reading')) vt(() => $('#app').classList.add('reading'));
  $('#readerPane').scrollTop = 0;
}
const renderNavCounts = debounce(renderNav, 150);
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

async function renderArticle(art, mode = 'read') {
  S.revoke?.(); S.revoke = null;
  const reader = $('#reader');
  const { fav, item } = art;
  const isFav = !!fav;
  const hlN = S.hlCount.get(art.id) || 0;
  const bar = el('div', { class: 'reader-bar' },
    el('button', { class: 'icon-btn back-btn', 'aria-label': 'Back', onclick: () => history.length > 1 && S.navigated ? history.back() : go({ article: null }), text: '‹' }),
    el('span', { class: 'spacer' }),
    el('button', { class: 'icon-btn', id: 'favBtn', 'aria-pressed': String(isFav), 'aria-label': isFav ? 'Remove from favorites' : 'Save to favorites', title: isFav ? 'Saved — tap to remove' : 'Save full article', onclick: () => toggleFavorite(art), text: isFav ? '★' : '☆' }),
    !isFav && item?.link ? el('button', { class: 'icon-btn', 'aria-label': 'Load full text', title: 'Load full text', onclick: () => loadFullText(art), text: '¶' }) : null,
    isFav && fav.snapshotHtml ? el('button', { class: 'icon-btn', 'aria-pressed': String(mode === 'snapshot'), 'aria-label': 'Toggle page snapshot', title: mode === 'snapshot' ? 'Reader view' : 'Original page snapshot', onclick: () => renderArticle(art, mode === 'snapshot' ? 'read' : 'snapshot') }, svgIcon('M6 3h9l5 5v13H6z M15 3v5h5 M9 13h8 M9 17h8')) : null,
    el('button', { class: 'icon-btn', 'aria-label': 'Export highlights', title: 'Export this article’s highlights (JSON)', disabled: !hlN, onclick: () => exportHighlights(art.id, art.title), text: '⇩' }),
    art.url ? el('a', { class: 'icon-btn', href: art.url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': 'Open original', title: 'Open original', style: 'text-decoration:none;color:inherit', text: '↗' }) : null);

  if (mode === 'snapshot') {
    const frame = el('iframe', { class: 'snapshot-frame', sandbox: 'allow-popups allow-popups-to-escape-sandbox', title: 'Saved page snapshot', referrerpolicy: 'no-referrer' });
    reader.replaceChildren(bar, frame);
    frame.srcdoc = await snapshotForFrame(fav);
    showReader(); return;
  }
  const transient = S.transient.get(art.id);
  let html, base = art.url;
  if (isFav) html = sanitize(fav.contentHtml || fav.feedContent || item?.content || item?.summary || '', fav.url);
  else if (transient) html = transient.content;
  else html = sanitize(item.content && item.content.length > (item.summary || '').length ? item.content : item.summary || item.content || '', item.link);
  const short = !isFav && !transient && (html.replace(/<[^>]+>/g, '').length < 600);

  const body = el('div', { class: 'article-body', id: 'articleBody', lang: fav?.lang || null });
  body.innerHTML = html || '<p><em>No content in the feed.</em></p>';
  if (isFav) S.revoke = hydrateAssets(body, fav);
  const badges = [];
  if (isFav) badges.push(el('span', { class: 'badge', title: `Saved ${fmtDate(fav.savedAt)}`, text: `★ Saved offline · ${fav.stats?.images || 0} image${fav.stats?.images === 1 ? '' : 's'}` }));
  if (transient) badges.push(el('span', { class: 'badge', text: 'Full text' }));
  if (hlN) badges.push(el('span', { class: 'badge', text: `✎ ${hlN} highlight${hlN > 1 ? 's' : ''}` }));
  reader.replaceChildren(bar,
    el('header', { class: 'reader-head' },
      el('div', { class: 'kicker', text: art.feedTitle || fav?.siteName || '' }),
      el('h1', { text: art.title }),
      el('div', { class: 'byline' }, art.author ? el('span', { text: art.author }) : null, art.published ? el('time', { datetime: new Date(art.published).toISOString(), text: fmtDate(art.published) }) : null),
      badges.length ? el('div', { class: 'badges' }, badges) : null),
    body,
    el('footer', { class: 'reader-foot' },
      short && item?.link ? el('button', { class: 'btn primary', onclick: () => loadFullText(art), text: 'Load full article' }) : null,
      el('button', { class: 'btn', onclick: () => toggleFavorite(art), text: isFav ? 'Remove from favorites' : '☆ Save full article offline' }),
      item ? el('button', { class: 'btn', onclick: () => { item.read = !item.read; db.put('items', item); updateRow(item.id); renderNavCounts(); toast(item.read ? 'Marked read' : 'Marked unread'); }, text: 'Toggle read' }) : null,
      art.url ? el('a', { class: 'btn', href: art.url, target: '_blank', rel: 'noopener noreferrer', style: 'text-decoration:none;color:inherit', text: 'Open original ↗' }) : null));
  const list = await H.forArticle(art.id);
  const orphans = H.applyAll(body, list);
  if (orphans) badges.length && reader.querySelector('.badges').append(el('span', { class: 'badge', title: 'Text changed since these were made; they are still in exports.', text: `${orphans} unanchored` }));
  showReader();
}
function showReader() { $('#reader').hidden = false; $('#readerEmpty').hidden = true; }

async function loadFullText(art) {
  const bar = $('#reader .reader-bar');
  const line = el('div', { class: 'loading-line' });
  bar.after(line);
  try {
    const r = await fetchText(art.url, { accept: 'text/html,*/*;q=0.5', ms: 25000 });
    const doc = new DOMParser().parseFromString(r.text, 'text/html');
    const b = doc.createElement('base'); b.href = r.finalUrl; doc.head.prepend(b);
    const parsed = new Readability(doc, { charThreshold: 300 }).parse();
    if (!parsed?.content) throw new Error('Couldn’t extract the article text');
    S.transient.set(art.id, { content: sanitize(parsed.content, r.finalUrl) });
    if (S.current?.id === art.id) await renderArticle(art);
  } catch (e) { toast('Full text failed: ' + e.message, 4000); }
  finally { line.remove(); }
}

async function toggleFavorite(art) {
  const btn = $('#favBtn');
  if (art.fav) {
    if (!confirm('Remove this saved article? Its offline copy will be deleted (highlights are kept).')) return;
    await removeFavorite(art.id);
    S.favIds.delete(art.id); art.fav = null;
    toast('Removed from favorites');
    await renderArticle(art);
  } else {
    btn.disabled = true; btn.classList.add('spin');
    const line = el('div', { class: 'loading-line' }); $('#reader .reader-bar').after(line);
    try {
      const fav = await saveFavorite(art.item, art.feed, msg => status(msg));
      S.favIds.add(art.id); art.fav = fav; S.transient.delete(art.id);
      const st = fav.stats;
      toast(st.extracted ? `Saved for offline · ${st.images} image${st.images === 1 ? '' : 's'}${st.failedImages ? ` (${st.failedImages} skipped)` : ''}` : `Saved feed content (page fetch failed: ${st.fetchError || 'unknown'})`, 4000);
      if (S.current?.id === art.id) await renderArticle(art);
    } catch (e) { toast('Save failed: ' + e.message, 4500); btn.disabled = false; btn.classList.remove('spin'); }
    finally { line.remove(); status(''); }
  }
  updateRow(art.id); renderNavCounts();
  if (S.route.view === 'favorites') buildList();
}

// ---------- highlighting ----------
function selectionInBody() {
  const sel = getSelection();
  const body = $('#articleBody');
  if (!sel || sel.isCollapsed || !sel.rangeCount || !body) return null;
  const r = sel.getRangeAt(0);
  if (!body.contains(r.commonAncestorContainer)) return null;
  if (!r.toString().trim()) return null;
  return r;
}
document.addEventListener('selectionchange', debounce(() => {
  const r = selectionInBody();
  if (r) S.lastRange = r.cloneRange();
  $('#selbar').hidden = !r;
}, 120));
for (const id of ['hlBtn', 'hlNoteBtn']) $('#' + id).addEventListener('pointerdown', e => e.preventDefault()); // keep the selection
$('#hlBtn').addEventListener('click', () => makeHighlight(''));
$('#hlNoteBtn').addEventListener('click', async () => {
  const range = S.lastRange; if (!range) return;
  $('#noteQuote').textContent = range.toString();
  $('#noteText').value = '';
  const note = await dialogResult($('#noteDlg'));
  if (note !== null) makeHighlight($('#noteText').value.trim(), range);
});
async function makeHighlight(note, range = S.lastRange) {
  const body = $('#articleBody');
  if (!range || !body || !S.current) return;
  const h = await H.create(body, range, S.current, note);
  getSelection()?.removeAllRanges();
  $('#selbar').hidden = true; S.lastRange = null;
  if (!h) return;
  S.hlCount.set(S.current.id, (S.hlCount.get(S.current.id) || 0) + 1); S.hlTotal++;
  toast(note ? 'Highlighted with note' : 'Highlighted');
  const exp = $('#reader .reader-bar [aria-label="Export highlights"]'); if (exp) exp.disabled = false;
  updateRow(S.current.id); renderNavCounts();
}
function dialogResult(dlg) {
  return new Promise(res => {
    dlg.returnValue = '';
    dlg.addEventListener('close', () => res(dlg.returnValue === 'ok' ? dlg.returnValue : null), { once: true });
    dlg.showModal();
  });
}
// tap a highlight to view / edit / delete
$('#reader').addEventListener('click', async e => {
  const m = e.target.closest('mark.hl');
  if (!m || selectionInBody()) return;
  const h = await db.get('highlights', m.dataset.hl);
  if (!h) return;
  const pop = $('#hlPop');
  pop.replaceChildren(el('blockquote', { text: h.quote }), h.note ? el('div', { class: 'note', text: h.note }) : null,
    el('div', { class: 'row' },
      el('button', { class: 'btn small', onclick: async () => { pop.hidePopover(); $('#noteQuote').textContent = h.quote; $('#noteText').value = h.note || ''; if (await dialogResult($('#noteDlg')) !== null) { h.note = $('#noteText').value.trim(); await db.put('highlights', h); document.querySelectorAll(`mark[data-hl="${CSS.escape(h.id)}"]`).forEach(x => x.classList.toggle('has-note', !!h.note)); toast('Note saved'); } }, text: h.note ? 'Edit note' : 'Add note' }),
      el('button', { class: 'btn small', onclick: () => { navigator.clipboard?.writeText(h.quote); pop.hidePopover(); toast('Copied'); }, text: 'Copy' }),
      el('button', { class: 'btn small danger', onclick: async () => { await db.del('highlights', h.id); H.unwrap($('#articleBody'), h.id); S.hlCount.set(h.articleId, Math.max(0, (S.hlCount.get(h.articleId) || 1) - 1)); S.hlTotal--; pop.hidePopover(); updateRow(h.articleId); renderNavCounts(); toast('Highlight removed'); }, text: 'Delete' })));
  const rect = m.getBoundingClientRect();
  pop.showPopover();
  const w = pop.offsetWidth, ph = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(innerWidth - w - 8, rect.left + rect.width / 2 - w / 2)) + 'px';
  pop.style.top = (rect.bottom + ph + 12 < innerHeight ? rect.bottom + 8 : Math.max(8, rect.top - ph - 8)) + 'px';
});

async function exportHighlights(articleId, title) {
  const data = await H.exportJSON(articleId);
  if (!data.highlightCount) return toast('No highlights to export');
  const name = articleId ? `gleaner-highlights-${slug(title)}.json` : `gleaner-highlights-${new Date().toISOString().slice(0, 10)}.json`;
  await download(name, JSON.stringify(data, null, 2), 'application/json');
  S.lastExport = data;
}

// ---------- refresh ----------
let refreshing = false;
async function refresh(manual = true) {
  if (refreshing) return;
  if (!S.feeds.length) { if (manual) toast('Add a feed first'); return; }
  if (!navigator.onLine) { if (manual) toast('You’re offline — saved favorites still work'); return; }
  refreshing = true;
  const btn = $('#refreshBtn'); btn.classList.add('spin');
  try {
    const r = await F.refreshAll((d, t) => status(`Refreshing ${d}/${t}…`));
    await db.setSetting('lastRefresh', Date.now());
    await F.prune(+S.settings.retention || 0);
    await loadAll();
    renderNav(); await buildList();
    status(''); if (manual || r.added) toast(`${r.added} new article${r.added === 1 ? '' : 's'}${r.failed ? ` · ${r.failed} feed${r.failed > 1 ? 's' : ''} failed` : ''}`);
  } finally { refreshing = false; btn.classList.remove('spin'); }
}

// ---------- add feed ----------
function fillCatSelect(sel, selected) {
  sel.replaceChildren(el('option', { value: '', text: 'Uncategorized' }), ...S.cats.map(c => el('option', { value: c.id, text: c.name, selected: c.id === selected })), el('option', { value: '__new', text: '＋ New category…' }));
}
function openAdd(url = '') {
  const dlg = $('#addDlg'), form = $('#addForm');
  form.reset(); form.url.value = url;
  fillCatSelect($('#addCat'), S.route.view === 'cat' ? S.route.id : (S.route.view === 'feed' ? feedById(S.route.id)?.categoryId : ''));
  $('.new-cat', form).hidden = true;
  $('#addHint').className = 'hint'; $('#addHint').textContent = 'Paste a feed URL or any site address — Gleaner will look for its feed.';
  dlg.showModal();
}
$('#addCat').addEventListener('change', e => { const nc = $('#addForm .new-cat'); nc.hidden = e.target.value !== '__new'; if (!nc.hidden) $('#addForm').newCat.focus(); });
$('#addForm').addEventListener('submit', async e => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const form = e.target, hint = $('#addHint'), btn = $('#addSubmit');
  btn.disabled = true; hint.className = 'hint'; hint.textContent = 'Looking for the feed…';
  try {
    let catId = form.category.value || null;
    if (catId === '__new') catId = (await createCategory(form.newCat.value || 'New category')).id;
    const f = await F.addFeed(form.url.value, catId);
    await loadAll();
    $('#addDlg').close();
    toast(`Added “${f.title}”`);
    go({ view: 'feed', id: f.id, article: null });
    renderNav();
  } catch (err) { hint.className = 'hint error'; hint.textContent = err.message; }
  finally { btn.disabled = false; }
});
async function quickAdd(url) {
  status('Adding feed…');
  try { const f = await F.addFeed(url, null); await loadAll(); toast(`Added “${f.title}”`); renderNav(); go({ view: 'all', article: null }); buildList(); }
  catch (e) { toast(e.message, 4000); }
  finally { status(''); }
}
async function createCategory(name) {
  const c = { id: db.uid(), name: name.trim(), order: S.cats.length ? Math.max(...S.cats.map(c => c.order)) + 1 : 0 };
  S.cats.push(c);
  await db.put('categories', c);
  return c;
}

// ---------- organize dialog ----------
function renderManage() {
  const body = $('#manageBody');
  const feedRow = f => el('div', { class: 'org-feed' },
    el('div', { class: 't' }, el('input', { value: f.title, 'aria-label': 'Feed name', onchange: async e => { f.title = e.target.value.trim() || f.title; await db.put('feeds', f); renderNav(); } }),
      el('small', { class: f.error ? 'err' : null, title: f.url, text: f.error ? `⚠ ${f.error}` : f.url })),
    (() => { const s = el('select', { 'aria-label': 'Move to category', onchange: async e => { f.categoryId = e.target.value || null; await db.put('feeds', f); renderNav(); renderManage(); } }); fillCatSelect(s, f.categoryId); s.lastChild.remove(); return s; })(),
    el('button', { class: 'icon-btn', 'aria-label': `Unsubscribe from ${f.title}`, onclick: async () => { if (!confirm(`Unsubscribe from “${f.title}”? Its unsaved articles will be removed.`)) return; await F.deleteFeed(f.id); await loadAll(); renderNav(); renderManage(); if (S.route.id === f.id) go({ view: 'all', id: null, article: null }); else buildList(); }, text: '🗑' }));
  const blocks = S.cats.map((c, idx) => el('section', { class: 'org-cat' },
    el('header', {},
      el('input', { value: c.name, 'aria-label': 'Category name', onchange: async e => { c.name = e.target.value.trim() || c.name; await db.put('categories', c); renderNav(); if (S.route.id === c.id) $('#viewTitle').textContent = c.name; } }),
      el('button', { class: 'icon-btn', 'aria-label': 'Move up', disabled: idx === 0, onclick: () => moveCat(idx, -1), text: '↑' }),
      el('button', { class: 'icon-btn', 'aria-label': 'Move down', disabled: idx === S.cats.length - 1, onclick: () => moveCat(idx, 1), text: '↓' }),
      el('button', { class: 'icon-btn', 'aria-label': `Delete category ${c.name}`, onclick: async () => { if (!confirm(`Delete category “${c.name}”? Its feeds become uncategorized.`)) return; for (const f of S.feeds.filter(f => f.categoryId === c.id)) { f.categoryId = null; await db.put('feeds', f); } await db.del('categories', c.id); S.cats.splice(idx, 1); renderNav(); renderManage(); if (S.route.id === c.id) go({ view: 'all', id: null, article: null }); }, text: '🗑' })),
    S.feeds.filter(f => f.categoryId === c.id).map(feedRow)));
  const loose = S.feeds.filter(f => !S.cats.some(c => c.id === f.categoryId));
  if (loose.length) blocks.push(el('section', { class: 'org-cat' }, el('header', {}, el('strong', { text: 'Uncategorized' })), loose.map(feedRow)));
  if (!blocks.length) blocks.push(el('p', { class: 'hint', text: 'No categories or feeds yet.' }));
  body.replaceChildren(...blocks);
}
async function moveCat(idx, d) {
  const a = S.cats[idx], b = S.cats[idx + d];
  [S.cats[idx], S.cats[idx + d]] = [b, a];
  S.cats.forEach((c, i) => c.order = i);
  await db.putMany('categories', S.cats);
  renderNav(); renderManage();
}
$('#newCatBtn').addEventListener('click', async () => {
  const i = $('#newCatInput'); const name = i.value.trim(); if (!name) return i.focus();
  i.value = '';
  if (S.cats.some(c => c.name.toLowerCase() === name.toLowerCase())) return toast('That category already exists');
  await createCategory(name); renderNav(); renderManage();
});
$('#newCatInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#newCatBtn').click(); });

// ---------- settings ----------
async function loadSettings() {
  S.settings = {
    proxy: await db.getSetting('proxy', DEFAULT_PROXY),
    accessKey: await db.getSetting('accessKey', ''),
    autoRefresh: await db.getSetting('autoRefresh', true),
    markOnOpen: await db.getSetting('markOnOpen', true),
    retention: await db.getSetting('retention', 90),
    sort: await db.getSetting('sort', 'latest'),
    time: await db.getSetting('time', 'all'),
    unreadOnly: await db.getSetting('unreadOnly', false),
  };
  S.sort = S.settings.sort; S.time = S.settings.time; S.unreadOnly = S.settings.unreadOnly;
}
async function openSettings() {
  $('#proxyInput').value = S.settings.proxy || '';
  $('#keyInput').value = S.settings.accessKey || ''; $('#keyInput').type = 'password';
  renderSyncInfo();
  $('#autoRefresh').checked = S.settings.autoRefresh;
  $('#markOnOpen').checked = S.settings.markOnOpen;
  $('#retention').value = String(S.settings.retention);
  $('#settingsDlg').showModal();
  const est = await navigator.storage?.estimate?.();
  const persisted = await navigator.storage?.persisted?.();
  $('#storageInfo').textContent = est ? `Using ${(est.usage / 1048576).toFixed(1)} MB of ${(est.quota / 1048576 / 1024).toFixed(1)} GB available. ${persisted ? 'Storage is persistent.' : 'The browser may clear data under storage pressure.'}` : 'Storage info unavailable.';
  $('#persistBtn').hidden = !!persisted;
}
const setS = (k, v) => { S.settings[k] = v; return db.setSetting(k, v); };
async function renderSyncInfo() {
  const box = $('#syncInfo'); if (!box) return;
  const last = await db.getSetting('lastSync', 0), pend = await pendingCount();
  box.textContent = `${syncState.running ? 'Syncing…' : syncState.lastError ? '⚠ ' + syncState.status : last ? 'Last synced ' + ago(last) + ' (' + fmtDate(last) + ')' : (S.settings.accessKey ? 'Not synced yet' : 'Add your access key to sync')}${pend ? ` · ${pend} change${pend > 1 ? 's' : ''} waiting` : ''}`;
}
$('#syncBtn').addEventListener('click', async () => { $('#syncBtn').disabled = true; await syncNow('manual'); $('#syncBtn').disabled = false; renderSyncInfo(); toast(syncState.lastError ? 'Sync failed: ' + syncState.lastError : 'Synced'); });
// ---- Sync from device (P2P) ----
let p2pPick = null;
async function renderP2PList() {
  const box = $('#p2pList');
  box.replaceChildren(el('p', { class: 'hint', text: 'Looking for your devices…' }));
  let devs = [];
  try { devs = await listDevices(); } catch (e) { box.replaceChildren(el('p', { class: 'hint error', text: e.message })); return; }
  if (!devs.length) { box.replaceChildren(el('p', { class: 'hint', text: 'No other devices online. Open Gleaner on the other device (with your access key saved), keep it in front, then tap “Look again”.' })); $('#p2pGo').disabled = true; return; }
  if (!devs.some(d => d.device_id === p2pPick)) p2pPick = devs[0].device_id;
  box.replaceChildren(...devs.map((d, i) => el('label', { class: 'p2p-dev' },
    el('input', { type: 'radio', name: 'p2pdev', value: d.device_id, checked: d.device_id === p2pPick, onchange: () => { p2pPick = d.device_id; } }),
    el('span', { class: 'n' }, el('strong', { text: d.name }), i === 0 ? el('span', { class: 'badge', text: 'most recently updated' }) : null),
    el('span', { class: 'hint', text: `${d.fav_count} favorite${d.fav_count === 1 ? '' : 's'} · updated ${d.last_updated ? ago(d.last_updated) : 'never'} · seen ${ago(d.seen_at)}` }))));
  $('#p2pGo').disabled = false;
}
$('#p2pBtn').addEventListener('click', () => { $('#p2pStatus').textContent = ''; $('#p2pProg').hidden = true; $('#p2pDlg').showModal(); renderP2PList(); });
$('#p2pRefresh').addEventListener('click', renderP2PList);
$('#p2pGo').addEventListener('click', async () => {
  const target = p2pPick; if (!target) return;
  const go = $('#p2pGo'), prog = $('#p2pProg'), st = $('#p2pStatus');
  go.disabled = true; prog.hidden = false; prog.removeAttribute('value');
  try {
    const r = await pullFrom(target, p => {
      if (p.total != null) { prog.max = Math.max(1, p.total); prog.value = p.done; }
      st.textContent = p.total != null ? `${p.phase} ${p.done}/${p.total}${p.skipped ? ` · ${p.skipped} already here` : ''}${p.title ? ` · ${p.title.slice(0, 50)}` : ''}${p.bytes ? ` · ${(p.bytes / 1048576).toFixed(1)} MB` : ''}` : p.phase;
    });
    prog.max = 1; prog.value = 1;
    st.textContent = `Done: copied ${r.copied} favorite${r.copied === 1 ? '' : 's'} (${(r.bytes / 1048576).toFixed(1)} MB) and ${r.highlights} highlight${r.highlights === 1 ? '' : 's'} from ${r.from}; ${r.skipped} already on this device.`;
    S.lastP2P = r;
    await loadAll(); renderNav(); await buildList();
  } catch (e) { st.textContent = '⚠ ' + e.message; prog.hidden = true; S.lastP2PError = e.message; }
  finally { go.disabled = false; }
});
function askConsent(who) {
  return new Promise(res => {
    const dlg = $('#consentDlg');
    $('#consentMsg').textContent = `“${who}” wants to copy your favorites and highlights from this device.`;
    const t = setTimeout(() => dlg.open && dlg.close('cancel'), 60000);
    dlg.addEventListener('close', () => { clearTimeout(t); res(dlg.returnValue === 'ok'); }, { once: true });
    dlg.returnValue = '';
    if (!dlg.open) dlg.showModal();
  });
}
addEventListener('gleaner:p2p-served', () => toast('Finished sharing favorites'));

addEventListener('gleaner:syncstatus', () => { renderSyncInfo(); $('#syncDot')?.setAttribute('data-state', syncState.running ? 'busy' : syncState.lastError ? 'error' : 'ok'); $('#syncDot')?.setAttribute('title', syncState.status); });
addEventListener('gleaner:synced', async e => {
  const r = e.detail;
  if (!r.changed) return;
  await loadSettings();
  setSeg($('#sortSeg'), 'sort', S.sort); setSeg($('#timeSeg'), 'time', S.time); $('#unreadOnly').checked = S.unreadOnly;
  await loadAll(); renderNav();
  if (S.route.view === 'cat' && !S.cats.some(c => c.id === S.route.id) || S.route.view === 'feed' && !feedById(S.route.id)) go({ view: 'all', id: null, article: null }, true);
  else await buildList();
  markCurrentRow();
  if (r.newFeeds) refresh(false);
});
$('#keySave').addEventListener('click', async () => { await setS('accessKey', $('#keyInput').value.trim()); keyPrompted = false; toast($('#keyInput').value.trim() ? 'Access key saved — syncing…' : 'Access key cleared'); await syncNow('key'); renderSyncInfo(); if (S.feeds.length) refresh(false); });
$('#keyShow').addEventListener('click', () => { const i = $('#keyInput'); i.type = i.type === 'password' ? 'text' : 'password'; });
let keyPrompted = false;
addEventListener('gleaner:needkey', e => {
  if (keyPrompted || $('#keyDlg').open) return;
  keyPrompted = true;
  $('#keyDlgMsg').textContent = e.detail?.hadKey
    ? 'The proxy rejected the saved access key. Paste the correct key to load feeds and save articles.'
    : 'Gleaner\u2019s fetch proxy is private. Enter your access key to load feeds and save articles. You only need to do this once on this device.';
  $('#keyDlgInput').value = '';
  $('#keyDlg').showModal();
});
$('#keyForm').addEventListener('submit', async e => {
  if (e.submitter?.value !== 'ok') return;
  const k = $('#keyDlgInput').value.trim();
  if (!k) return;
  await setS('accessKey', k); keyPrompted = false;
  toast('Access key saved — syncing…');
  await syncNow('key');
  if (S.feeds.length) refresh(false);
});
$('#proxySave').addEventListener('click', async () => { await setS('proxy', $('#proxyInput').value.trim()); toast('Proxy saved'); });
$('#autoRefresh').addEventListener('change', e => setS('autoRefresh', e.target.checked));
$('#markOnOpen').addEventListener('change', e => setS('markOnOpen', e.target.checked));
$('#retention').addEventListener('change', e => setS('retention', +e.target.value));
$('#persistBtn').addEventListener('click', async () => { const ok = await navigator.storage?.persist?.(); toast(ok ? 'Data will be kept permanently' : 'The browser declined (install the app to improve this)'); openSettings(); });
$('#opmlExport').addEventListener('click', async () => download('gleaner-subscriptions.opml', await F.exportOPML(), 'text/x-opml'));
$('#hlExportAll').addEventListener('click', () => exportHighlights());
$('#opmlImport').addEventListener('click', () => $('#opmlFile').click());
$('#opmlFile').addEventListener('change', async e => {
  const file = e.target.files[0]; if (!file) return;
  try {
    const entries = F.parseOPML(await file.text());
    const have = new Set(S.feeds.map(f => f.url));
    let n = 0;
    for (const en of entries) {
      if (have.has(en.url)) continue;
      let cat = en.category ? S.cats.find(c => c.name === en.category) : null;
      if (en.category && !cat) cat = await createCategory(en.category);
      await db.put('feeds', { id: F.feedIdFor(en.url), url: en.url, title: en.title, siteUrl: en.siteUrl, categoryId: cat?.id || null, addedAt: Date.now(), lastFetched: 0, error: null });
      have.add(en.url); n++;
    }
    await loadAll(); renderNav();
    toast(`Imported ${n} feed${n === 1 ? '' : 's'} — refreshing…`);
    $('#settingsDlg').close();
    refresh(false);
  } catch (err) { toast(err.message, 4000); }
  e.target.value = '';
});

// ---------- wiring ----------
function setSeg(seg, attr, val) { for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-checked', String(b.dataset[attr] === val)); }
$('#sortSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.sort = b.dataset.sort; setSeg($('#sortSeg'), 'sort', S.sort); setS('sort', S.sort); vt(buildList); });
$('#timeSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.time = b.dataset.time; setSeg($('#timeSeg'), 'time', S.time); setS('time', S.time); vt(buildList); });
$('#unreadOnly').addEventListener('change', e => { S.unreadOnly = e.target.checked; setS('unreadOnly', S.unreadOnly); buildList(); });
$('#menuBtn').addEventListener('click', () => toggleNav(true));
$('#closeSidebar').addEventListener('click', () => toggleNav(false));
$('#scrim').addEventListener('click', () => toggleNav(false));
$('#refreshBtn').addEventListener('click', () => refresh(true));
$('#addFeedBtn').addEventListener('click', () => openAdd());
$('#manageBtn').addEventListener('click', () => { renderManage(); $('#manageDlg').showModal(); });
$('#settingsBtn').addEventListener('click', openSettings);
for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d) d.close(); }); // backdrop click
document.addEventListener('click', e => { const a = e.target.closest('a[href^="#/"]'); if (a) S.navigated = true; });
addEventListener('popstate', onRoute);
addEventListener('hashchange', onRoute);
new IntersectionObserver(es => { if (es.some(e => e.isIntersecting) && S.rendered < S.list.length) renderMore(); }, { root: $('#listPane'), rootMargin: '800px' }).observe($('#sentinel'));
document.addEventListener('keydown', e => {
  if (e.target.closest('input, textarea, select, dialog') || e.metaKey || e.ctrlKey || e.altKey) return;
  const idx = S.list.findIndex(i => i.id === S.route.article);
  if (e.key === 'j' || e.key === 'k') { const n = S.list[idx + (e.key === 'j' ? 1 : -1)] || S.list[0]; if (n) { while (S.rendered <= S.list.indexOf(n)) renderMore(); go({ article: n.id }); } }
  else if (e.key === 's' && S.current) toggleFavorite(S.current);
  else if (e.key === 'r') refresh(true);
  else if (e.key === 'Escape' && S.route.article && isNarrow()) go({ article: null });
});
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && navigator.onLine && S.settings.autoRefresh && Date.now() - (await db.getSetting('lastRefresh', 0)) > 30 * 60e3) refresh(false);
});

// ---------- boot ----------
async function boot() {
  try {
    await db.openDB();
    await loadSettings();
    setSeg($('#sortSeg'), 'sort', S.sort); setSeg($('#timeSeg'), 'time', S.time); $('#unreadOnly').checked = S.unreadOnly;
    await loadAll();
    const params = new URLSearchParams(location.search);
    const shared = params.get('share_url') || (params.get('share_text') || '').match(/https?:\/\/\S+/)?.[0];
    if (!location.hash) history.replaceState(null, '', '#/all');
    await onRoute();
    startAutoSync();
    startPresence(askConsent);
    if (S.settings.accessKey) await syncNow('open');
    if (shared) { history.replaceState(null, '', location.pathname + location.hash); openAdd(shared); }
    S.ready = true;
    if (S.settings.autoRefresh && navigator.onLine && Date.now() - (await db.getSetting('lastRefresh', 0)) > 10 * 60e3) refresh(false);
  } catch (e) {
    console.error(e);
    document.body.prepend(el('p', { style: 'padding:1em;color:#b3261e', text: 'Gleaner failed to start: ' + e.message }));
  }
}
boot();
if ('serviceWorker' in navigator && location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  navigator.serviceWorker?.register('sw.js').catch(e => console.warn('SW registration failed', e));
}
