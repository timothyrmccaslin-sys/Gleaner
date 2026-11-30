// Text-anchored highlights: stored as character offsets + quote + context, re-applied with <mark>.
import * as db from './db.js';

function textNodes(root) {
  const out = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n);
  return out;
}

/** Character offset of (node, offset) within root's text. */
function offsetOf(root, node, offset) {
  const r = document.createRange();
  r.selectNodeContents(root);
  r.setEnd(node, offset);
  return r.toString().length;
}

export function describeRange(root, range) {
  const start = offsetOf(root, range.startContainer, range.startOffset);
  const end = offsetOf(root, range.endContainer, range.endOffset);
  const full = root.textContent;
  const quote = full.slice(start, end);
  return { start, end, quote, prefix: full.slice(Math.max(0, start - 40), start), suffix: full.slice(end, end + 40) };
}

function locate(full, h) {
  if (full.slice(h.start, h.end) === h.quote) return [h.start, h.end];
  let best = -1, bestScore = -1, i = full.indexOf(h.quote);
  while (i !== -1) {
    let score = 0;
    const pre = full.slice(Math.max(0, i - h.prefix.length), i), suf = full.slice(i + h.quote.length, i + h.quote.length + h.suffix.length);
    for (let k = 1; k <= Math.min(pre.length, h.prefix.length) && pre[pre.length - k] === h.prefix[h.prefix.length - k]; k++) score++;
    for (let k = 0; k < Math.min(suf.length, h.suffix.length) && suf[k] === h.suffix[k]; k++) score++;
    score -= Math.abs(i - h.start) / 1e6;
    if (score > bestScore) { bestScore = score; best = i; }
    i = full.indexOf(h.quote, i + 1);
  }
  return best === -1 ? null : [best, best + h.quote.length];
}

/** Wrap the text range [start,end) in <mark> elements. */
function wrap(root, start, end, h) {
  let pos = 0;
  for (const node of textNodes(root)) {
    const len = node.data.length;
    const s = Math.max(start, pos), e = Math.min(end, pos + len);
    if (s < e && node.data.slice(s - pos, e - pos).trim().length) {
      let target = node;
      if (e - pos < len) target.splitText(e - pos);
      if (s - pos > 0) target = target.splitText(s - pos);
      const mark = document.createElement('mark');
      mark.className = 'hl' + (h.note ? ' has-note' : '');
      mark.dataset.hl = h.id;
      mark.tabIndex = 0;
      target.replaceWith(mark);
      mark.append(target);
    }
    pos += len;
    if (pos >= end) break;
  }
}

export function applyAll(root, list) {
  const full = root.textContent;
  const placed = [];
  for (const h of list) {
    const loc = locate(full, h);
    if (loc) placed.push([loc, h]);
  }
  // apply from the end so earlier offsets stay valid
  placed.sort((a, b) => b[0][0] - a[0][0]).forEach(([[s, e], h]) => wrap(root, s, e, h));
  return list.length - placed.length; // orphans
}

export function unwrap(root, id) {
  root.querySelectorAll(`mark[data-hl="${CSS.escape(id)}"]`).forEach(m => m.replaceWith(...m.childNodes));
  root.normalize();
}

export async function create(root, range, article, note = '') {
  const d = describeRange(root, range);
  if (!d.quote.trim()) return null;
  const h = {
    id: db.uid(), articleId: article.id, articleTitle: article.title, url: article.url, feedTitle: article.feedTitle || '',
    ...d, note, color: 'yellow', createdAt: Date.now(),
  };
  await db.put('highlights', h);
  wrap(root, d.start, d.end, h);
  return h;
}

export const forArticle = id => db.getAll('highlights', 'articleId', id);

export async function exportJSON(articleId) {
  const list = articleId ? await forArticle(articleId) : await db.getAll('highlights');
  const groups = new Map();
  for (const h of list.sort((a, b) => a.createdAt - b.createdAt)) {
    if (!groups.has(h.articleId)) groups.set(h.articleId, { title: h.articleTitle, url: h.url, feed: h.feedTitle, highlights: [] });
    groups.get(h.articleId).highlights.push({ id: h.id, text: h.quote.replace(/\s+/g, ' ').trim(), note: h.note || '', createdAt: new Date(h.createdAt).toISOString(), position: { start: h.start, end: h.end } });
  }
  return { app: 'Gleaner', version: 1, exportedAt: new Date().toISOString(), articleCount: groups.size, highlightCount: list.length, articles: [...groups.values()] };
}
