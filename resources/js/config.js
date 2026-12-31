// Single source of truth for dev-environment detection (hostname + port).
// Consumed by dev-env.js so the heuristic lives in exactly one place.
export const isDev =
  window.location.hostname === 'localhost' ||
  window.location.hostname === '127.0.0.1' ||
  window.location.port === '3001';

// All API calls go through /api (dev and prod) — nginx proxies to the backend.
export const API_BASE = '/api';

// OpenStreetMap place search, called from the browser by travel's lookups and
// trip places (#731). connect-src allows it (nginx-security-headers.conf).
export const NOMINATIM_URL = 'https://nominatim.openstreetmap.org';
