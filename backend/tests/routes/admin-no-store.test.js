/**
 * Every admin GET route sends Cache-Control: no-store (#549).
 *
 * The PWA's service worker never caches authenticated requests, but the
 * browser's own HTTP cache follows the server's headers. Admin data must
 * never be kept there either, so every route that needs the admin login
 * says no-store. Routes add the header one by one (noStore middleware), so
 * this test finds every GET route in the app by itself: any route that
 * refuses a request without a login (401) is an admin route, and must
 * answer a request with a valid admin login with no-store. A new admin route
 * that forgets noStore fails here.
 *
 * The database is mocked to return no rows and outbound fetches fail, so
 * routes answer with empty results or errors; the header is what is tested.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const SECRET = 'test-admin-secret-32-chars-minimum!';

vi.mock('../../db/pool.js', () => ({
  pool: {
    query:   vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    connect: vi.fn().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }), release: vi.fn() }),
  },
}));
vi.mock('../../utils/audit.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));

import { createApp } from '../../app.js';

const UUID = '123e4567-e89b-12d3-a456-426614174000';

/** Mount path of a router layer, from Express 4's mount regexp (e.g. /^\/posts\/?(?=\/|$)/i → /posts). */
function mountPath(layer) {
  if (layer.path) return layer.path;
  const src = layer.regexp?.source ?? '';
  if (src === '^\\/?(?=\\/|$)' || src === '^\\/?$') return '';
  const m = src.match(/^\^((?:\\\/[^\\?(]+)+)\\\/\?\(\?=\\\/\|\$\)$/);
  return m ? m[1].replace(/\\\//g, '/') : null;
}

/** Every GET route as a concrete path (params filled with a UUID). */
function getRoutes(stack, prefix = '') {
  const out = [];
  for (const layer of stack) {
    if (layer.route) {
      if (!layer.route.methods.get) continue;
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        if (typeof p !== 'string') continue;
        out.push((prefix + p).replace(/:[A-Za-z_]+\??/g, UUID).replace(/\/+$/, '') || '/');
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      const mp = mountPath(layer);
      if (mp === null) continue;
      out.push(...getRoutes(layer.handle.stack, prefix + mp));
    }
  }
  return [...new Set(out)];
}

/**
 * Status and headers only: hang up as soon as the headers arrive, so a
 * streaming route (server-sent events, never ends) is checked like the rest.
 */
function headersOf(req) {
  return req.buffer(false).parse((res, cb) => { res.destroy(); cb(null, null); })
    .then(r => r, e => e.response ?? { status: 'error', headers: {} });
}

let app;
let routes;
const admin = () => `Bearer ${jwt.sign({ id: 1, email: 'a@example.com', username: 'admin' }, SECRET, { algorithm: 'HS256', expiresIn: '5m' })}`;

beforeAll(() => {
  process.env.JWT_SECRET = SECRET;
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no network in tests')));
  app = createApp();
  routes = getRoutes(app._router.stack);
});
afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.JWT_SECRET;
});

describe('admin GET routes send Cache-Control: no-store', () => {
  it('finds the app\'s GET routes (guard against the walker silently finding none)', () => {
    expect(routes.length).toBeGreaterThan(30);
    for (const known of ['/posts/all', '/audit', '/auth/passkeys', '/stats/jobs', '/workspace/tasks', '/trips', `/trips/${UUID}`]) {
      expect(routes).toContain(known);
    }
  });

  it('every route that needs the admin login answers it with no-store', async () => {
    const adminRoutes = [];
    const missing = [];
    for (const path of routes) {
      const anon = await headersOf(request(app).get(path));
      if (anon.status !== 401) continue;
      adminRoutes.push(path);
      const res = await headersOf(request(app).get(path).set('Authorization', admin()));
      if (!/\bno-store\b/.test(res.headers['cache-control'] || '')) {
        missing.push(`${path} → ${res.status} cache-control=${res.headers['cache-control'] ?? '(none)'}`);
      }
    }
    expect(adminRoutes.length).toBeGreaterThan(15);
    expect(missing).toEqual([]);
  }, 60_000);
});
