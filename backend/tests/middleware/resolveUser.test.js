/**
 * resolveUser middleware unit tests.
 * No DB or HTTP server required — tests the middleware function directly.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';

const logs = vi.hoisted(() => []);
vi.mock('../../utils/logger.js', () => {
  const rec = (level) => (obj, msg) => logs.push({ level, obj, msg });
  return { logger: { info: rec('info'), warn: rec('warn'), debug: rec('debug'), error: rec('error') } };
});
import { resolveUser } from '../../middleware/resolveUser.js';

const JWT_SECRET = 'test-secret-test-secret-test-secret-32';

function makeReq(authHeader) {
  return { headers: { authorization: authHeader } };
}

function run(req) {
  let nextCalled = false;
  const res = {};
  resolveUser(req, res, () => { nextCalled = true; });
  return { nextCalled };
}

beforeEach(() => {
  logs.length = 0;
  process.env.JWT_SECRET = JWT_SECRET;
});

afterEach(() => {
  delete process.env.JWT_SECRET;
});

describe('resolveUser', () => {
  it('always calls next()', () => {
    const req = makeReq(undefined);
    const { nextCalled } = run(req);
    expect(nextCalled).toBe(true);
  });

  it('does not set req.user when no Authorization header', () => {
    const req = makeReq(undefined);
    run(req);
    expect(req.user).toBeUndefined();
  });

  it('does not set req.user when header is not Bearer', () => {
    const req = makeReq('Basic dXNlcjpwYXNz');
    run(req);
    expect(req.user).toBeUndefined();
  });

  it('sets req.user when a valid JWT is provided', () => {
    const token = jwt.sign({ userId: 1 }, JWT_SECRET);
    const req = makeReq(`Bearer ${token}`);
    run(req);
    expect(req.user).toBeDefined();
    expect(req.user.userId).toBe(1);
  });

  it('does not set req.user and still calls next() when JWT is expired', () => {
    const token = jwt.sign({ userId: 1 }, JWT_SECRET, { expiresIn: -1 });
    const req = makeReq(`Bearer ${token}`);
    const { nextCalled } = run(req);
    expect(req.user).toBeUndefined();
    expect(nextCalled).toBe(true);
  });

  it('does not set req.user and still calls next() when JWT has wrong secret', () => {
    const token = jwt.sign({ userId: 1 }, 'wrong-secret');
    const req = makeReq(`Bearer ${token}`);
    const { nextCalled } = run(req);
    expect(req.user).toBeUndefined();
    expect(nextCalled).toBe(true);
  });

  // #681: only what authenticate accepts as an admin token sets req.user
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

  it('does not set req.user for an alg:none token', () => {
    const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ userId: 1 })}.`;
    const req = makeReq(`Bearer ${token}`);
    const { nextCalled } = run(req);
    expect(req.user).toBeUndefined();
    expect(nextCalled).toBe(true);
  });

  it('does not set req.user for an HS512 token signed with JWT_SECRET', () => {
    const token = jwt.sign({ userId: 1 }, JWT_SECRET, { algorithm: 'HS512' });
    const req = makeReq(`Bearer ${token}`);
    const { nextCalled } = run(req);
    expect(req.user).toBeUndefined();
    expect(nextCalled).toBe(true);
  });

  it('does not set req.user for service claims signed with JWT_SECRET', () => {
    const token = jwt.sign({ role: 'service', service: 'test-runner', sub: 'service:test-runner' }, JWT_SECRET, { expiresIn: 60 });
    const req = makeReq(`Bearer ${token}`);
    const { nextCalled } = run(req);
    expect(req.user).toBeUndefined();
    expect(nextCalled).toBe(true);
  });

  it('logs a refused service-claims token at debug with the reason, never the token', () => {
    const token = jwt.sign({ role: 'service', service: 'test-runner' }, JWT_SECRET, { expiresIn: 60 });
    run(makeReq(`Bearer ${token}`));
    expect(logs).toHaveLength(1);
    expect(logs[0].level).toBe('debug');
    expect(logs[0].msg).toBe('[auth/resolveUser] bearer token not used — reason=service_claims_signed_with_admin_secret');
    expect(JSON.stringify(logs)).not.toContain(token.split('.').pop());
  });

  it('does not set req.user and still calls next() for a malformed token', () => {
    const req = makeReq('Bearer not.a.jwt');
    const { nextCalled } = run(req);
    expect(req.user).toBeUndefined();
    expect(nextCalled).toBe(true);
  });
});
