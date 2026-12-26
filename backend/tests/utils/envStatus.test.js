/**
 * Settings row for the Stats page: which env vars the backend container has.
 * Names and set / not set only: never a value, a length or a prefix. Checks
 * the container's own environment, which is what the code actually reads
 * (#357: a var set in .env but not passed through by docker-compose.yml).
 */
import { describe, it, expect } from 'vitest';

import { envRow } from '../../utils/envStatus.js';
import { REQUIRED_ENV } from '../../utils/validateEnv.js';

const SECRETISH = 'sk-very-secret-value-123';
const required = Object.fromEntries(REQUIRED_ENV.map((k) => [k, `${k}-${SECRETISH}`]));
const outlook = { OUTLOOK_CLIENT_ID: SECRETISH, OUTLOOK_CLIENT_SECRET: SECRETISH, OUTLOOK_REFRESH_TOKEN: SECRETISH, OUTLOOK_EMAIL: 'a@b.c' };
const optional = { VAPID_PUBLIC_KEY: SECRETISH, VAPID_PRIVATE_KEY: SECRETISH, VAPID_SUBJECT: 'https://andykeys.me', ERROR_WEBHOOK_URL: SECRETISH, SECURITY_WEBHOOK_URL: SECRETISH, SERVICE_KEY: SECRETISH, SERVICE_JWT_SECRET: `other-${SECRETISH}`, ANTHROPIC_API_KEY: SECRETISH, GITHUB_TOKEN: SECRETISH, GITHUB_READ_TOKEN: SECRETISH, ALLOW_TEST_RUNNER_TOKENS: 'true', WORKSPACE_ROUTINE_SCHEDULE: '5 0 * * *', DEPLOY_REPORT_EMAIL: 'all' };
const full = (over = {}) => ({ ...required, ...outlook, ...optional, ...over });

describe('envRow', () => {
  it('everything set → ok, nothing listed', () => {
    expect(envRow(full())).toEqual({
      id: 'settings', label: 'Settings (env vars)', state: 'ok', reason: 'ok', lastRunAt: null,
      details: { missing: [], partial: [], optionalUnset: [], email: 'outlook', serviceSecretReused: false },
    });
  });

  it('never puts a value, or any part of one, in the row', () => {
    for (const e of [full(), full({ OUTLOOK_EMAIL: '' }), full({ SERVICE_JWT_SECRET: required.JWT_SECRET })]) {
      const text = JSON.stringify(envRow(e));
      expect(text).not.toContain('secret-value');
      expect(text).not.toContain('a@b.c');
    }
  });

  it('a required var missing → fail required-missing, naming it', () => {
    const r = envRow(full({ SITE_HOST: undefined }));
    expect(r).toMatchObject({ state: 'fail', reason: 'required-missing' });
    expect(r.details.missing).toEqual(['SITE_HOST']);
  });

  it('empty or blank counts as unset', () => {
    expect(envRow(full({ SITE_HOST: '' })).details.missing).toEqual(['SITE_HOST']);
    expect(envRow(full({ GITHUB_TOKEN: '   ' })).details.optionalUnset).toEqual(['GITHUB_TOKEN']);
  });

  it('SMTP login instead of Outlook → ok, email smtp', () => {
    const e = full({ OUTLOOK_CLIENT_ID: '', OUTLOOK_CLIENT_SECRET: '', OUTLOOK_REFRESH_TOKEN: '', OUTLOOK_EMAIL: '', SMTP_HOST: 'smtp.x', SMTP_USER: 'u', SMTP_PASS: 'p' });
    expect(envRow(e)).toMatchObject({ state: 'ok', details: { email: 'smtp', partial: [] } });
  });

  it('no way to send email → fail email-not-set (login links cannot be sent)', () => {
    const e = full({ OUTLOOK_CLIENT_ID: '', OUTLOOK_CLIENT_SECRET: '', OUTLOOK_REFRESH_TOKEN: '', OUTLOOK_EMAIL: '' });
    expect(envRow(e)).toMatchObject({ state: 'fail', reason: 'email-not-set', details: { email: null } });
  });

  it('Outlook half set → fail partial, naming the missing ones (even when SMTP works)', () => {
    const r = envRow(full({ OUTLOOK_REFRESH_TOKEN: '', SMTP_HOST: 'smtp.x', SMTP_USER: 'u', SMTP_PASS: 'p' }));
    expect(r).toMatchObject({ state: 'fail', reason: 'partial', details: { email: 'smtp' } });
    expect(r.details.partial).toEqual(['OUTLOOK_REFRESH_TOKEN']);
  });

  it('SMTP user without a password → partial', () => {
    expect(envRow(full({ SMTP_USER: 'u' })).details.partial).toEqual(['SMTP_PASS']);
  });

  it('SERVICE_JWT_SECRET the same as JWT_SECRET → fail service-secret-reused (the service path is off)', () => {
    const r = envRow(full({ SERVICE_JWT_SECRET: required.JWT_SECRET }));
    expect(r).toMatchObject({ state: 'fail', reason: 'service-secret-reused', details: { serviceSecretReused: true } });
  });

  it('optional ones unset → still ok, listed by name in a fixed order', () => {
    const r = envRow(full({ GITHUB_TOKEN: undefined, ERROR_WEBHOOK_URL: '', SECURITY_WEBHOOK_URL: undefined, ANTHROPIC_API_KEY: undefined, GITHUB_READ_TOKEN: '', ALLOW_TEST_RUNNER_TOKENS: undefined, DEPLOY_REPORT_EMAIL: undefined }));
    expect(r.state).toBe('ok');
    expect(r.details.optionalUnset).toEqual(['ERROR_WEBHOOK_URL', 'SECURITY_WEBHOOK_URL', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GITHUB_READ_TOKEN', 'ALLOW_TEST_RUNNER_TOKENS', 'DEPLOY_REPORT_EMAIL']);
  });

  it('WORKSPACE_ROUTINE_SCHEDULE unset is listed as optional, never a failure (#552: it then runs at 00:05)', () => {
    const r = envRow(full({ WORKSPACE_ROUTINE_SCHEDULE: undefined }));
    expect(r.state).toBe('ok');
    expect(r.details.optionalUnset).toEqual(['WORKSPACE_ROUTINE_SCHEDULE']);
  });

  it('required missing outranks the other reasons', () => {
    expect(envRow(full({ PORT: '', OUTLOOK_EMAIL: '' })).reason).toBe('required-missing');
  });

  it('never lists a var outside its fixed lists', () => {
    const r = envRow(full({ SOME_OTHER_SECRET: SECRETISH }));
    expect(JSON.stringify(r)).not.toContain('SOME_OTHER_SECRET');
  });

  // #549: push keys are optional, but a half-set group can't sign anything
  it('VAPID keys unset are listed as optional; half set → partial, naming the missing ones', () => {
    const unset = envRow(full({ VAPID_PUBLIC_KEY: undefined, VAPID_PRIVATE_KEY: '', VAPID_SUBJECT: undefined }));
    expect(unset.state).toBe('ok');
    expect(unset.details.optionalUnset).toEqual(['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']);
    const half = envRow(full({ VAPID_PRIVATE_KEY: undefined, VAPID_SUBJECT: '' }));
    expect(half).toMatchObject({ state: 'fail', reason: 'partial' });
    expect(half.details.partial).toEqual(['VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']);
  });
});
