/**
 * The admin token the Playwright admin specs sign in with (#535).
 */
import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import { mintAdminToken, signInAdmin } from '../e2e/helpers/adminAuth.js';

describe('mintAdminToken', () => {
  it('signs { sub: admin-e2e } for 5 minutes with the given secret', () => {
    const t = mintAdminToken('s');
    const claims = jwt.verify(t, 's');
    expect(claims.sub).toBe('admin-e2e');
    expect(claims.userId).toBeUndefined();
    expect(claims.exp - claims.iat).toBe(300);
  });

  it('defaults to JWT_SECRET', () => {
    expect(jwt.verify(mintAdminToken(), process.env.JWT_SECRET).sub).toBe('admin-e2e');
  });

  it.each(['', undefined])('refuses a missing secret (%s)', (secret) => {
    const saved = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    try {
      expect(() => mintAdminToken(secret)).toThrow(/^\[admin-e2e\] JWT_SECRET not set/);
    } finally {
      process.env.JWT_SECRET = saved;
    }
  });
});

describe('signInAdmin', () => {
  it('adds an init script that stores a fresh token, and returns it', async () => {
    const calls = [];
    const token = await signInAdmin({ addInitScript: async (fn, arg) => calls.push({ fn, arg }) });
    expect(calls).toHaveLength(1);
    expect(calls[0].arg).toBe(token);
    expect(jwt.verify(token, process.env.JWT_SECRET).sub).toBe('admin-e2e');
    const store = {};
    globalThis.localStorage = { setItem: (k, v) => { store[k] = v; } };
    try { calls[0].fn(calls[0].arg); } finally { delete globalThis.localStorage; }
    expect(store.adminToken).toBe(token);
  });
});
