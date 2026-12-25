/**
 * Shared service-token helpers (#615): the one place scripts mint a
 * test-runner token, and the one place that decides whether test-runner
 * tokens are accepted in this environment.
 */
import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  SERVICE_SCOPES, TEST_RUNNER_MAX_TTL_SEC,
  serviceSecretProblem, testRunnerEnabled, mintTestRunnerToken,
} from '../../utils/serviceToken.js';

const env = (o = {}) => ({ JWT_SECRET: 'a'.repeat(32), SERVICE_JWT_SECRET: 'b'.repeat(32), DEPLOY_ENV: 'dev', ...o });

describe('serviceSecretProblem', () => {
  it('is null when the service secret is set and differs', () => {
    expect(serviceSecretProblem(env())).toBeNull();
  });
  it('names the problem when unset, blank or equal to JWT_SECRET', () => {
    expect(serviceSecretProblem(env({ SERVICE_JWT_SECRET: undefined }))).toBe('missing');
    expect(serviceSecretProblem(env({ SERVICE_JWT_SECRET: '  ' }))).toBe('missing');
    expect(serviceSecretProblem(env({ SERVICE_JWT_SECRET: 'a'.repeat(32) }))).toBe('same-as-jwt-secret');
  });
});

describe('testRunnerEnabled', () => {
  it('is on for dev by default, off for prod and anything else', () => {
    expect(testRunnerEnabled(env())).toBe(true);
    expect(testRunnerEnabled(env({ DEPLOY_ENV: 'prod' }))).toBe(false);
    expect(testRunnerEnabled(env({ DEPLOY_ENV: undefined }))).toBe(false);
    expect(testRunnerEnabled(env({ DEPLOY_ENV: 'local' }))).toBe(false);
  });
  it('ALLOW_TEST_RUNNER_TOKENS=true / false overrides either way; other values are ignored', () => {
    expect(testRunnerEnabled(env({ DEPLOY_ENV: 'prod', ALLOW_TEST_RUNNER_TOKENS: 'true' }))).toBe(true);
    expect(testRunnerEnabled(env({ ALLOW_TEST_RUNNER_TOKENS: 'false' }))).toBe(false);
    expect(testRunnerEnabled(env({ DEPLOY_ENV: 'prod', ALLOW_TEST_RUNNER_TOKENS: 'yes' }))).toBe(false);
  });
});

describe('mintTestRunnerToken', () => {
  it('signs a short-lived test-runner token with SERVICE_JWT_SECRET (never JWT_SECRET)', () => {
    const e = env();
    const token = mintTestRunnerToken({ env: e });
    const claims = jwt.verify(token, e.SERVICE_JWT_SECRET, { algorithms: ['HS256'] });
    expect(claims).toMatchObject({ role: 'service', service: SERVICE_SCOPES.TEST_RUNNER, sub: 'service:test-runner' });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(TEST_RUNNER_MAX_TTL_SEC);
    expect(() => jwt.verify(token, e.JWT_SECRET)).toThrow();
  });
  it('refuses a lifetime over the cap', () => {
    expect(() => mintTestRunnerToken({ env: env(), ttlSec: TEST_RUNNER_MAX_TTL_SEC + 1 })).toThrow(/lifetime/);
  });
  it('refuses to mint when the service secret is missing or reused', () => {
    expect(() => mintTestRunnerToken({ env: env({ SERVICE_JWT_SECRET: '' }) })).toThrow(/missing/);
    expect(() => mintTestRunnerToken({ env: env({ SERVICE_JWT_SECRET: 'a'.repeat(32) }) })).toThrow(/same-as-jwt-secret/);
  });
});
