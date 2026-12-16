/* ═══════════════════════════════════════════════════════════════════════════
   FOCITSA Knowledge Base — Resilient App Shell Service Worker
   - Network-first for HTML, manifest, and unhashed first-party JS/CSS
   - Cache-first strictly for immutable vendor libraries & logo
   - Explicit bypass for /api/* so chunk streaming & AbortController never stall
   ═══════════════════════════════════════════════════════════════════════════ */

'use strict';

const CACHE_NAME = 'focitsa-shell-v2026.14';

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/manifest.version.json',
  '/assets/style.css?v=2026.10',
  '/assets/storage.js?v=2026.9',
  '/assets/reader-search.js?v=2026.9',
  '/assets/reader.js?v=2026.12',
  '/assets/app.js?v=2026.14',
  '/assets/search.worker.js?v=2026.9',
  '/assets/fuse.min.js?v=2026.5',
  '/assets/focitsa-logo.jpg?v=2026.4',
  '/assets/vendor/pdf.min.js?v=2026.5',
  '/assets/vendor/pdf.worker.min.js?v=2026.5',
  '/assets/vendor/mammoth.browser.min.js?v=2026.5',
  '/assets/vendor/purify.min.js?v=2026.5',
];

function isImmutableVendorAsset(pathname) {
  return (
    pathname.startsWith('/assets/vendor/') ||
    pathname === '/assets/fuse.min.js' ||
    pathname === '/assets/focitsa-logo.jpg'
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_URLS.map((url) =>
            cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((staleKey) => caches.delete(staleKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

async function cacheFirst(request) {
  const cached =
    (await caches.match(request)) ||
    (await caches.match(request, { ignoreSearch: true }));
  if (cached) {
    return cached;
  }

  const networkRes = await fetch(request);
  if (networkRes && networkRes.ok && networkRes.type === 'basic') {
    const cache = await caches.open(CACHE_NAME);
    cache.put(request, networkRes.clone()).catch(() => {});
  }
  return networkRes;
}

async function networkFirst(request) {
  try {
    const fetchTarget = request.mode === 'navigate'
      ? new Request(request.url, { cache: 'no-cache' })
      : request;
    const networkRes = await fetch(fetchTarget);
    if (networkRes && networkRes.ok && networkRes.type === 'basic') {
      const cache = await caches.open(CACHE_NAME);
      cache.put(request, networkRes.clone()).catch(() => {});
    }
    return networkRes;
  } catch (err) {
    const exactMatch = await caches.match(request);
    if (exactMatch) return exactMatch;

    const ignoreSearchMatch = await caches.match(request, { ignoreSearch: true });
    if (ignoreSearchMatch) return ignoreSearchMatch;

    if (request.mode === 'navigate') {
      const shellFallback =
        (await caches.match('/index.html')) || (await caches.match('/'));
      if (shellFallback) return shellFallback;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!request || request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Never intercept /api/* chunk streaming, downloads, or retries
  if (url.pathname.startsWith('/api/')) return;

  if (isImmutableVendorAsset(url.pathname)) {
    event.respondWith(cacheFirst(request));
    return;
  }

  event.respondWith(networkFirst(request));
});
