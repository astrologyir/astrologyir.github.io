// Service worker: navigations are network-first (fresh shell per deploy —
// cache is the offline fallback); vendor bytes + hashed app chunks are
// cache-first (P1 pattern), versioned per deploy. Base path is derived
// from the SW's own URL so the same file works at apex (/) and subpath
// (/astrology.ir-dev/) deploys.
//
// SKIPWAITING POLICY (P1): deliberately NO skipWaiting / clients.claim.
// A new SW waits; it activates on the next navigation, which is
// network-first and therefore pairs the fresh shell with matching hashed
// chunks. An eager skipWaiting could marry a stale controlled shell to
// replaced chunk hashes mid-session (dead page). The residual skew case
// (stale shell referencing replaced hashes) is caught by the
// vite:preloadError guard in +layout.svelte, which reloads once per
// session. Waiting-activation + preload guard = the deploy-skew policy.
//
// __SW_VERSION__ and __PRECACHE__ are injected at build time by
// tools/gen-sw-precache.mjs (dev keeps the static fallbacks below).
const VERSION = 'apex-f9a6c00111df3eeb64fbd9e6504ba6b462234b3a';
const BASE = new URL('.', self.location).pathname;
// No `index.html` here: Cloudflare Pages redirects it to BASE, and a
// redirected response cannot answer a navigation.
const SHELL = [BASE, `${BASE}manifest.webmanifest`, `${BASE}favicon.svg`];
// The SPA fallback shells: they boot any route from the cached chunks when
// that route's own HTML is not cached. Each language has its own, built with
// that language's chunks. The root one is the English build, whose chunks
// are not cached for a visitor of another language.
const FALLBACK = `${BASE}404.html`;
const fallbackOf = (locale) => `${BASE}${locale}/404.html`;
const VENDOR = [`${BASE}vendor/swe.wasm`, `${BASE}vendor/sepl_18.se1`, `${BASE}vendor/semo_18.se1`, `${BASE}vendor/seas_18.se1`];
// seas stays in the install precache (offline natal with Chiron needs it);
// install-time fetch is off the page critical path. Citydb artifacts are
// NOT precached: index+prefix alone are ~5.8 MB and load lazily on demand.
// Revisioned hashed app chunks (build/_app/immutable/**) — injected as
// build-relative suffixes, joined to BASE at runtime (apex vs subpath).
const PRECACHE = [];
// Injected 0 hashed assets by tools/gen-sw-precache.mjs.
const precacheUrls = (Array.isArray(PRECACHE) ? PRECACHE : []).map((s) => `${BASE}${s}`);
const VENDOR_PREFIX = `${BASE}vendor/`;
const IMMUTABLE_PREFIX = `${BASE}_app/immutable/`;
const CITYDB_MANIFEST = `${VENDOR_PREFIX}citydb/manifest.json`;
// Marks "this language was downloaded for offline use", so that the next
// deploy's worker downloads it again before it takes over.
const OFFLINE_MARK = `${BASE}sw-offline/`;

// Per-locale precache: the production build ships one list per locale
// (sw-precache/<locale>.json, written by tools/build-locales.mjs) and leaves
// PRECACHE empty. Install reads the locale from the open pages and caches
// only that language's chunks; precaching the merged list of every
// language made a first visit download all of them in the background.
// Chunks of another language are cached as they are used (fetch handler).
function localeOf(href) {
  const p = new URL(href).pathname;
  if (!p.startsWith(BASE)) return null;
  const seg = p.slice(BASE.length).split('/')[0].replace(/\.html$/, '');
  return /^[a-z]{2,3}(-x-[a-z]+)?$/.test(seg) ? seg : null;
}

async function openLocales() {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return new Set(wins.map((w) => localeOf(w.url)).filter(Boolean));
}

// Languages an earlier worker downloaded for offline use.
async function offlineLocales() {
  const out = new Set();
  for (const k of await caches.keys()) {
    for (const r of await (await caches.open(k)).keys()) {
      const p = new URL(r.url).pathname;
      if (p.startsWith(OFFLINE_MARK)) out.add(p.slice(OFFLINE_MARK.length));
    }
  }
  return out;
}

