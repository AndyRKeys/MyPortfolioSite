/**
 * VAPID settings for push notifications (#549): all three set and well
 * formed, or push is off. Results never carry a key value.
 */
import { describe, it, expect } from 'vitest';
import { generateVAPIDKeys } from 'web-push';
import { checkVapidEnv, VAPID_ENV } from '../../utils/vapidConfig.js';

const keys = generateVAPIDKeys();
const good = { VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: 'https://andykeys.me' };
const b64url = (buf) => Buffer.from(buf).toString('base64url');

describe('checkVapidEnv', () => {
  it('lists the three names', () => {
    expect(VAPID_ENV).toEqual(['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']);
  });

  it('all three set and valid → ok, with trimmed values', () => {
    const r = checkVapidEnv({ ...good, VAPID_SUBJECT: '  https://andykeys.me  ', VAPID_PRIVATE_KEY: ` ${keys.privateKey}\n` });
    expect(r).toEqual({ ok: true, publicKey: keys.publicKey, privateKey: keys.privateKey, subject: 'https://andykeys.me' });
  });

  it('none set → unset', () => {
    expect(checkVapidEnv({})).toEqual({ ok: false, reason: 'unset' });
    expect(checkVapidEnv({ VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '  ', VAPID_SUBJECT: undefined })).toEqual({ ok: false, reason: 'unset' });
  });

  it('one or two set → partial, naming the missing ones', () => {
    expect(checkVapidEnv({ VAPID_PUBLIC_KEY: keys.publicKey }))
      .toEqual({ ok: false, reason: 'partial', missing: ['VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'] });
  });

  it('a public key that is not an uncompressed P-256 point → invalid-public-key', () => {
    const raw = Buffer.from(keys.publicKey, 'base64url');
    expect(checkVapidEnv({ ...good, VAPID_PUBLIC_KEY: b64url(raw.subarray(0, 64)) }).reason).toBe('invalid-public-key');
    const wrongPrefix = Buffer.from(raw); wrongPrefix[0] = 0x02;
    expect(checkVapidEnv({ ...good, VAPID_PUBLIC_KEY: b64url(wrongPrefix) }).reason).toBe('invalid-public-key');
  });

  it('a private key that is not 32 bytes → invalid-private-key', () => {
    expect(checkVapidEnv({ ...good, VAPID_PRIVATE_KEY: b64url(Buffer.alloc(31, 1)) }).reason).toBe('invalid-private-key');
    expect(checkVapidEnv({ ...good, VAPID_PRIVATE_KEY: 'not base64!' }).reason).toBe('invalid-private-key');
  });

  it('a subject that is neither https: nor mailto: with an address → invalid-subject', () => {
    for (const s of ['http://x', 'mailto:nobody', 'owner@example.com']) {
      expect(checkVapidEnv({ ...good, VAPID_SUBJECT: s }).reason).toBe('invalid-subject');
    }
  });

  it('accepts mailto: and https: subjects', () => {
    expect(checkVapidEnv({ ...good, VAPID_SUBJECT: 'mailto:a@b.c' }).ok).toBe(true);
    expect(checkVapidEnv({ ...good, VAPID_SUBJECT: 'https://andykeys.me' }).ok).toBe(true);
  });

  it('error results never carry a key value', () => {
    const results = [
      checkVapidEnv({ VAPID_PUBLIC_KEY: keys.publicKey }),
      checkVapidEnv({ ...good, VAPID_SUBJECT: 'http://x' }),
      checkVapidEnv({ ...good, VAPID_PRIVATE_KEY: 'not base64!' }),
      checkVapidEnv({ ...good, VAPID_PUBLIC_KEY: 'x' }),
    ];
    for (const r of results) {
      const text = JSON.stringify(r);
      expect(text).not.toContain(keys.publicKey);
      expect(text).not.toContain(keys.privateKey);
    }
  });
});

// Deploy-time Vitest runs inside the real backend container (#270): the setup
// file must hide the site's keys, so no test can sign a real push (#549)
describe('test isolation', () => {
  it('the site VAPID keys are not visible to tests', () => {
    for (const k of VAPID_ENV) expect(process.env[k]).toBeUndefined();
  });
});
