// The admin page's push helpers (#549): pure, no DOM. The device-list hash must
// match the server's (backend/utils/push.js endpointHash).
// Usage: node --test scripts/tests/test-push-client.mjs   (Node 22 or later)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createECDH } from 'node:crypto';
import { urlBase64ToUint8Array, sameKey, endpointHash, decideResync, toStoredUnit, fromStoredUnit } from '../../resources/js/utils/push.js';

const base = { hasSubscription: true, keyMatches: true, currentHash: 'aaaa', storedHash: 'aaaa', listedHashes: ['aaaa'] };

test('decideResync, one row each', () => {
  assert.equal(decideResync({ ...base, hasSubscription: false }), 'none');
  assert.equal(decideResync({ ...base, keyMatches: false }), 'resubscribe', 'a key mismatch wins even when listed');
  assert.equal(decideResync(base), 'ok');
  assert.equal(decideResync({ ...base, listedHashes: ['bbbb'], storedHash: 'old1' }), 'register', 'the browser rotated it');
  assert.equal(decideResync({ ...base, listedHashes: [], storedHash: null }), 'register', 'first visit after an older build');
  assert.equal(decideResync({ ...base, listedHashes: ['bbbb'] }), 'removed-elsewhere', 'removed on purpose: never re-added');
});

// #731: Settings shows trip lead times in hours or days but saves the stored unit
test('toStoredUnit: the box value times the scale, whole and in range, else null', () => {
  assert.equal(toStoredUnit('2', 60, [5, 10080]), 120);
  assert.equal(toStoredUnit('1.5', 60, [5, 10080]), 90);
  assert.equal(toStoredUnit('168', 60, [5, 10080]), 10080);
  assert.equal(toStoredUnit('169', 60, [5, 10080]), null, 'over the top');
  assert.equal(toStoredUnit('0', 60, [5, 10080]), null, 'under the bottom');
  assert.equal(toStoredUnit('5', 1, [5, 10080]), 5);
  assert.equal(toStoredUnit('7', 1, [1, 30]), 7);
  assert.equal(toStoredUnit('2.5', 1, [1, 30]), null, 'not whole in the stored unit');
  assert.equal(toStoredUnit('1.01', 60, [5, 10080]), null, '60.6 minutes is not whole');
  for (const junk of ['', ' ', 'abc', '1e9', '-3', 'Infinity', null, undefined]) {
    assert.equal(toStoredUnit(junk, 60, [5, 10080]), null, JSON.stringify(junk));
  }
});

test('fromStoredUnit: the stored number as the box shows it', () => {
  assert.equal(fromStoredUnit(180, 60), '3');
  assert.equal(fromStoredUnit(90, 60), '1.5');
  assert.equal(fromStoredUnit(5, 60), '0.083', 'rounded to three places');
  assert.equal(fromStoredUnit(3, 1), '3');
  assert.equal(fromStoredUnit(undefined, 60), '');
  assert.equal(fromStoredUnit(null, 1), '');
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

// Final review M4: a subscription the server refused (400 bad/unsupported, 409
// device limit) is unsubscribed in the browser, so later dashboard loads don't
// retry it and send a console.warn (→ client_errors) every time. A server or
// network failure is still reported, and the subscription kept.
async function resyncWith(subscribeStatus) {
  const { publicKey } = (() => {
    const e = createECDH('prime256v1'); e.generateKeys();
    return { publicKey: e.getPublicKey().toString('base64url') };
  })();
  const calls = { warn: [], info: [], unsubscribed: 0, posts: 0 };
  let subscription = {
    endpoint: 'https://push.example-unlisted.com/abc',
    options: { applicationServerKey: urlBase64ToUint8Array(publicKey).buffer },
    toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'x', auth: 'y' } }; },
    async unsubscribe() { calls.unsubscribed++; subscription = null; return true; },
  };
  const store = new Map();
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) },
  } });
  globalThis.window = globalThis;
  globalThis.location = { hostname: 'localhost', origin: 'http://localhost', pathname: '/admin/', search: '', hash: '' };
  globalThis.PushManager = function PushManager() {};
  globalThis.Notification = { permission: 'granted' };
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.fetch = async (url, init = {}) => {
    const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
    if (url.endsWith('/push/public-key')) return json(200, { configured: true, publicKey });
    if (url.endsWith('/push/devices')) return json(200, { devices: [] });
    if (url.endsWith('/push/subscribe') && init.method === 'POST') {
      calls.posts++;
      return json(subscribeStatus, subscribeStatus === 400 ? { error: 'This subscription cannot be used', reason: 'host-not-allowed' } : { error: 'nope' });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const origWarn = console.warn; const origInfo = console.info;
  console.warn = (...a) => calls.warn.push(a.join(' '));
  console.info = (...a) => calls.info.push(a.join(' '));
  try {
    const { resyncPushSubscription } = await import(`../../resources/js/admin/push.js?case=${subscribeStatus}`);
    await resyncPushSubscription();   // first dashboard load
    await resyncPushSubscription();   // the next one
  } finally {
    console.warn = origWarn; console.info = origInfo;
  }
  return calls;
}

for (const status of [400, 409]) {
  test(`resync: a ${status} refusal unsubscribes the browser, is never warned, and is not retried`, async () => {
    const calls = await resyncWith(status);
    assert.equal(calls.unsubscribed, 1);
    assert.equal(calls.posts, 1, 'the next load has no subscription to retry');
    assert.deepEqual(calls.warn, []);
    assert.equal(calls.info.length, 1);
    assert.match(calls.info[0], new RegExp(`\\[push\\] subscription refused by the server \\(${status}`));
  });
}

test('resync: a 500 is still reported, and the subscription kept', async () => {
  const calls = await resyncWith(500);
  assert.equal(calls.unsubscribed, 0);
  assert.equal(calls.warn.length, 2);
  assert.match(calls.warn[0], /\[push\] resync failed — /);
});
