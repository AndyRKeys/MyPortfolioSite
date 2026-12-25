/**
 * exemptIfTrusted / exemptIfServiceAccount unit tests (#681).
 * exemptIfTrusted is the `skip` of the posts/travel/etc. rate limiters: only
 * the X-Service-Key or what `authenticate` accepts as an admin token may skip
 * them. A forged, wrong-algorithm, expired or service-claims token must not.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';

const logs = vi.hoisted(() => []);
vi.mock('../../utils/logger.js', () => {
  const rec = (level) => (obj, msg) => logs.push({ level, obj, msg });
  return { logger: { info: rec('info'), warn: rec('warn'), debug: rec('debug'), error: rec('error') } };
});

import { exemptIfTrusted, exemptIfServiceAccount } from '../../utils/serviceKey.js';

const ADMIN_SECRET   = 'unit-admin-secret-32-chars-minimum!!';
const SERVICE_SECRET = 'unit-service-secret-32-chars-minimum';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const algNone = (claims) => `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`;
const bearer = (t) => ({ headers: { authorization: `Bearer ${t}` } });

beforeEach(() => {
  logs.length = 0;
  process.env.JWT_SECRET = ADMIN_SECRET;
  process.env.SERVICE_JWT_SECRET = SERVICE_SECRET;
  delete process.env.SERVICE_KEY;
});
afterEach(() => {
  process.env.JWT_SECRET = 'test-secret-for-vitest';
  delete process.env.SERVICE_JWT_SECRET;
  delete process.env.SERVICE_KEY;
});

describe('exemptIfTrusted', () => {
  it('exempts an HS256 admin token signed with JWT_SECRET', () => {
    expect(exemptIfTrusted(bearer(jwt.sign({ id: 1 }, ADMIN_SECRET, { algorithm: 'HS256', expiresIn: 60 })))).toBe(true);
  });

  it('does not exempt an alg:none token', () => {
    expect(exemptIfTrusted(bearer(algNone({ id: 1 })))).toBe(false);
  });

  it('does not exempt an HS512 token signed with JWT_SECRET', () => {
    expect(exemptIfTrusted(bearer(jwt.sign({ id: 1 }, ADMIN_SECRET, { algorithm: 'HS512', expiresIn: 60 })))).toBe(false);
  });

  it('does not exempt an expired admin token', () => {
    expect(exemptIfTrusted(bearer(jwt.sign({ id: 1 }, ADMIN_SECRET, { algorithm: 'HS256', expiresIn: -1 })))).toBe(false);
  });

  it('does not exempt service claims signed with JWT_SECRET', () => {
    const t = jwt.sign({ role: 'service', service: 'test-runner', sub: 'service:test-runner' }, ADMIN_SECRET, { algorithm: 'HS256', expiresIn: 60 });
    expect(exemptIfTrusted(bearer(t))).toBe(false);
  });

  it('does not exempt a real service token (SERVICE_JWT_SECRET)', () => {
    const t = jwt.sign({ role: 'service', service: 'test-runner', sub: 'service:test-runner' }, SERVICE_SECRET, { algorithm: 'HS256', expiresIn: 60 });
    expect(exemptIfTrusted(bearer(t))).toBe(false);
  });

  it('does not exempt no header, a non-Bearer header or a malformed token', () => {
    expect(exemptIfTrusted({ headers: {} })).toBe(false);
    expect(exemptIfTrusted({ headers: { authorization: 'Basic dXNlcjpwYXNz' } })).toBe(false);
    expect(exemptIfTrusted(bearer('not.a.jwt'))).toBe(false);
  });

  it('exempts a matching X-Service-Key, and fails closed when SERVICE_KEY is unset', () => {
    expect(exemptIfTrusted({ headers: { 'x-service-key': 'k' } })).toBe(false);
    process.env.SERVICE_KEY = 'k';
    expect(exemptIfTrusted({ headers: { 'x-service-key': 'k' } })).toBe(true);
    expect(exemptIfServiceAccount({ headers: { 'x-service-key': 'nope' } })).toBe(false);
  });

  it('logs why at debug, with the [auth/rate-limit] prefix, never the token', () => {
    const t = jwt.sign({ id: 1 }, ADMIN_SECRET, { algorithm: 'HS512', expiresIn: 60 });
    exemptIfTrusted(bearer(t));
    expect(logs).toHaveLength(1);
    expect(logs[0].level).toBe('debug');
    expect(logs[0].msg).toBe('[auth/rate-limit] no rate-limit exemption for bearer token — reason=invalid');
    expect(JSON.stringify(logs)).not.toContain(t.split('.').pop());
  });
});
