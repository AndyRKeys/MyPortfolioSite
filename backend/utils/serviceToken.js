import jwt from 'jsonwebtoken';

// ── Scoped service tokens (#275, #615)
// Service JWTs are signed with SERVICE_JWT_SECRET, never JWT_SECRET, and carry
// role:'service' plus one scope in `service`. Each protected route lists the
// scopes it accepts (middleware/authenticate.js); every other route refuses
// them. Scopes and the routes that accept them are listed in docs/SECURITY.md.
export const SERVICE_SCOPES = Object.freeze({
  DEPLOY_WEBHOOK: 'deploy-webhook',
  TEST_RUNNER:    'test-runner',
});

// test-runner tokens are minted per run inside the backend container, so a
// long-lived one can only mean it was made some other way: refuse it.
export const TEST_RUNNER_MAX_TTL_SEC = 3600;
export const TEST_RUNNER_DEFAULT_TTL_SEC = 1800;

const isBlank = (v) => v === undefined || v === null || String(v).trim() === '';

// Why service tokens can't be used at all, or null. Equal secrets would let a
// service token pass as an admin one (and back), so they disable the path.
export function serviceSecretProblem(env = process.env) {
  if (isBlank(env.SERVICE_JWT_SECRET)) return 'missing';
  if (env.SERVICE_JWT_SECRET === env.JWT_SECRET) return 'same-as-jwt-secret';
  return null;
}

// On by default only on the dev site. ALLOW_TEST_RUNNER_TOKENS=true turns them
// on anywhere (e.g. prod), =false turns them off anywhere; any other value is
// ignored. Unknown or unset DEPLOY_ENV fails closed.
export function testRunnerEnabled(env = process.env) {
  const flag = String(env.ALLOW_TEST_RUNNER_TOKENS ?? '').trim().toLowerCase();
  if (flag === 'true')  return true;
  if (flag === 'false') return false;
  return env.DEPLOY_ENV === 'dev';
}

// The one place scripts mint a test-runner token (backend/scripts/mint-test-token.js).
export function mintTestRunnerToken({ env = process.env, ttlSec = TEST_RUNNER_DEFAULT_TTL_SEC } = {}) {
  const problem = serviceSecretProblem(env);
  if (problem) throw new Error(`SERVICE_JWT_SECRET is ${problem}: cannot mint a test-runner token`);
  if (!Number.isInteger(ttlSec) || ttlSec <= 0 || ttlSec > TEST_RUNNER_MAX_TTL_SEC) {
    throw new Error(`test-runner token lifetime must be 1–${TEST_RUNNER_MAX_TTL_SEC}s, got ${ttlSec}`);
  }
  const scope = SERVICE_SCOPES.TEST_RUNNER;
  return jwt.sign(
    { role: 'service', service: scope, sub: `service:${scope}` },
    env.SERVICE_JWT_SECRET,
    { algorithm: 'HS256', expiresIn: ttlSec },
  );
}
