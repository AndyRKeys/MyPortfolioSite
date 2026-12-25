/**
 * Which routes accept which service token (#615).
 *
 * test-runner (the regression suite's token) may manage blog posts and
 * travel memories. Every other protected route — deploys, stats, auth and
 * passkeys, CV, uploads, the activity log, AI Blog, AI Lab, Workspace,
 * debug and sample data — refuses it with 403, as it refuses any other
 * service token. Admin JWTs are unaffected.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));

import { createApp } from '../../app.js';

const app = createApp();
const SERVICE_SECRET = 'route-service-secret-32-chars-minimum';

const testRunner = (o = {}) => jwt.sign(
  { role: 'service', service: 'test-runner', sub: 'service:test-runner', ...o },
  SERVICE_SECRET, { algorithm: 'HS256', expiresIn: 600 },
);
const deployWebhook = () => jwt.sign(
  { role: 'service', service: 'deploy-webhook', sub: 'service:deploy-webhook' },
  SERVICE_SECRET, { algorithm: 'HS256', expiresIn: '1d' },
);
const admin = () => jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });

beforeEach(() => {
  process.env.SERVICE_JWT_SECRET = SERVICE_SECRET;
  process.env.DEPLOY_ENV = 'dev';
  delete process.env.ALLOW_TEST_RUNNER_TOKENS;
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql) => {
    if (/^\s*DELETE FROM posts/.test(sql)) return { rows: [{ id: 'p1', title: 'Scripted post' }] };
    return { rows: [] };
  });
});

afterEach(() => {
  delete process.env.SERVICE_JWT_SECRET;
  delete process.env.DEPLOY_ENV;
  delete process.env.ALLOW_TEST_RUNNER_TOKENS;
});

const call = (method, path, token, body) => {
  let r = request(app)[method](path);
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  return body ? r.send(body) : r;
};

// ── Routes that accept test-runner

describe('test-runner token — allowed routes', () => {
  const allowed = [
    ['get',    '/posts/all',             200],
    ['get',    '/posts/admin/p1',        404],  // reached the handler: no such post in the mock
    ['post',   '/posts',                 400, { body_markdown: 'no title' }],
    ['put',    '/posts/p1',              400, { title: '' }],
    ['delete', '/posts/p1',              200],
    ['get',    '/travel/all',            200],
    ['get',    '/travel/admin/t1',       404],
    ['post',   '/travel',                400, { body_markdown: 'no title' }],
    ['put',    '/travel/t1',             400, { title: '' }],
    ['delete', '/travel/t1',             200],
  ];
  for (const [method, path, expected, body] of allowed) {
    it(`${method.toUpperCase()} ${path} gets past auth (${expected})`, async () => {
      const res = await call(method, path, testRunner(), body);
      expect(res.status).toBe(expected);
    });
  }

  it('the same routes refuse a request with no token (401)', async () => {
    for (const [method, path, , body] of allowed) {
      const res = await call(method, path, null, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('records the activity log row as service:test-runner, with no user id', async () => {
    const res = await call('delete', '/posts/p1', testRunner({ userId: 'b3c1d2e4-0000-4000-8000-000000000001' }));
    expect(res.status).toBe(200);
    const insert = mockQuery.mock.calls.find(([sql]) => /INSERT INTO audit_log/.test(sql));
    expect(insert).toBeTruthy();
    const [, [userId, action, , , detail]] = insert;
    expect(userId).toBeNull();
    expect(action).toBe('post.delete');
    expect(JSON.parse(detail).actor).toBe('service:test-runner');
  });

  it('is refused (403) on prod unless ALLOW_TEST_RUNNER_TOKENS=true', async () => {
    process.env.DEPLOY_ENV = 'prod';
    const off = await call('get', '/posts/all', testRunner());
    expect(off.status).toBe(403);
    expect(off.body.error).toMatch(/not enabled/i);
    process.env.ALLOW_TEST_RUNNER_TOKENS = 'true';
    expect((await call('get', '/posts/all', testRunner())).status).toBe(200);
  });

  it('an admin JWT still passes, on prod too', async () => {
    process.env.DEPLOY_ENV = 'prod';
    expect((await call('get', '/posts/all', admin())).status).toBe(200);
    expect((await call('get', '/travel/all', admin())).status).toBe(200);
  });

  it('a deploy-webhook token is refused (403)', async () => {
    expect((await call('get', '/posts/all', deployWebhook())).status).toBe(403);
    expect((await call('post', '/travel', deployWebhook(), { body_markdown: 'x' })).status).toBe(403);
  });
});

// ── Routes that refuse test-runner

describe('test-runner token — admin-only routes refuse it with 403', () => {
  const refused = [
    ['get',    '/deploy/status'],
    ['get',    '/deploy/history'],
    ['post',   '/deploy/fetch'],
    ['post',   '/deploy/rollback'],
    ['get',    '/stats/visits'],
    ['get',    '/stats/system'],
    ['get',    '/auth/me'],
    ['get',    '/auth/passkeys'],
    ['delete', '/auth/passkeys/x'],
    ['post',   '/auth/passkey/register/start'],
    ['get',    '/cv/history'],
    ['delete', '/cv/1'],
    ['post',   '/upload'],
    ['get',    '/upload/status'],
    ['get',    '/audit'],
    ['get',    '/ai-blog/all'],
    ['post',   '/ai-blog/generate'],
    ['get',    '/ai-lab/status'],
    ['post',   '/ai-lab/wake'],
    ['get',    '/workspace/summary'],
    ['get',    '/workspace/tasks'],
    ['get',    '/workspace/notes'],
    ['get',    '/workspace/tags'],
    ['get',    '/debug/errors'],
    ['get',    '/dev/seed'],
    ['delete', '/dev/seed'],
    ['post',   '/travel/t1/photos/bulk'],
    ['post',   '/travel/import'],
    ['delete', '/travel/t1/media/m1'],
  ];
  for (const [method, path] of refused) {
    it(`${method.toUpperCase()} ${path} → 403`, async () => {
      const res = await call(method, path, testRunner());
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/scope/i);
    });
  }

  it('nothing reached the database except the rate limiter and no audit row was written', async () => {
    for (const [method, path] of refused) await call(method, path, testRunner());
    expect(mockQuery.mock.calls.some(([sql]) => /audit_log|INSERT INTO posts|DELETE FROM (posts|cvs|passkeys)/.test(sql))).toBe(false);
  });
});

// ── deploy-webhook unchanged

describe('deploy-webhook token — deploy routes only', () => {
  it('still passes GET /deploy/status', async () => {
    expect((await call('get', '/deploy/status', deployWebhook())).status).not.toBe(401);
    expect((await call('get', '/deploy/status', deployWebhook())).status).not.toBe(403);
  });
  it('is refused (403) on stats and auth routes', async () => {
    expect((await call('get', '/stats/visits', deployWebhook())).status).toBe(403);
    expect((await call('get', '/auth/me', deployWebhook())).status).toBe(403);
  });
});
