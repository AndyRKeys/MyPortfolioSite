/**
 * Vitest setup — keep tests away from real external services.
 *
 * Deploy-time tests run INSIDE the deployed backend container (#270), whose
 * environment is the real .env. Without this, a test that reaches
 * sendMagicLink() saw real OUTLOOK_* credentials, took the Microsoft Graph
 * path and sent a real email from the prod mailbox (prod deploy of #575 —
 * the test then failed because the mocked SMTP transport was never called).
 *
 * Runs before every test file (vitest.config.js → setupFiles), so tests that
 * need a transport set their own fake SMTP_* values afterwards.
 */
import { afterAll } from 'vitest';

// ── Outbound-messaging credentials: never use the real ones in tests.
// SECURITY_WEBHOOK_URL (#684): a deploy-time run must never post a real login alert.
// VAPID_* (#549): nor sign a real push with the site's key; tests set fake keys.
const STRIP = /^(OUTLOOK_|SMTP_|VAPID_)|^(ERROR|SECURITY)_WEBHOOK_URL$/;
for (const key of Object.keys(process.env)) {
  if (STRIP.test(key)) delete process.env[key];
}

// ── Real network calls: fail loudly. Tests that need fetch stub it
// (vi.stubGlobal('fetch', …) or global.fetch = …); vi.unstubAllGlobals()
// restores this guard, not the real fetch.
// Loopback (127.0.0.1) is let through: it can't reach an outside service, and
// the fake push service (tests/helpers/fakePushService.js, #549) listens there.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  let host = null;
  try { host = new URL(url).hostname; } catch { /* not a URL: blocked below */ }
  if (host === '127.0.0.1') return realFetch(input, init);
  throw new Error(`[test] real network call blocked: ${url} — stub fetch in this test`);
};
afterAll(() => { globalThis.fetch = realFetch; });
