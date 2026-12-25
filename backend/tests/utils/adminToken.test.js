/**
 * adminToken unit tests (#681): the one Bearer-header reader and the one
 * definition of "a valid admin token", shared by authenticate, resolveUser
 * and exemptIfTrusted. No DB or HTTP server.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { extractBearerToken, verifyAdminToken } from '../../utils/adminToken.js';

const ADMIN_SECRET   = 'unit-admin-secret-32-chars-minimum!!';
const SERVICE_SECRET = 'unit-service-secret-32-chars-minimum';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const algNone = (claims) => `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iat: Math.floor(Date.now() / 1000), ...claims })}.`;

beforeEach(() => { process.env.JWT_SECRET = ADMIN_SECRET; });
afterEach(() => { process.env.JWT_SECRET = 'test-secret-for-vitest'; });

describe('extractBearerToken', () => {
  const req = (authorization) => ({ headers: authorization === undefined ? {} : { authorization } });

  it('returns the token after "Bearer "', () => {
    expect(extractBearerToken(req('Bearer abc.def.ghi'))).toBe('abc.def.ghi');
  });

  it('returns null with no header or a non-Bearer scheme', () => {
    expect(extractBearerToken(req(undefined))).toBeNull();
    expect(extractBearerToken(req('Basic dXNlcjpwYXNz'))).toBeNull();
    expect(extractBearerToken(req('bearer abc'))).toBeNull();
    expect(extractBearerToken(req('Bearer'))).toBeNull();
    expect(extractBearerToken({})).toBeNull();
  });

  it('returns "" for "Bearer " with no token (refused later as invalid, as before)', () => {
    expect(extractBearerToken(req('Bearer '))).toBe('');
    expect(verifyAdminToken('')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('ignores a non-string header (e.g. repeated headers)', () => {
    expect(extractBearerToken(req(['Bearer a', 'Bearer b']))).toBeNull();
  });
});

describe('verifyAdminToken', () => {
  it('accepts an HS256 token signed with JWT_SECRET', () => {
    const r = verifyAdminToken(jwt.sign({ id: 1, email: 'a@b.c' }, ADMIN_SECRET, { algorithm: 'HS256', expiresIn: 60 }));
    expect(r.ok).toBe(true);
    expect(r.payload.id).toBe(1);
  });

  it('refuses an alg:none token', () => {
    expect(verifyAdminToken(algNone({ id: 1 }))).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses an HS512 token signed with JWT_SECRET', () => {
    const t = jwt.sign({ id: 1 }, ADMIN_SECRET, { algorithm: 'HS512', expiresIn: 60 });
    expect(verifyAdminToken(t)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses an expired token, saying so', () => {
    const t = jwt.sign({ id: 1 }, ADMIN_SECRET, { algorithm: 'HS256', expiresIn: -1 });
    expect(verifyAdminToken(t)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses a token signed with another secret (e.g. a service token)', () => {
    const t = jwt.sign({ role: 'service', service: 'test-runner' }, SERVICE_SECRET, { algorithm: 'HS256', expiresIn: 60 });
    expect(verifyAdminToken(t)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses service claims signed with JWT_SECRET, and names the scope', () => {
    const t = jwt.sign({ role: 'service', service: 'deploy-webhook' }, ADMIN_SECRET, { algorithm: 'HS256', expiresIn: 60 });
    const r = verifyAdminToken(t);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('service_claims_signed_with_admin_secret');
    expect(r.service).toBe('deploy-webhook');
    expect(r.payload).toBeUndefined();
  });

  it('refuses a missing token and a malformed one', () => {
    expect(verifyAdminToken(null)).toEqual({ ok: false, reason: 'invalid' });
    expect(verifyAdminToken('not.a.jwt')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses everything when JWT_SECRET is unset', () => {
    const t = jwt.sign({ id: 1 }, ADMIN_SECRET, { algorithm: 'HS256', expiresIn: 60 });
    delete process.env.JWT_SECRET;
    expect(verifyAdminToken(t)).toEqual({ ok: false, reason: 'invalid' });
  });
});
