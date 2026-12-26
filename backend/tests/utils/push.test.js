/**
 * Push sender helpers (#549): which push services we send to, what a valid
 * subscription looks like, and the payload rules. The sender itself runs on
 * real PostgreSQL against a fake push service in tests/db/push.db.test.js.
 */
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  isAllowedPushHost, validateSubscription, endpointHost, endpointHash, buildPayload,
} from '../../utils/push.js';

const p256dh = (() => { const e = crypto.createECDH('prime256v1'); e.generateKeys(); return e.getPublicKey().toString('base64url'); })();
const auth = crypto.randomBytes(16).toString('base64url');
const sub = (endpoint, keys = { p256dh, auth }) => ({ endpoint, keys, expirationTime: null });

describe('isAllowedPushHost', () => {
  it('allows the browser push services and the reserved test host', () => {
    for (const h of ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'wns2-par02p.notify.windows.com', 'web.push.apple.com', 'push.invalid']) {
      expect(isAllowedPushHost(h), h).toBe(true);
    }
  });

  it('refuses legacy GCM, look-alikes, LAN and loopback hosts', () => {
    for (const h of ['android.googleapis.com', 'evil.com', 'fcm.googleapis.com.evil.com', 'notify.windows.com.evil.com', 'localhost', '192.168.1.20', '127.0.0.1', '']) {
      expect(isAllowedPushHost(h), h).toBe(false);
    }
  });
});

describe('validateSubscription', () => {
  it('accepts a browser subscription (toJSON shape)', () => {
    expect(validateSubscription(sub('https://fcm.googleapis.com/fcm/send/abc:def')))
      .toEqual({ ok: true, endpoint: 'https://fcm.googleapis.com/fcm/send/abc:def', p256dh, auth });
  });

  it('refuses each bad shape with its reason', () => {
    const cases = [
      [{ endpoint: 'https://fcm.googleapis.com/x' }, 'shape'],
      [null, 'shape'],
      ['text', 'shape'],
      [sub('http://fcm.googleapis.com/x'), 'not-https'],
      [sub('https://u:p@fcm.googleapis.com/x'), 'credentials'],
      [sub('https://fcm.googleapis.com:8443/x'), 'port'],
      [sub('https://evil.com/x'), 'host-not-allowed'],
      [sub('https://android.googleapis.com/gcm/send/x'), 'host-not-allowed'],
      [sub('https://fcm.googleapis.com/x', { p256dh: Buffer.alloc(64, 4).toString('base64url'), auth }), 'bad-key'],
      [sub('https://fcm.googleapis.com/x', { p256dh, auth: crypto.randomBytes(15).toString('base64url') }), 'bad-key'],
      [sub('https://fcm.googleapis.com/x', { p256dh: 'not base64!', auth }), 'bad-key'],
      [sub(`https://fcm.googleapis.com/${'a'.repeat(1001 - 'https://fcm.googleapis.com/'.length)}`), 'too-long'],
      [sub('not a url'), 'not-https'],
    ];
    for (const [body, reason] of cases) {
      expect(validateSubscription(body), JSON.stringify(body)?.slice(0, 80)).toEqual({ ok: false, reason });
    }
  });
});

describe('endpointHost and endpointHash', () => {
  it('gives the hostname only, or invalid', () => {
    expect(endpointHost('https://fcm.googleapis.com/fcm/send/secret-part')).toBe('fcm.googleapis.com');
    expect(endpointHost('nope')).toBe('invalid');
  });

  it('hashes to 16 lowercase hex characters, stable for the same endpoint', () => {
    const e = 'https://fcm.googleapis.com/fcm/send/abc';
    expect(endpointHash(e)).toMatch(/^[0-9a-f]{16}$/);
    expect(endpointHash(e)).toBe(endpointHash(e));
    expect(endpointHash(e)).toBe(crypto.createHash('sha256').update(e, 'utf8').digest('hex').slice(0, 16));
    expect(endpointHash(`${e}x`)).not.toBe(endpointHash(e));
  });
});

describe('buildPayload', () => {
  const msg = { title: 'Failed login on andykeys.me', body: 'details', url: '/admin/activity.html', tag: 'security-failure', kind: 'security' };

  it('carries exactly title, body, url, tag and kind', () => {
    const p = JSON.parse(buildPayload({ ...msg, ip: '1.2.3.4', token: 'x' }, { env: {} }));
    expect(Object.keys(p).sort()).toEqual(['body', 'kind', 'tag', 'title', 'url']);
    expect(p).toEqual(msg);
  });

  it('prefixes the title with [dev] on the dev site only', () => {
    expect(JSON.parse(buildPayload(msg, { env: { DEPLOY_ENV: 'dev' } })).title).toBe('[dev] Failed login on andykeys.me');
    expect(JSON.parse(buildPayload(msg, { env: { DEPLOY_ENV: 'prod' } })).title).toBe('Failed login on andykeys.me');
  });

  it('trims long text and stays under 3000 bytes', () => {
    const out = buildPayload({ ...msg, title: 't'.repeat(500), body: '€'.repeat(5000) }, { env: {} });
    const p = JSON.parse(out);
    expect(p.title.length).toBeLessThanOrEqual(120);
    expect(p.body.length).toBeLessThanOrEqual(1000);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(3000);
  });

  it('keeps only same-origin paths as the url', () => {
    for (const url of ['https://evil.example/', '//evil.example', 'javascript:alert(1)', 'admin', 42, undefined]) {
      expect(JSON.parse(buildPayload({ ...msg, url }, { env: {} })).url, String(url)).toBe('/admin/');
    }
    expect(JSON.parse(buildPayload(msg, { env: {} })).url).toBe('/admin/activity.html');
  });
});

// The fake push service listens on loopback; the test setup's fetch guard
// lets that through and still blocks every other host (#549)
describe('test fetch guard', () => {
  it('lets 127.0.0.1 through and still blocks other hosts', async () => {
    const server = http.createServer((req, res) => res.end('hi'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
      expect(await res.text()).toBe('hi');
    } finally {
      await new Promise((r) => server.close(r));
    }
    await expect(fetch('https://fcm.googleapis.com/fcm/send/x')).rejects.toThrow(/real network call blocked/);
  });
});
