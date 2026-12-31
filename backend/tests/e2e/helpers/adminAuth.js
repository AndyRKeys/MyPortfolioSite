/**
 * Admin sign-in for Playwright specs (#535).
 *
 * Mints a short-lived admin JWT from JWT_SECRET and puts it in
 * localStorage.adminToken before any page script runs, so admin pages load
 * fully signed in with no passkey ceremony. A listed exception to #615's
 * scoped test-runner tokens (docs/SECURITY.md → Service tokens): the admin
 * pages call admin-only routes. The specs run inside the backend container,
 * whose own environment holds JWT_SECRET; never pass it with `-e` (#681).
 *
 * 5 minutes limits exposure if a token ever reached a log, and each test's
 * browser context mints its own, so a long run never sees one expire. The
 * token dies with the context: Playwright discards it after every test.
 */
import jwt from 'jsonwebtoken';

// { sub: 'admin-e2e' }, no userId, as in test-admin-e2e.js: audit rows then
// name it as the actor (#683).
export function mintAdminToken(secret = process.env.JWT_SECRET) {
  if (!secret) throw new Error('[admin-e2e] JWT_SECRET not set — cannot mint test token');
  return jwt.sign({ sub: 'admin-e2e' }, secret, { expiresIn: '5m' });
}

// Returns the token too, for the spec's own API calls (never print it).
export async function signInAdmin(context) {
  const token = mintAdminToken();
  await context.addInitScript((t) => {
    try { localStorage.setItem('adminToken', t); } catch { /* opaque origin: nothing to sign in */ }
  }, token);
  return token;
}
