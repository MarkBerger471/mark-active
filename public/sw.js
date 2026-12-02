// BUMP THIS on every deploy that ships app-code changes. The activate handler
// deletes any cache whose name != CACHE_NAME, so bumping is what forces
// returning clients off the previously-cached (stale) shell. Deploys that
// don't bump it leave repeat visitors on the old version until manual cache-bust.
const CACHE_NAME = 'bb-shell-v60';
// Page-to-page navigation payloads (Next.js "RSC" requests). Kept in their own
// cache so they can be dropped as a unit when a new build is detected.
const RSC_CACHE = 'bb-rsc-v1';
const IS_LOCALHOST = self.location.hostname === 'localhost' || self.location.hostname === '127.0.0.1';
// Precache the app-shell HTML + the PWA manifest so a repeat/standalone launch
// paints from cache with zero network wait (stale-while-revalidate below keeps
// them fresh). Static JS/CSS are hashed and cached cache-first on first fetch.
const PAGES = ['/', '/login', '/body-metrix', '/training-plan', '/nutrition-plan', '/vitals', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  if (IS_LOCALHOST) {
    self.skipWaiting();
    return;
  }
  // Per-URL precache so a single failing route doesn't void the entire shell
  // (cache.addAll is atomic — one bad URL leaves the cache empty).
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(PAGES.map((url) =>
        fetch(url).then((res) => {
          if (!cacheable(res)) return;
          const forAssets = res.clone();
          return cache.put(url, res).then(() => precacheAssets(forAssets));
        })
      ))
    ).then(() => caches.delete(RSC_CACHE))
  );
  self.skipWaiting();
});

