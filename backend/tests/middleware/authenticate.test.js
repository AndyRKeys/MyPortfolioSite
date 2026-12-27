/**
 * authenticate / authenticateAllowing unit tests (#615).
 * No DB or HTTP server — the middleware is called directly.
 *
 * Admin JWTs (JWT_SECRET) pass every protected route. Service JWTs
 * (SERVICE_JWT_SECRET) pass only routes that list their scope, and are
 * refused with 403 everywhere else. Logs say why, never the token.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';

const logs = vi.hoisted(() => []);
vi.mock('../../utils/logger.js', () => {
  const rec = (level) => (obj, msg) => logs.push({ level, obj, msg: typeof obj === 'string' ? obj : msg });
  return { logger: { info: rec('info'), warn: rec('warn'), debug: rec('debug'), error: rec('error') } };
});

import { authenticate, authenticateAllowing } from '../../middleware/authenticate.js';

const ADMIN_SECRET   = 'unit-admin-secret-32-chars-minimum!!';
const SERVICE_SECRET = 'unit-service-secret-32-chars-minimum';
const now = () => Math.floor(Date.now() / 1000);

function serviceToken(claims = {}, { secret = SERVICE_SECRET, ttl = 600, ...opts } = {}) {
  return jwt.sign(
    { role: 'service', service: 'test-runner', sub: 'service:test-runner', ...claims },
    secret,
    { algorithm: 'HS256', ...(ttl === null ? {} : { expiresIn: ttl }), ...opts },
  );
}

function run(mw, token, url = '/posts') {
  const req = { headers: token === undefined ? {} : { authorization: `Bearer ${token}` }, originalUrl: `/api${url}?q=secret-query`, method: 'POST' };
  let status = null, body = null, nextCalled = false;
  const headers = {};
  const res = {
    set(k, v) { headers[k.toLowerCase()] = v; return this; },
    status(s) { status = s; return this; },
    json(b) { body = b; return this; },
  };
  mw(req, res, () => { nextCalled = true; });
  return { req, status, body, nextCalled, headers };
}

const testRunnerRoute = authenticateAllowing('test-runner');
const deployRoute     = authenticateAllowing('deploy-webhook');

beforeEach(() => {
  logs.length = 0;
  process.env.JWT_SECRET         = ADMIN_SECRET;
  process.env.SERVICE_JWT_SECRET = SERVICE_SECRET;
  process.env.DEPLOY_ENV         = 'dev';
  delete process.env.ALLOW_TEST_RUNNER_TOKENS;
});

afterEach(() => {
  process.env.JWT_SECRET = 'test-secret-for-vitest';
  delete process.env.SERVICE_JWT_SECRET;
  delete process.env.DEPLOY_ENV;
  delete process.env.ALLOW_TEST_RUNNER_TOKENS;
});

const allLogText = () => JSON.stringify(logs);

// ── Admin tokens

describe('admin JWT', () => {
  it('passes a plain admin route and a service-allowing route', () => {
    const token = jwt.sign({ id: 'u1', email: 'a@example.com' }, ADMIN_SECRET, { expiresIn: '1h' });
    for (const mw of [authenticate, testRunnerRoute, deployRoute]) {
      const r = run(mw, token);
      expect(r.nextCalled).toBe(true);
      expect(r.req.user.id).toBe('u1');
    }
  });

  it('is refused (401) when expired', () => {
    const token = jwt.sign({ id: 'u1' }, ADMIN_SECRET, { expiresIn: -10 });
    const r = run(authenticate, token);
    expect(r.status).toBe(401);
    expect(r.nextCalled).toBe(false);
  });

  it('is refused (401) when signed with another secret', () => {
    const token = jwt.sign({ id: 'u1' }, 'not-the-secret-at-all-not-the-secret');
    expect(run(authenticate, token).status).toBe(401);
  });

  it('is refused (401) when signed with a non-HS256 algorithm', () => {
    const token = jwt.sign({ id: 'u1' }, ADMIN_SECRET, { algorithm: 'HS512' });
    expect(run(authenticate, token).status).toBe(401);
  });

  it('is refused (401) with no Authorization header or a non-Bearer one', () => {
    expect(run(authenticate, undefined).status).toBe(401);
    const req = { headers: { authorization: 'Basic abc' }, originalUrl: '/api/posts' };
    let status;
    authenticate(req, { set() { return this; }, status(s) { status = s; return this; }, json() { return this; } }, () => {});
    expect(status).toBe(401);
  });

  it('a service-shaped payload signed with JWT_SECRET is refused (403) everywhere', () => {
    const token = serviceToken({}, { secret: ADMIN_SECRET });
    for (const mw of [authenticate, testRunnerRoute, deployRoute]) {
      const r = run(mw, token);
      expect(r.status).toBe(403);
      expect(r.nextCalled).toBe(false);
    }
    expect(logs.some(l => l.msg.includes('[auth/service] service token rejected') && l.obj.reason === 'service_claims_signed_with_admin_secret')).toBe(true);
  });
});

// ── test-runner scope

describe('test-runner service token', () => {
  it('passes a route that allows test-runner, as service:test-runner and nothing more', () => {
    const token = serviceToken({ userId: 'admin-uuid', id: 'admin-uuid', email: 'a@example.com', sub: 'someone-else' });
    const r = run(testRunnerRoute, token);
    expect(r.nextCalled).toBe(true);
    // Claims that could pose as the admin user are dropped; sub is fixed by scope
    expect(r.req.user).toEqual({ role: 'service', service: 'test-runner', sub: 'service:test-runner', iat: expect.any(Number), exp: expect.any(Number) });
    const accepted = logs.find(l => l.msg.includes('[auth/service] service token accepted'));
    expect(accepted.obj).toMatchObject({ scope: 'test-runner', route: '/api/posts' });
  });

  it('is refused (403) on a plain admin-only route, and the log says why', () => {
    const r = run(authenticate, serviceToken(), '/stats/visits');
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/scope/i);
    const line = logs.find(l => l.msg.includes('[auth/service] service token rejected'));
    expect(line.obj).toMatchObject({ scope: 'test-runner', route: '/api/stats/visits', reason: 'scope_not_allowed' });
  });

  it('is refused (403) on deploy routes', () => {
    expect(run(deployRoute, serviceToken(), '/deploy/status').status).toBe(403);
  });

  it('is refused (401) when expired', () => {
    const token = serviceToken({ iat: now() - 120 }, { ttl: 60 });
    const r = run(testRunnerRoute, token);
    expect(r.status).toBe(401);
    expect(logs.some(l => l.obj.reason === 'expired')).toBe(true);
  });

  it('is refused (401) when signed with another secret', () => {
    const r = run(testRunnerRoute, serviceToken({}, { secret: 'some-other-secret-some-other-secret-1' }));
    expect(r.status).toBe(401);
  });

  it('is refused (403) without an expiry', () => {
    const r = run(testRunnerRoute, serviceToken({}, { ttl: null }));
    expect(r.status).toBe(403);
    expect(logs.some(l => l.obj.reason === 'no_expiry')).toBe(true);
  });

  it('is refused (403) when it lives longer than an hour', () => {
    const r = run(testRunnerRoute, serviceToken({}, { ttl: 3601 }));
    expect(r.status).toBe(403);
    expect(logs.some(l => l.obj.reason === 'lifetime_too_long')).toBe(true);
  });

  it('is refused (403) without an issued-at time (lifetime unknown)', () => {
    const r = run(testRunnerRoute, serviceToken({}, { ttl: 600, noTimestamp: true }));
    expect(r.status).toBe(403);
    expect(logs.some(l => l.obj.reason === 'lifetime_too_long')).toBe(true);
  });

  it('is refused (403) with the wrong role', () => {
    const r = run(testRunnerRoute, serviceToken({ role: 'admin' }));
    expect(r.status).toBe(403);
    expect(logs.some(l => l.obj.reason === 'wrong_role')).toBe(true);
  });

  it('a different scope is refused (403) on a test-runner route', () => {
    expect(run(testRunnerRoute, serviceToken({ service: 'deploy-webhook' })).status).toBe(403);
    expect(run(testRunnerRoute, serviceToken({ service: 'made-up' })).status).toBe(403);
  });

  it('is refused (403) on prod unless ALLOW_TEST_RUNNER_TOKENS=true', () => {
    process.env.DEPLOY_ENV = 'prod';
    const r = run(testRunnerRoute, serviceToken());
    expect(r.status).toBe(403);
    expect(r.body.error).toMatch(/not enabled/i);
    expect(logs.some(l => l.obj.reason === 'disabled_in_env')).toBe(true);

    process.env.ALLOW_TEST_RUNNER_TOKENS = 'true';
    expect(run(testRunnerRoute, serviceToken()).nextCalled).toBe(true);
  });

  it('is refused when DEPLOY_ENV is unset or unknown (fails closed)', () => {
    delete process.env.DEPLOY_ENV;
    expect(run(testRunnerRoute, serviceToken()).status).toBe(403);
    process.env.DEPLOY_ENV = 'staging';
    expect(run(testRunnerRoute, serviceToken()).status).toBe(403);
  });

  it('ALLOW_TEST_RUNNER_TOKENS=false turns it off on dev too', () => {
    process.env.ALLOW_TEST_RUNNER_TOKENS = 'false';
    expect(run(testRunnerRoute, serviceToken()).status).toBe(403);
  });

  it('is refused (401) when SERVICE_JWT_SECRET is unset', () => {
    delete process.env.SERVICE_JWT_SECRET;
    expect(run(testRunnerRoute, serviceToken()).status).toBe(401);
  });

  it('is refused (403) when SERVICE_JWT_SECRET equals JWT_SECRET', () => {
    process.env.SERVICE_JWT_SECRET = ADMIN_SECRET;
    // Verifies against JWT_SECRET, so the admin path sees service claims and refuses
    expect(run(testRunnerRoute, serviceToken({}, { secret: ADMIN_SECRET })).status).toBe(403);
  });
});

// ── deploy-webhook scope (unchanged behaviour, #275)

describe('deploy-webhook service token', () => {
  const deployToken = (claims = {}, o = {}) => serviceToken({ service: 'deploy-webhook', sub: 'service:deploy-webhook', ...claims }, { ttl: 365 * 86400, ...o });

  it('passes deploy routes with a long expiry, also on prod', () => {
    process.env.DEPLOY_ENV = 'prod';
    const r = run(deployRoute, deployToken(), '/deploy/status');
    expect(r.nextCalled).toBe(true);
    expect(r.req.user.sub).toBe('service:deploy-webhook');
  });

  it('is refused (403) on plain admin routes and test-runner routes', () => {
    expect(run(authenticate, deployToken()).status).toBe(403);
    expect(run(testRunnerRoute, deployToken()).status).toBe(403);
  });

  it('is refused (403) without an expiry', () => {
    expect(run(deployRoute, deployToken({}, { ttl: null })).status).toBe(403);
  });
});

// ── Secrets never reach the log

describe('logging', () => {
  it('never logs the token, its signature or the query string', () => {
    const tokens = [serviceToken(), serviceToken({ role: 'x' }), serviceToken({}, { ttl: null }), serviceToken({}, { secret: ADMIN_SECRET }), 'garbage.token.value'];
    for (const t of tokens) {
      run(authenticate, t);
      run(testRunnerRoute, t);
    }
    const text = allLogText();
    for (const t of tokens) {
      expect(text).not.toContain(t);
      expect(text).not.toContain(t.split('.').pop());
    }
    expect(text).not.toContain('secret-query');
    expect(text).not.toContain(SERVICE_SECRET);
  });
});


// ── #549: nothing behind the login, and no refusal, is cacheable
const adminToken = () => jwt.sign({ id: 1, email: 'a@example.com', username: 'admin' }, ADMIN_SECRET, { algorithm: 'HS256', expiresIn: 600 });
describe('Cache-Control', () => {
  it('a passing admin token gets no-store', () => {
    const r = run(authenticate, adminToken());
    expect(r.nextCalled).toBe(true);
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('a refusal (no token, bad token) gets no-store too', () => {
    expect(run(authenticate, undefined).headers['cache-control']).toBe('no-store');
    expect(run(authenticate, 'not-a-jwt').headers['cache-control']).toBe('no-store');
  });

  it('a service-allowing route gets no-store', () => {
    expect(run(testRunnerRoute, adminToken()).headers['cache-control']).toBe('no-store');
  });
});
