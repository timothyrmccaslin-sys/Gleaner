# Gleaner

A fast, offline-first RSS reader that installs as an app on Android, iPad/iPhone and desktop. No account, no server database: everything is stored on your device in IndexedDB.

**Live:** https://timothyrmccaslin-sys.github.io/Gleaner/

| Phone | iPad | Desktop (offline) |
|---|---|---|
| ![](docs/phone-reader.png) | ![](docs/ipad.png) | ![](docs/desktop-offline.png) |

## Features

- **Feeds:** RSS 2.0, RSS 1.0/RDF, Atom and JSON Feed. Paste a feed URL or just a site address; Gleaner looks for the site's advertised feed and common feed paths.
- **Categories:** create, rename, reorder and delete them, and move feeds between them. You can read all articles, one category or one feed. Unread counts are shown per feed and per category.
- **Toggles:** sort by Latest or Oldest, and filter to **Today / This Week / This Month / All**. An unread-only switch is also available. Your choices are remembered.
- **Favorites (★) keep the whole article.** Saving fetches the full page and stores:
  - the readable article, extracted with Mozilla Readability;
  - every image as a Blob, so the article rebuilds with no network;
  - a static snapshot of the full original page, with scripts stripped and stylesheets inlined. It opens in a sandboxed frame from the page button;
  - the untouched raw HTML.

  If the source site deletes the article, your copy still opens.
- **Highlights:** select text in any article, then tap **Highlight** or **＋ Note**. Highlights are anchored by position plus surrounding text, so they reappear when you reopen the article. Tap one to edit its note, copy it or delete it.
- **JSON export:** export highlights for one article (⇩ in the reader) or all of them (Highlights view or Settings). Each entry includes the article title, URL, feed, highlight text, note and an ISO timestamp.
- **Sync between devices:** feeds, categories, read/unread state, favorites (the full saved copies, images included), highlights and sort/filter settings sync through your own Cloudflare account. Access is protected by the same access key.
  - It is local-first. Everything works offline, and changes wait in a queue until you're back online.
  - Gleaner syncs when the app opens, a few seconds after each change, when you return to the app, when you reconnect, every 5 minutes while it's open, and from **Settings → Sync now**. The last sync time is shown there.
  - A new device pulls everything as soon as you enter the key, then refreshes the feeds.
- **Full text on demand:** the ¶ button loads the full article for feeds that only include summaries.
- **OPML** import and export.
- **PWA:**
  - installable, with the app shell cached by a service worker, so it opens offline;
  - mobile-first and responsive (1, 2 or 3 panes), with dark mode and safe-area insets;
  - share target on Android (share a link to Gleaner to subscribe);
  - keyboard shortcuts on desktop (`j`/`k` next/previous, `s` save, `r` refresh).

## Install

- **Android (Chrome):** open the live URL, then ⋮ → *Install app*.
- **iPad / iPhone (Safari):** open the live URL, then Share → *Add to Home Screen*.

The installed app is less likely to have its storage evicted. Settings → *Ask browser to keep data permanently* also helps.

## How fetching works

Browsers block web apps from reading most other sites (CORS). Gleaner tries a direct fetch first. If that fails, it uses a tiny Cloudflare Worker proxy, `worker/proxy.js`:

- GET, HEAD and OPTIONS only; http(s) on default ports only; no credentials in URLs.
- Loopback, private, link-local, CGNAT, metadata and other internal addresses are blocked. This covers literal IPs and DNS answers, and is re-checked on every redirect.
- 20 s timeout and 15 MB cap; cookies are never forwarded.
- CORS answers only the Gleaner origin, plus localhost for development.
- **Private:** every request must carry an `X-Gleaner-Key` header that matches the Worker's `ACCESS_KEY` secret. The check is constant-time. Requests without the key, or with the wrong one, get a 401. If the secret isn't set, the proxy refuses every request.
- The key lives only in Cloudflare's encrypted secret store and on your own devices. It is never in this repo.

**First run on a new device:** open Settings → *Access key*, paste your key and tap Save. If the key is missing or wrong, Gleaner shows a prompt asking for it. The key is stored only in that device's IndexedDB.

To change it, set your own proxy URL in Settings.

Deploy your own copy:

```sh
cd worker
npx wrangler secret put ACCESS_KEY   # paste a long random key
npx wrangler d1 create gleaner-sync  # put its id in wrangler.toml
npx wrangler d1 execute gleaner-sync --remote --file=schema.sql
npx wrangler deploy                  # edit ALLOWED_ORIGINS in wrangler.toml first
```

## How sync works

The same Worker serves `/sync/pull`, `/sync/push` and `/sync/blob/…`, all behind the access key. Data lives in a free **Cloudflare D1** database (`gleaner-sync`; see `worker/schema.sql`):

- Each change is stored as a record with an `updatedAt` time. Deletions are kept as tombstones, so they spread to other devices too.
- The server gives every change a sequence number, and each device pulls whatever came after the last number it saw.
- Conflicts are last-write-wins per record. Highlights merge by id, so highlights made on two devices are both kept.
- Feed ids come from the feed URL, so the same feed added on two devices becomes one.
- A favorite's full copy (readable HTML, page snapshot, raw HTML and images) is packed into one bundle, gzip-compressed in the browser, and stored as 900 KB chunks.
- Article text itself is not synced. Each device re-fetches it from the feeds, and only the read state travels.

Free-plan limits that apply:

- D1 allows 500 MB per database. That is roughly 1,000–2,000 saved favorites, since a typical news article is about 0.2–0.5 MB after compression.
- D1 allows 100,000 row writes per day.
- One saved article is capped at about 54 MB compressed.

R2 storage was not used because it needs billing set up.

## Tech

The app is plain ES modules, modern CSS and no framework or build step. It uses:

- CSS nesting, container queries, `color-mix()`, `dvh` units and View Transitions;
- the `<dialog>` element and the Popover API;
- IndexedDB, Cache Storage and a service worker;
- lazy, incrementally rendered lists with `content-visibility`.

Feed and article HTML is passed through an allowlist sanitizer and runs under a strict Content-Security-Policy (`script-src 'self'`).

## Credits

- [Mozilla Readability](https://github.com/mozilla/readability) (Apache-2.0) does the article extraction. It is vendored, unmodified apart from an ES-module export, in `vendor/`.
- Gleaner itself is MIT licensed.