// Cache every hashed JS/CSS/font file a page's HTML references. Without this
// only the HTML was precached: the first launch after an install or a deploy
// still had to download the whole bundle before anything could render. With it,
// a launch needs nothing from the network to paint — the next version's files
// are fetched in the background while the current one is on screen.
// The set of script files a page's HTML loads identifies the build it belongs to.
function buildSignature(html) {
  return [...new Set(html.match(/\/_next\/static\/[^"'\\ )<>]+\.js/g) || [])].sort().join('|');
}

// A fresh copy of a page arrived from the network. If it belongs to a different
// build than the copy we had, the app was just deployed:
//  - drop cached navigation payloads (they belong to the old build),
//  - re-fetch the other pages too, so every tab is on the same build,
//  - download the new build's files,
//  - then tell open pages, which reload themselves if the user hasn't touched
//    anything yet (see PWAProvider). Mixing an old page with new-build payloads
//    is what made every tab tap fall back to a slow full page load.
async function onFreshPage(request, response) {
  const cache = await caches.open(CACHE_NAME);
  const old = await cache.match(request);
  const [oldSig, newHtml] = await Promise.all([
    old ? old.text().then(buildSignature) : Promise.resolve(null),
    response.clone().text(),
  ]);
  const newSig = buildSignature(newHtml);
  await cache.put(request, response.clone());
  if (oldSig === newSig) return;            // same build → everything is cached already
  await caches.delete(RSC_CACHE);
  await Promise.allSettled(PAGES.map(async (url) => {
    const res = await fetch(url);
    if (!cacheable(res)) return;
    const forAssets = res.clone();
    await cache.put(url, res);
    await precacheAssets(forAssets);
  }));
  await precacheAssets(response);
  if (oldSig !== null) {
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach((c) => c.postMessage({ type: 'bb-new-build' }));
  }
}

// Navigation payloads: cache-first, keyed by the full URL. Next.js puts a hash
// of the request's routing headers in the `_rsc` query param, so one URL always
// means one payload within a build. Serving them from cache means switching
// tabs never waits on the network (and works offline).
async function rscCacheFirst(request) {
  const cache = await caches.open(RSC_CACHE);
  const hit = await cache.match(request.url, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok && res.status === 200 && (res.headers.get('content-type') || '').includes('text/x-component')) {
    cache.put(request.url, res.clone()).catch(() => {});
  }
  return res;
}

async function precacheAssets(response) {
  try {
    const html = await response.text();
    const cache = await caches.open(CACHE_NAME);
    const seen = new Set();
    // Follow references: page HTML → its chunks → the chunks THOSE load lazily
    // (code-split features such as the Firestore layer or the insulin card are
    // only named inside other JS files, as "static/chunks/<hash>.js").
    const visit = async (u) => {
      if (seen.has(u)) return;
      seen.add(u);
      let res = await cache.match(u);
      if (!res) {
        res = await fetch(u);
        if (!cacheable(res)) return;
        await cache.put(u, res.clone());
      }
      if (!u.endsWith('.js')) return;
      const js = await res.text();
      const refs = js.match(/static\/chunks\/[^"'\\ )<>]+\.(?:js|css)/g) || [];
      await Promise.allSettled([...new Set(refs)].map((r) => visit('/_next/' + r)));
    };
    const urls = html.match(/\/_next\/static\/[^"'\\ )<>]+\.(?:js|css|woff2)/g) || [];
    await Promise.allSettled([...new Set(urls)].map(visit));
  } catch (e) { /* best effort */ }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== RSC_CACHE).map((k) => caches.delete(k)))
    )
  );
  // Intentionally NOT calling self.clients.claim(): existing tabs keep using
  // the previous SW until next cold launch. Avoids mid-session disruption
  // (the controllerchange-triggered reload could land on an empty cache
  // window and surface as "This page couldn't load" on iOS).
});

// Cache a response only if it's a real OK page (not redirect, not error)
function cacheable(response) {
  return response && response.ok && response.status === 200 && !response.redirected;
}

// Last-resort fallback so respondWith never resolves to undefined.
async function offlineFallback(request) {
  if (request.mode === 'navigate') {
    const cachedRoot = await caches.match('/');
    if (cachedRoot) return cachedRoot;
  }
  return new Response('', { status: 504, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  if (IS_LOCALHOST) return;

  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;

  // Skip Firebase/Firestore — handled by IDB layer
  if (
    url.hostname.includes('firestore.googleapis.com') ||
    url.hostname.includes('firebase') ||
    url.hostname.includes('googleapis.com')
  ) return;

  // Skip API routes — straight to network
  if (url.pathname.startsWith('/api/')) return;

  // Next.js App Router navigation payloads — cache-first (see rscCacheFirst).
  if (url.origin === self.location.origin && url.searchParams.has('_rsc')) {
    event.respondWith(rscCacheFirst(event.request).catch(() => fetch(event.request)));
    return;
  }
  if (url.pathname.startsWith('/_next/data/')) return;

  // Static assets (immutable, hash-based filenames) — cache first
  if (url.pathname.startsWith('/_next/static/')) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request)
          .then((response) => {
            if (cacheable(response)) {
              const clone = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
            }
            return response;
          })
          .catch(() => offlineFallback(event.request));
      })
    );
    return;
  }

  // Navigation — stale-while-revalidate, never resolves to undefined
  if (event.request.mode === 'navigate') {
    const networkPromise = fetch(event.request)
      .then((response) => {
        if (cacheable(response)) {
          // Store the fresh HTML; if it is a new build, bring the whole cache
          // over to it (see onFreshPage).
          event.waitUntil(onFreshPage(event.request, response.clone()).catch(() => {}));
        }
        return response;
      })
      .catch(() => null);
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return networkPromise.then((res) => res || offlineFallback(event.request));
      })
    );
    return;
  }

  // Other resources — stale-while-revalidate, with offline fallback
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const networkPromise = fetch(event.request)
        .then((response) => {
          if (cacheable(response)) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
          }
          return response;
        })
        .catch(() => null);
      if (cached) return cached;
      return networkPromise.then((res) => res || offlineFallback(event.request));
    })
  );
});
