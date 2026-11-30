// Gleaner service worker: app-shell caching. Feed/article data lives in IndexedDB, not here.
const VERSION = 'gleaner-v5';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'src/styles.css', 'src/app.js', 'src/db.js', 'src/net.js', 'src/feeds.js',
  'src/archive.js', 'src/highlights.js', 'src/sanitize.js', 'src/sync.js', 'src/p2p.js', 'vendor/readability-esm.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return; // never touch cross-origin (feeds, proxy, images)
  // Stale-while-revalidate for the shell; navigations fall back to the cached index.
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const key = req.mode === 'navigate' ? 'index.html' : req;
    const cached = await cache.match(key, { ignoreSearch: req.mode === 'navigate' });
    const network = fetch(req).then(res => {
      if (res.ok && res.type === 'basic') cache.put(key, res.clone());
      return res;
    }).catch(() => null);
    if (cached) { e.waitUntil(network); return cached; }
    return (await network) || new Response('Offline', { status: 503 });
  })());
});
