#!/usr/bin/env node
/**
 * Mints a short-lived test-runner service token (#615) for the regression
 * suite. Runs inside the backend container, so SERVICE_JWT_SECRET never
 * leaves it; JWT_SECRET is only compared, never used to sign.
 *
 *   docker compose exec -T backend node scripts/mint-test-token.js
 *
 * stdout, two lines:
 *   enabled=true|false   whether this backend accepts test-runner tokens
 *                        (off on prod unless ALLOW_TEST_RUNNER_TOKENS=true)
 *   <token>              always minted, so a caller can check it is refused
 * Exit 2, with the reason on stderr, when no token can be minted
 * (SERVICE_JWT_SECRET missing or equal to JWT_SECRET).
 */
import { mintTestRunnerToken, testRunnerEnabled, TEST_RUNNER_DEFAULT_TTL_SEC } from '../utils/serviceToken.js';

try {
  const token = mintTestRunnerToken();
  process.stdout.write(`enabled=${testRunnerEnabled()}\n${token}\n`);
  process.stderr.write(`[mint-test-token] minted scope=test-runner ttl=${TEST_RUNNER_DEFAULT_TTL_SEC}s enabled=${testRunnerEnabled()}\n`);
} catch (err) {
  process.stderr.write(`[mint-test-token] FAILED — ${err.message}\n`);
  process.exit(2);
}
