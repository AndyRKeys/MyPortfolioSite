const DEPLOY_VERSION = '__DEPLOY_VERSION__';
// Service worker for andykeys.me (#549). nginx replaces the placeholder above
// with the deploy's commit, so every deploy is a new worker with a new cache.
// What may be cached is decided in /resources/js/sw-rules.js; this file only
// carries out the strategy for each class. It logs nothing about requests.
/* global PortfolioSw */
importScripts('/resources/js/sw-rules.js');

const CACHE_NAME = PortfolioSw.cacheNameFor(DEPLOY_VERSION);
const OFFLINE_URL = '/offline.html';

// ── Install: the offline page and the files it links to
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const res = await fetch(OFFLINE_URL, { cache: 'no-store' });
    if (!PortfolioSw.isCacheableResponse(res)) throw new Error('offline page unavailable: ' + res.status);
    const html = await res.clone().text();
    await cache.put(OFFLINE_URL, res);
    // Same-origin stylesheets and scripts, with the ?v= nginx added to them
    const assets = [...html.matchAll(/(?:href|src)="(\/resources\/[^"]+\.(?:css|js)(?:\?[^"]*)?)"/g)].map((m) => m[1]);
    await cache.addAll([...new Set(assets)]);
    await self.skipWaiting();
  })());
});

// ── Activate: drop every older portfolio- cache, then take over open pages
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const stale = PortfolioSw.cachesToDelete(await caches.keys(), CACHE_NAME);
    await Promise.all(stale.map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

// ── Fetch
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const kind = PortfolioSw.classify({
    method: request.method,
    url: request.url,
    origin: self.location.origin,
    mode: request.mode,
    hasAuthorization: request.headers.has('Authorization'),
    hasRange: request.headers.has('Range'),
  });

  // bypass and network-only: no respondWith, so the browser does exactly what
  // it would without a worker (uploads, Range video, auth, writes, other sites)
  switch (kind) {
    case 'public-api': event.respondWith(networkFirst(request, offlineJson)); break;
    case 'public-page': event.respondWith(networkFirst(request, offlinePage)); break;
    case 'admin-page': event.respondWith(adminPage(request)); break;
    case 'static': event.respondWith(staleWhileRevalidate(event, request)); break;
    default: break;
  }
});

// ── Strategies

async function store(request, response) {
  if (!PortfolioSw.isCacheableResponse(response)) return;
  const cache = await caches.open(CACHE_NAME);
  await cache.put(request, response);
}

async function networkFirst(request, fallback) {
  try {
    const response = await fetch(request);
    await store(request, response.clone());
    return response;
  } catch {
    const cached = await caches.match(request, { cacheName: CACHE_NAME });
    return cached || fallback();
  }
}

async function staleWhileRevalidate(event, request) {
  const cached = await caches.match(request, { cacheName: CACHE_NAME });
  const network = fetch(request).then(async (response) => {
    await store(request, response.clone());
    return response;
  });
  if (cached) {
    event.waitUntil(network.catch(() => {}));
    return cached;
  }
  return network;
}

// Admin pages are never stored and never served from the cache
async function adminPage(request) {
  try {
    return await fetch(request);
  } catch {
    return offlinePage();
  }
}

async function offlinePage() {
  const cached = await caches.match(OFFLINE_URL, { cacheName: CACHE_NAME });
  return cached || new Response('You are offline.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

function offlineJson() {
  return new Response(JSON.stringify({ error: 'offline' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
}