async function readList(name) {
  try {
    const r = await fetch(`${BASE}sw-precache/${name}.json`, { cache: 'no-cache' });
    if (r.ok) return (await r.json()).map((s) => `${BASE}${s}`);
  } catch {
    /* no list (single build or older deploy): runtime caching covers it */
  }
  return [];
}

// A static host may answer a page through a redirect (`x.html` to `x`), and
// the browser refuses a redirected response for a navigation. Store a copy
// without that flag.
async function clean(res) {
  if (!res.redirected) return res;
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}

// Best effort, one file at a time: a missing extra never costs the rest.
async function cacheEach(cache, urls) {
  const queue = [...urls];
  const worker = async () => {
    for (let url = queue.shift(); url; url = queue.shift()) {
      try {
        if (await cache.match(url, { ignoreVary: true })) continue;
        const res = await fetch(url, { priority: 'low' });
        if (res.ok) await cache.put(url, await clean(res));
      } catch {
        /* offline or flaky: the next launch tries again */
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

// The 404 shell may answer with status 404 (GitHub Pages serves /404.html as
// 200, other hosts may not), so it is stored as a 200.
async function cacheFallback(cache, url) {
  try {
    const res = await fetch(url);
    if (res.ok || res.status === 404) await cache.put(url, new Response(await res.blob(), { headers: res.headers }));
  } catch {
    /* cached pages still open */
  }
}

// The shell for a page that is not cached: its own language's, else that of
// a language whose code is cached, else the root one.
async function offlineShell(href) {
  const l = localeOf(href);
  const own = l && (await caches.match(fallbackOf(l), { ignoreVary: true }));
  if (own) return own;
  for (const k of await caches.keys()) {
    const c = await caches.open(k);
    for (const r of await c.keys()) {
      const cachedLocale = localeOf(r.url);
      if (cachedLocale && new URL(r.url).pathname === fallbackOf(cachedLocale)) return c.match(r, { ignoreVary: true });
    }
  }
  return caches.match(FALLBACK, { ignoreVary: true });
}

// Everything the home screen app needs to open any tool page offline, for
// one language: the pages (sw-precache/<locale>.pages.json, written by
// tools/gen-sw-precache.mjs) with their code. The city database is not
// included (several MB); it is cached when first used.
async function cacheOffline(locales) {
  const c = await caches.open(VERSION);
  for (const l of locales) {
    const [pages, chunks] = await Promise.all([readList(`${l}.pages`), readList(l)]);
    if (!pages.length) continue;
    await cacheEach(c, [...chunks, ...pages]);
    await cacheFallback(c, fallbackOf(l));
    await c.put(`${OFFLINE_MARK}${l}`, new Response(''));
  }
}

// User-confirmed activation (PWA self-update): the page posts
// { type: 'SKIP_WAITING' } only after the user taps Refresh in the update
// toast — never automatically — so the no-eager-activation policy above
// still holds; activation pairs the fresh network-first shell with
// matching hashed chunks, and the page reloads on controllerchange.
self.addEventListener('message', (ev) => {
  if (ev?.data?.type === 'SKIP_WAITING') self.skipWaiting();
  // Sent by the page when it runs as an installed (home screen) app. A
  // browser visit never downloads every page.
  if (ev?.data?.type === 'CACHE_OFFLINE') {
    const l = ev.source?.url && localeOf(ev.source.url);
    if (l) ev.waitUntil(cacheOffline([l]));
  }
});

// Background alerts (push-worker/): the server sends the finished text.
self.addEventListener('push', (ev) => {
  let msg = {};
  try {
    msg = ev.data?.json() ?? {};
  } catch {
    /* a push must always show something */
  }
  ev.waitUntil(
    self.registration.showNotification(msg.title || 'Astrology', {
      body: msg.body || '',
      tag: msg.tag || undefined,
      lang: msg.lang || undefined,
      dir: msg.dir || 'auto',
      icon: `${BASE}icon-192.png`,
      data: { url: msg.url || BASE },
    }),
  );
});

// A tap opens the app: the window already open, else a new one. Only pages
// of this app.
self.addEventListener('notificationclick', (ev) => {
  ev.notification.close();
  const target = new URL(ev.notification.data?.url || BASE, self.location.origin);
  const url = target.origin === self.location.origin && target.pathname.startsWith(BASE) ? target.href : BASE;
  ev.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const open = wins.find((w) => new URL(w.url).pathname.startsWith(BASE));
      return open ? open.focus() : self.clients.openWindow(url);
    }),
  );
});

self.addEventListener('install', (ev) => {
  ev.waitUntil(
    (async () => {
      const installed = await offlineLocales().catch(() => new Set());
      const locales = new Set([...(await openLocales().catch(() => [])), ...installed]);
      const c = await caches.open(VERSION);
      const chunks = (await Promise.all([...locales].map(readList))).flat();
      // All or nothing: if one of these fails, the install fails, the
      // previous worker and its complete cache stay, and a later visit
      // retries.
      await c.addAll([...new Set([...VENDOR, ...precacheUrls, ...chunks])]);
      // The start page of each open language, so that the next launch
      // works offline, and the shells around it.
      await cacheEach(c, [...SHELL, ...[...locales].flatMap((l) => [`${BASE}${l}`, `${BASE}${l}/__data.json`])]);
      await Promise.all([FALLBACK, ...[...locales].map(fallbackOf)].map((url) => cacheFallback(c, url)));
      await cacheOffline(installed);
    })(),
  );
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))),
  );
});

