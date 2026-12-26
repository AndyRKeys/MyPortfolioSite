// Service worker cache rules (#549): what the worker may store, and how.
// A classic script (no import/export) so sw.js can load it with importScripts
// and node:test can load it with a side-effect import. Assigns
// globalThis.PortfolioSw. Keep it pure: no caches, fetch or logging here.
(function (scope) {
  'use strict';

  const CACHE_PREFIX = 'portfolio-';

  // ── Public reads allowed offline (D8): exact shapes only
  const PUBLIC_API_ROOTS = ['posts', 'travel', 'ai-blog'];
  const RESERVED_KEYS = new Set(['all', 'admin', 'schedule', 'generate']);
  // Tested against the raw (still-encoded) path, so %2F and dots never match
  const KEY_PATTERN = /^[A-Za-z0-9-]+$/;

  function cacheNameFor(version) {
    return CACHE_PREFIX + version;
  }

  function cachesToDelete(names, current) {
    return names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== current);
  }

  function isPublicApi(pathname) {
    const parts = pathname.split('/'); // ['', 'api', root, key?]
    if (parts.length < 3 || parts.length > 4 || parts[1] !== 'api') return false;
    if (!PUBLIC_API_ROOTS.includes(parts[2])) return false;
    if (parts.length === 3) return true;
    const key = parts[3];
    return KEY_PATTERN.test(key) && !RESERVED_KEYS.has(key);
  }

  function isAdminPath(pathname) {
    return pathname === '/admin' || pathname.startsWith('/admin/');
  }

  // nginx merges repeated slashes and decodes %xx before matching, so a path
  // is judged by what nginx will see. Returns null when it can't be decoded.
  function normalisePath(pathname) {
    try {
      return decodeURIComponent(pathname.replace(/\/{2,}/g, '/'));
    } catch {
      return null;
    }
  }

  // Login and search are never stored, nor any page whose address carries a
  // token (legacy ?token= magic links); other pages are stored under their URL
  const UNSTORED_PAGES = new Set(['/login/', '/search/']);
  function navigationCacheKey(url, origin) {
    let parsed;
    try {
      parsed = new URL(url, origin);
    } catch {
      return null;
    }
    if (UNSTORED_PAGES.has(parsed.pathname)) return null;
    for (const name of parsed.searchParams.keys()) {
      if (name.toLowerCase() === 'token') return null;
    }
    return parsed.href;
  }

  // Returns 'bypass' | 'network-only' | 'public-api' | 'static' | 'static-fresh' | 'public-page' | 'admin-page'
  function classify(req) {
    let url;
    try {
      url = new URL(req.url, req.origin);
    } catch {
      return 'network-only';
    }
    if (url.origin !== req.origin) return 'bypass';
    if (req.method !== 'GET' || req.hasAuthorization || req.hasRange) return 'network-only';

    const raw = url.pathname;
    const path = normalisePath(raw);
    // Anything that needs normalising is never cached: a navigation goes to the
    // network only (it may be an admin page), anything else is network-only
    if (path !== raw) return req.mode === 'navigate' ? 'admin-page' : 'network-only';

    if (path === '/api' || path.startsWith('/api/')) return isPublicApi(path) ? 'public-api' : 'network-only';
    if (req.mode === 'navigate') return isAdminPath(path) ? 'admin-page' : 'public-page';
    if (path === '/manifest.webmanifest') return 'static';
    // Only ?v= URLs change on every deploy; unversioned files (module imports,
    // images, uploads) are fetched first and cached only for offline (#549 C1)
    if (path.startsWith('/resources/')) return url.searchParams.get('v') ? 'static' : 'static-fresh';
    if (path.startsWith('/uploads/')) return 'static-fresh';
    return 'network-only';
  }

  function isCacheableResponse(res) {
    return res.status === 200 && res.type === 'basic';
  }

  scope.PortfolioSw = Object.freeze({ CACHE_PREFIX, cacheNameFor, cachesToDelete, classify, isCacheableResponse, navigationCacheKey });
})(globalThis);
