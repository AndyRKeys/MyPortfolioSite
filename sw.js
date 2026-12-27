const DEPLOY_VERSION = '__DEPLOY_VERSION__';
// Service worker for andykeys.me (#549). nginx replaces the placeholder above
// with the deploy's commit, so every deploy is a new worker with a new cache.
// What may be cached is decided in /resources/js/sw-rules.js; this file only
// carries out the strategy for each class. It logs nothing about requests.
/* global PortfolioSw, PortfolioSwPush */
importScripts('/resources/js/sw-rules.js', '/resources/js/safe-path.js', '/resources/js/sw-push.js');

const CACHE_NAME = PortfolioSw.cacheNameFor(DEPLOY_VERSION);
const OFFLINE_URL = '/offline.html';
let retired = false; // set once the site no longer wants this worker (see checkStillWanted)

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
    case 'public-api': event.respondWith(networkFirst(event, request.url, offlineJson)); break;
    case 'public-page':
      event.respondWith(networkFirst(event, PortfolioSw.navigationCacheKey(request.url, self.location.origin), offlinePage));
      break;
    case 'static-fresh': event.respondWith(networkFirst(event, request.url, () => Response.error())); break;
    case 'admin-page': event.respondWith(adminPage(event)); break;
    case 'static': event.respondWith(staleWhileRevalidate(event, request)); break;
    default: break;
  }
});

// ── Strategies

// Cache writes run after the response is handed over, and a failed write
// (full disk, quota) is ignored: it must never turn into "offline" (#549 I1)
function storeLater(event, key, response) {
  if (!key || retired || !PortfolioSw.isCacheableResponse(response)) return;
  const write = Promise.resolve()
    .then(() => (retired ? null : caches.open(CACHE_NAME)))
    .then((cache) => cache && cache.put(key, response))
    .catch(() => {});
  try {
    event.waitUntil(write);
  } catch {
    // the event's lifetime already ended; the write still runs while the worker does
  }
}

// key is the cache key, or null to never store (and never read) this request
async function networkFirst(event, key, fallback) {
  let response;
  try {
    response = await fetch(event.request);
  } catch {
    const cached = key && await caches.match(key, { cacheName: CACHE_NAME });
    return cached || fallback();
  }
  storeLater(event, key, response.clone());
  if (event.request.mode === 'navigate') checkStillWanted(event, response);
  return response;
}

async function staleWhileRevalidate(event, request) {
  const cached = await caches.match(request, { cacheName: CACHE_NAME });
  const network = fetch(request).then((response) => {
    storeLater(event, request.url, response.clone());
    return response;
  });
  if (cached) {
    event.waitUntil(network.catch(() => {}));
    return cached;
  }
  return network;
}

// Admin pages are never stored and never served from the cache
async function adminPage(event) {
  let response;
  try {
    response = await fetch(event.request);
  } catch {
    return offlinePage();
  }
  checkStillWanted(event, response);
  return response;
}

// ── Retiring after a rollback (#549 I2)
// Every page of a site with this worker loads /resources/js/pwa.js (enforced
// by test-pwa-pages.mjs). A full HTML page without it means the site was
// rolled back past #549: remove our caches and unregister, so the old worker
// doesn't keep serving pages it no longer belongs to.
function checkStillWanted(event, response) {
  if (response.status !== 200 || !(response.headers.get('Content-Type') || '').includes('text/html')) return;
  const check = response.clone().text().then(async (html) => {
    if (html.includes('/resources/js/pwa.js')) return;
    console.warn('[pwa] the site no longer loads pwa.js — removing this service worker and its caches');
    retired = true;
    await self.registration.unregister();
    const ours = (await caches.keys()).filter((name) => name.startsWith(PortfolioSw.CACHE_PREFIX));
    await Promise.all(ours.map((name) => caches.delete(name)));
  }).catch(() => {});
  try {
    event.waitUntil(check);
  } catch {
    // lifetime over; the check still runs while the worker does
  }
}

async function offlinePage() {
  const cached = await caches.match(OFFLINE_URL, { cacheName: CACHE_NAME });
  return cached || new Response('You are offline.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

function offlineJson() {
  return new Response(JSON.stringify({ error: 'offline' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
}

// ── Push notifications (#549)
// Every push shows a notification (Chrome requires it); a tap opens the
// payload's page, same-origin only (safe-path.js). Nothing about a payload is
// logged.
self.addEventListener('push', (event) => {
  const p = PortfolioSwPush.parsePushPayload(event.data ? event.data.text() : null);
  event.waitUntil(self.registration.showNotification(p.title, {
    body: p.body,
    tag: p.tag,
    renotify: true,
    data: { url: p.url },
    icon: '/resources/img/icons/icon-192.png',
    badge: '/resources/img/icons/icon-192.png',
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = PortfolioSwPush.notificationTarget(event.notification.data && event.notification.data.url, self.location.origin);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = windows.find((w) => w.url === target);
    if (open) return open.focus();
    return self.clients.openWindow(target);
  })());
});

// The browser renewed the subscription. The worker can't reach the API (no
// login here), so it only re-subscribes; the admin page registers the new one
// with the server on its next visit (resources/js/admin/push.js).
self.addEventListener('pushsubscriptionchange', (event) => {
  const old = event.oldSubscription;
  if (!old || !old.options) return;
  event.waitUntil(self.registration.pushManager.subscribe(old.options));
});