// Rejects only when offline and nothing is cached under `key`. Error
// responses are never cached: a cached error pairs an old shell with pruned
// chunk hashes on a later visit, and the app-side reload guard cannot tell
// skew from damage.
function networkFirst(request, key) {
  return fetch(request)
    .then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(key, copy));
      }
      return res;
    })
    .catch(async (err) => {
      const hit = await caches.match(key, { ignoreVary: true });
      if (hit) return hit;
      throw err;
    });
}

self.addEventListener('fetch', (ev) => {
  const url = new URL(ev.request.url);
  if (url.origin !== location.origin) return;
  // Cache-busted freshness probes (citydb manifest ?nocache=…): network
  // only, never stored — otherwise every load mints an unmatchable cache
  // entry and the cache grows without bound.
  // The city database's manifest is the exception: without the last good
  // copy, place search cannot start offline.
  if (url.pathname === CITYDB_MANIFEST) {
    ev.respondWith(networkFirst(ev.request, url.pathname));
    return;
  }
  if (url.pathname.endsWith('manifest.json')) return;
  // Navigations: NETWORK-FIRST. A deploy replaces hashed chunks, so a
  // cache-first shell would pair stale HTML with 404'd imports (dead
  // page, deploy-skew). Cache answers only when offline.
  if (ev.request.mode === 'navigate') {
    ev.respondWith(
      networkFirst(ev.request, ev.request).catch(async () => {
        // Query strings (?date=…) are read by the client; the page is the
        // same. `/en/` is `/en`.
        const path = url.pathname === BASE ? BASE : url.pathname.replace(/\/$/, '');
        const opts = { ignoreSearch: true, ignoreVary: true };
        return (await caches.match(path, opts)) || (await offlineShell(url.href)) || Response.error();
      }),
    );
    return;
  }
  // Page data for client-side navigation: unhashed, so network-first like
  // the pages. SvelteKit adds a query string, so the key is the path.
  if (url.pathname.endsWith('/__data.json')) {
    ev.respondWith(networkFirst(ev.request, url.pathname).catch(() => Response.error()));
    return;
  }
  ev.respondWith(
    caches.match(ev.request).then((hit) => {
      if (hit) return hit;
      return fetch(ev.request)
        .then((res) => {
          // Vendor bytes and content-hashed chunks are safe to keep for the
          // deploy (a new deploy gets a new cache VERSION). Chunks not in
          // the install list (another language, a lazy card) land here.
          if ((url.pathname.startsWith(VENDOR_PREFIX) || url.pathname.startsWith(IMMUTABLE_PREFIX)) && res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(ev.request, copy));
          }
          return res;
        })
        // Offline/flaky net: a rejected fetch here used to surface as an
        // unhandled "TypeError: Failed to fetch" per request. Fall back to
        // whatever the cache holds (possibly a newer precache entry), else
        // a network error response — never a dangling rejection.
        .catch(() => caches.match(ev.request).then((retry) => retry || Response.error()));
    }),
  );
});
