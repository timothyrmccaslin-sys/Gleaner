// Allowlist HTML sanitizer for untrusted feed and article HTML.
const TAGS = new Set(('a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark ol p picture pre q rp rt ruby s samp section small source span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr audio video track').split(' '));
const DROP = new Set('script style noscript iframe frame frameset object embed applet form input button select textarea link meta base svg math template canvas dialog portal'.split(' '));
const ATTRS = new Set('href src srcset sizes alt title width height colspan rowspan datetime cite lang dir start reversed type controls poster open data-asset'.split(' '));

export function sanitize(html, baseUrl) {
  const doc = new DOMParser().parseFromString(`<!doctype html><body>${html || ''}`, 'text/html');
  clean(doc.body, baseUrl);
  return doc.body.innerHTML;
}

/** Sanitize a node tree in place. */
export function clean(root, baseUrl) {
  const walk = el => {
    for (const child of [...el.childNodes]) {
      if (child.nodeType === 8) { child.remove(); continue; }
      if (child.nodeType !== 1) continue;
      const tag = child.localName;
      if (DROP.has(tag)) { child.remove(); continue; }
      if (!TAGS.has(tag)) {
        walk(child);
        child.replaceWith(...child.childNodes);
        continue;
      }
      // lazy-load fixups before attribute filtering
      if (tag === 'img') {
        const lazy = child.getAttribute('data-src') || child.getAttribute('data-lazy-src') || child.getAttribute('data-original');
        if (lazy && (!child.getAttribute('src') || /^data:image\/(gif|svg)/.test(child.getAttribute('src')))) child.setAttribute('src', lazy);
        const lazySet = child.getAttribute('data-srcset');
        if (lazySet && !child.getAttribute('srcset')) child.setAttribute('srcset', lazySet);
      }
      for (const a of [...child.attributes]) {
        const n = a.name.toLowerCase();
        if (!ATTRS.has(n)) { child.removeAttribute(a.name); continue; }
        if (n === 'href' || n === 'src' || n === 'poster' || n === 'cite') {
          const v = a.value.trim();
          if (/^\s*(javascript|vbscript|data:text)/i.test(v)) { child.removeAttribute(a.name); continue; }
          if (baseUrl && !/^(data:|blob:|#)/i.test(v)) { try { child.setAttribute(a.name, new URL(v, baseUrl).toString()); } catch { child.removeAttribute(a.name); } }
        }
        if (n === 'srcset' && baseUrl) child.setAttribute('srcset', absSrcset(a.value, baseUrl));
      }
      if (tag === 'a') { child.setAttribute('target', '_blank'); child.setAttribute('rel', 'noopener noreferrer'); }
      if (tag === 'img') { child.setAttribute('loading', 'lazy'); child.setAttribute('decoding', 'async'); }
      walk(child);
    }
  };
  walk(root);
  return root;
}

export function absSrcset(v, base) {
  return v.split(',').map(s => {
    const [u, ...rest] = s.trim().split(/\s+/);
    try { return [new URL(u, base).toString(), ...rest].join(' '); } catch { return ''; }
  }).filter(Boolean).join(', ');
}

/** Pick the best candidate from a srcset (largest width ≤ 1600, else largest). */
export function bestFromSrcset(v) {
  const c = v.split(',').map(s => { const [u, d] = s.trim().split(/\s+/); return { u, w: parseFloat(d) || 1 }; }).filter(x => x.u);
  if (!c.length) return '';
  c.sort((a, b) => a.w - b.w);
  const ok = c.filter(x => (x.w > 10 ? x.w <= 1600 : true));
  return (ok.length ? ok[ok.length - 1] : c[0]).u;
}

export function textOf(html) {
  return new DOMParser().parseFromString(html || '', 'text/html').body.textContent.replace(/\s+/g, ' ').trim();
}
