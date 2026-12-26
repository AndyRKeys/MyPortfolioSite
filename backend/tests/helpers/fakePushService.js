/**
 * A fake push service for tests (#549). Never used by product code.
 *
 * An http server on 127.0.0.1 that records every request and answers by path
 * prefix, so the real sender (utils/push.js) can be tested end to end with
 * real encryption and real VAPID signatures, and no push ever leaves the
 * machine:
 *   /ok/…  201   /gone/… 410   /missing/… 404   /denied/… 403
 *   /busy/… 429  /error/… 500  /slow/… never answers
 *
 * newTestSubscription makes a browser-side key pair, so decryptPayload can read
 * what the sender encrypted, and verifyVapid checks the Authorization header.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import ece from 'http_ece';

const REPLIES = { ok: 201, gone: 410, missing: 404, denied: 403, busy: 429, error: 500 };

export async function startFakePushService() {
  const requests = [];
  const hanging = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ path: req.url, method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
      const kind = req.url.split('/')[1];
      if (kind === 'slow') { hanging.add(res); return; }
      // Final review M1: a push service that redirects elsewhere (here to a path that would answer 410)
      if (kind === 'redirect') {
        res.writeHead(302, { Location: `http://127.0.0.1:${server.address().port}/gone/redirected-target` });
        res.end();
        return;
      }
      res.writeHead(REPLIES[kind] ?? 500, { 'Content-Type': 'text/plain' });
      res.end(kind);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      for (const res of hanging) res.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A subscription as a browser would give it, plus the private parts to decrypt with. */
export function newTestSubscription(baseUrl, prefix = 'ok') {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const authSecret = crypto.randomBytes(16);
  return {
    endpoint: `${baseUrl}/${prefix}/${crypto.randomBytes(8).toString('hex')}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') },
    ecdh,
    authSecret,
  };
}

/** The JSON the sender encrypted for this subscription (RFC 8291, aes128gcm). */
export function decryptPayload(body, sub) {
  const plain = ece.decrypt(body, { version: 'aes128gcm', privateKey: sub.ecdh, authSecret: sub.authSecret });
  return JSON.parse(plain.toString('utf8'));
}

/**
 * Checks `Authorization: vapid t=<jwt>, k=<key>`: k is our public key and the
 * JWT's ES256 signature verifies with it. Returns the JWT claims.
 */
export function verifyVapid(headers, { publicKey }) {
  const m = /^vapid t=([^,\s]+),\s*k=([^,\s]+)$/.exec(String(headers.authorization ?? ''));
  if (!m) throw new Error('no vapid Authorization header');
  const [, jwt, k] = m;
  if (k !== publicKey) throw new Error('k is not our public key');
  const [h, p, sig] = jwt.split('.');
  const raw = Buffer.from(publicKey, 'base64url');
  const key = crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33, 65).toString('base64url') },
    format: 'jwk',
  });
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('VAPID signature does not verify');
  return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
}
