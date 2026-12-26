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

  function isStaticPath(pathname) {
    return pathname.startsWith('/resources/') || pathname.startsWith('/uploads/') || pathname === '/manifest.webmanifest';
  }

  // Returns 'bypass' | 'network-only' | 'public-api' | 'static' | 'public-page' | 'admin-page'
  function classify(req) {
    let url;
    try {
      url = new URL(req.url, req.origin);
    } catch {
      return 'network-only';
    }
    if (url.origin !== req.origin) return 'bypass';
    if (req.method !== 'GET' || req.hasAuthorization || req.hasRange) return 'network-only';

    const path = url.pathname;
    if (path === '/api' || path.startsWith('/api/')) return isPublicApi(path) ? 'public-api' : 'network-only';
    if (req.mode === 'navigate') return isAdminPath(path) ? 'admin-page' : 'public-page';
    if (isStaticPath(path)) return 'static';
    return 'network-only';
  }

  function isCacheableResponse(res) {
    return res.status === 200 && res.type === 'basic';
  }

  scope.PortfolioSw = Object.freeze({ CACHE_PREFIX, cacheNameFor, cachesToDelete, classify, isCacheableResponse });
})(globalThis);
