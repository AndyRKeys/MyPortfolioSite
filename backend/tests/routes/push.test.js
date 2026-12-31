/**
 * /api/push routes (#549): auth, no-store, input checks and the "not
 * configured" answers. The database is mocked; the flows with real rows, the
 * audit and the sender run on real PostgreSQL in tests/db/push.db.test.js.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';

const mockQuery = vi.hoisted(() => vi.fn());
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery } }));

import { createApp } from '../../app.js';

const app = createApp();
const token = () => jwt.sign({ sub: 'push-test' }, process.env.JWT_SECRET, { expiresIn: '5m' });
const auth = (r) => r.set('Authorization', `Bearer ${token()}`);
const vapid = generateVAPIDKeys();
const VAPID = { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'https://andykeys.me' };

const p256dh = (() => { const e = crypto.createECDH('prime256v1'); e.generateKeys(); return e.getPublicKey().toString('base64url'); })();
const keys = { p256dh, auth: crypto.randomBytes(16).toString('base64url') };

const ROUTES = [
  ['get', '/push/public-key'], ['post', '/push/subscribe'], ['delete', '/push/subscribe'], ['get', '/push/devices'],
  ['delete', '/push/devices/123e4567-e89b-12d3-a456-426614174000'], ['post', '/push/test'], ['get', '/push/settings'], ['put', '/push/settings'],
];

function setVapid(on) {
  for (const [k, v] of Object.entries(VAPID)) {
    if (on) process.env[k] = v; else delete process.env[k];
  }
}

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockImplementation((sql) => {
    if (/INSERT INTO rate_limits/.test(sql)) return Promise.resolve({ rows: [{ count: 1, window_start: new Date() }] });
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  setVapid(true);
});
afterAll(() => setVapid(false));

describe('auth and caching', () => {
  it('every route needs the admin login, and says no-store', async () => {
    for (const [m, p] of ROUTES) {
      const res = await request(app)[m](p);
      expect(res.status, `${m} ${p}`).toBe(401);
      expect(res.headers['cache-control'], `${m} ${p}`).toBe('no-store');
    }
  });

  it('logged-in answers say no-store too', async () => {
    const res = await auth(request(app).get('/push/public-key'));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ configured: true, publicKey: vapid.publicKey });
  });
});

describe('POST /push/subscribe input', () => {
  const cases = [
    [{ endpoint: 'http://fcm.googleapis.com/x', keys }, 'not-https'],
    [{ endpoint: 'https://u:p@fcm.googleapis.com/x', keys }, 'credentials'],
    [{ endpoint: 'https://fcm.googleapis.com:8443/x', keys }, 'port'],
    [{ endpoint: 'https://evil.com/x', keys }, 'host-not-allowed'],
    [{ endpoint: 'https://android.googleapis.com/gcm/send/x', keys }, 'host-not-allowed'],
    [{ endpoint: 'https://fcm.googleapis.com/x', keys: { ...keys, auth: 'AAAA' } }, 'bad-key'],
    [{ endpoint: `https://fcm.googleapis.com/${'a'.repeat(1000)}`, keys }, 'too-long'],
  ];

  it('refuses each bad subscription with its reason, and stores nothing', async () => {
    for (const [body, reason] of cases) {
      const res = await auth(request(app).post('/push/subscribe')).send(body);
      expect(res.status, reason).toBe(400);
      expect(res.body.reason, JSON.stringify(res.body)).toBe(reason);
    }
    expect(mockQuery.mock.calls.some(([sql]) => /push_subscriptions/.test(sql))).toBe(false);
  });

  it('refuses a body that is not a subscription', async () => {
    for (const body of [{ endpoint: 'https://fcm.googleapis.com/x' }, { keys }, []]) {
      expect((await auth(request(app).post('/push/subscribe')).send(body)).status).toBe(400);
    }
  });
});

describe('without VAPID keys', () => {
  it('public-key says not configured; subscribe and test answer 503', async () => {
    setVapid(false);
    expect((await auth(request(app).get('/push/public-key'))).body).toEqual({ configured: false, publicKey: null });
    const sub = await auth(request(app).post('/push/subscribe')).send({ endpoint: 'https://fcm.googleapis.com/x', keys });
    expect(sub.status).toBe(503);
    expect((await auth(request(app).post('/push/test'))).status).toBe(503);
  });
});

describe('other input checks', () => {
  it('PUT /push/settings needs exactly { loginAlerts: boolean }', async () => {
    expect((await auth(request(app).put('/push/settings')).send({ loginAlerts: 'yes' })).status).toBe(400);
    expect((await auth(request(app).put('/push/settings')).send({ loginAlerts: true, extra: 1 })).status).toBe(400);
  });

  it('PUT /push/settings refuses a bad time, an empty body and unknown keys', async () => {
    for (const body of [{ summaryTime: '7:30' }, { summaryTime: '24:00' }, { summaryTime: '12:60' }, {}, { deployResults: 'no' }]) {
      expect((await auth(request(app).put('/push/settings')).send(body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('PUT /push/settings saves just the keys sent', async () => {
    const res = await auth(request(app).put('/push/settings')).send({ deployResults: false });
    expect(res.status).toBe(200);
    const saves = mockQuery.mock.calls.filter(([sql]) => /INSERT INTO app_settings/.test(sql));
    expect(saves).toHaveLength(1);
    expect(saves[0][1].flat()).toEqual(['push_deploy_results', 'false']);
  });

  it('PUT /push/settings refuses trip lead times out of range, fractional or not numbers', async () => {
    for (const body of [
      { tripFlightLeadMin: 4 }, { tripFlightLeadMin: 10081 }, { tripOtherLeadMin: 2.5 }, { tripCheckinLeadMin: '60' },
      { tripUpcomingDays: 0 }, { tripUpcomingDays: 31 }, { tripUpcomingDays: null }, { tripMail: 'yes' },
    ]) {
      expect((await auth(request(app).put('/push/settings')).send(body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('PUT /push/settings saves trip lead times as their decimal string', async () => {
    const res = await auth(request(app).put('/push/settings')).send({ tripUpcomingDays: 7, tripFlightLeadMin: 10080, tripBookings: false });
    expect(res.status).toBe(200);
    const saves = mockQuery.mock.calls.filter(([sql]) => /INSERT INTO app_settings/.test(sql));
    expect(saves).toHaveLength(1);
    const [keys, values] = saves[0][1];
    expect(Object.fromEntries(keys.map((k, i) => [k, values[i]]))).toEqual({
      push_trip_upcoming_days: '7', push_trip_flight_lead_min: '10080', push_trip_bookings: 'false',
    });
  });

  it('PUT /push/settings still takes { loginAlerts } alone (part 2 and E2E I15)', async () => {
    expect((await auth(request(app).put('/push/settings')).send({ loginAlerts: true })).status).toBe(200);
  });

  it('DELETE /push/devices/:id needs a UUID', async () => {
    expect((await auth(request(app).delete('/push/devices/not-a-uuid'))).status).toBe(400);
  });

  it('DELETE /push/subscribe needs an endpoint', async () => {
    expect((await auth(request(app).delete('/push/subscribe')).send({})).status).toBe(400);
  });
});
