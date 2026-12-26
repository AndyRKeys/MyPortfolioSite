// The admin page's push helpers (#549): pure, no DOM. The device-list hash must
// match the server's (backend/utils/push.js endpointHash).
// Usage: node --test scripts/tests/test-push-client.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createECDH } from 'node:crypto';
import { urlBase64ToUint8Array, sameKey, endpointHash, decideResync } from '../../resources/js/utils/push.js';

const base = { hasSubscription: true, keyMatches: true, currentHash: 'aaaa', storedHash: 'aaaa', listedHashes: ['aaaa'] };

test('decideResync, one row each', () => {
  assert.equal(decideResync({ ...base, hasSubscription: false }), 'none');
  assert.equal(decideResync({ ...base, keyMatches: false }), 'resubscribe', 'a key mismatch wins even when listed');
  assert.equal(decideResync(base), 'ok');
  assert.equal(decideResync({ ...base, listedHashes: ['bbbb'], storedHash: 'old1' }), 'register', 'the browser rotated it');
  assert.equal(decideResync({ ...base, listedHashes: [], storedHash: null }), 'register', 'first visit after an older build');
  assert.equal(decideResync({ ...base, listedHashes: ['bbbb'] }), 'removed-elsewhere', 'removed on purpose: never re-added');
});

test('endpointHash is the server algorithm: SHA-256 hex, first 16', async () => {
  const ep = 'https://fcm.googleapis.com/fcm/send/abc';
  assert.equal(await endpointHash(ep), createHash('sha256').update(ep, 'utf8').digest('hex').slice(0, 16));
});

test('urlBase64ToUint8Array and sameKey', () => {
  const e = createECDH('prime256v1'); e.generateKeys();
  const raw = e.getPublicKey();
  const parsed = urlBase64ToUint8Array(raw.toString('base64url'));
  assert.equal(parsed.length, 65);
  assert.deepEqual(Buffer.from(parsed), raw);
  assert.equal(sameKey(parsed.buffer.slice(0), parsed), true);
  assert.equal(sameKey(new Uint8Array(raw), parsed), true);
  const other = createECDH('prime256v1'); other.generateKeys();
  assert.equal(sameKey(new Uint8Array(other.getPublicKey()), parsed), false);
  assert.equal(sameKey(null, parsed), false);
});
