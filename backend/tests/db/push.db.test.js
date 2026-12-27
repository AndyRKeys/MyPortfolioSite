/**
 * Push notifications on real PostgreSQL (#549).
 *
 * - The push_subscriptions table (migration 009 and schema.sql).
 * - The "login alerts on push" switch in app_settings (pushSettings.js).
 * - The sender (utils/push.js) against a fake push service on loopback: real
 *   encryption, real VAPID signatures, expiry cleanup and failure counting.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { readFile } from 'fs/promises';
import { generateVAPIDKeys } from 'web-push';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { createApp } from '../../app.js';
import { pool, resetWorkspace, api } from './helpers.js';
import { readPushSettings, savePushSettings, pushDefaults, PUSH_SETTINGS_KEYS, DEPLOY_RESULTS_ON_DEV } from '../../utils/pushSettings.js';
import { sendToAllDevices, buildPayload, endpointHash } from '../../utils/push.js';
import { logger } from '../../utils/logger.js';
import { startFakePushService, newTestSubscription, decryptPayload, verifyVapid } from '../helpers/fakePushService.js';

const sqlFile = (path) => readFile(new URL(`../../db/${path}`, import.meta.url), 'utf8');
const EMAIL = 'push-db-test@example.test';

async function makeUser(email = EMAIL) {
  const { rows } = await pool.query(
    `INSERT INTO users (email, username) VALUES ($1, $2)
     ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`,
    [email, email.split('@')[0]],
  );
  return rows[0].id;
}

async function insertDevice({ userId = null, endpoint, label = 'Chrome on Android', failureCount = 0 }) {
  const { rows } = await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, label, failure_count)
     VALUES ($1, $2, 'p256dh-value', 'auth-value', $3, $4) RETURNING id`,
    [userId, endpoint, label, failureCount],
  );
  return rows[0].id;
}

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE push_subscriptions');
  await pool.query('DELETE FROM app_settings WHERE key = ANY($1)', [Object.values(PUSH_SETTINGS_KEYS)]);
  await pool.query('DELETE FROM users WHERE email LIKE $1', ['push-db-test%']);
});

afterAll(async () => {
  await pool.query('DELETE FROM users WHERE email LIKE $1', ['push-db-test%']);
  await pool.end();
});

describe('push_subscriptions table', () => {
  it('009 is re-runnable', async () => {
    const sql = await sqlFile('migrations/009_push_subscriptions.sql');
    await pool.query(sql);
    await pool.query(sql);
  });

  it('matches the spec: columns, nullability and a unique endpoint', async () => {
    const { rows } = await pool.query(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_name = 'push_subscriptions' ORDER BY column_name`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.column_name, r.is_nullable]))).toEqual({
      id: 'NO', user_id: 'YES', endpoint: 'NO', p256dh: 'NO', auth: 'NO', label: 'NO',
      created_at: 'NO', last_success_at: 'YES', last_failure_at: 'YES', failure_count: 'NO',
    });
    await insertDevice({ endpoint: 'https://fcm.googleapis.com/fcm/send/same' });
    await expect(insertDevice({ endpoint: 'https://fcm.googleapis.com/fcm/send/same' })).rejects.toMatchObject({ code: '23505' });
  });

  it('user_id may be null, and deleting a user deletes their rows', async () => {
    const userId = await makeUser();
    await insertDevice({ userId, endpoint: 'https://fcm.googleapis.com/fcm/send/a' });
    await insertDevice({ endpoint: 'https://fcm.googleapis.com/fcm/send/b' });
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    const { rows } = await pool.query('SELECT endpoint FROM push_subscriptions');
    expect(rows.map((r) => r.endpoint)).toEqual(['https://fcm.googleapis.com/fcm/send/b']);
  });
});

describe('push settings', () => {
  const PROD_DEFAULTS = {
    loginAlerts: true, morningSummary: true, summaryTime: '07:30', taskReminders: true,
    routineEvents: false, overdueEvents: false, deployResults: true,
    tripBookings: true, tripCheckin: true, tripUpcoming: true, tripMail: true, tripSummary: true,
    tripFlightLeadMin: 180, tripOtherLeadMin: 60, tripCheckinLeadMin: 1440, tripUpcomingDays: 3,
  };

  it('prod defaults', async () => {
    expect(pushDefaults({ DEPLOY_ENV: 'prod' })).toEqual(PROD_DEFAULTS);
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } })).toEqual({ ...PROD_DEFAULTS, source: 'default' });
  });

  it('dev defaults: all off except Deploy results', async () => {
    expect(DEPLOY_RESULTS_ON_DEV).toBe(true);   // owner decision 2026-12-26
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'dev' } })).toEqual({
      loginAlerts: false, morningSummary: false, summaryTime: '07:30', taskReminders: false,
      routineEvents: false, overdueEvents: false, deployResults: DEPLOY_RESULTS_ON_DEV,
      tripBookings: false, tripCheckin: false, tripUpcoming: false, tripMail: false, tripSummary: false,
      tripFlightLeadMin: 180, tripOtherLeadMin: 60, tripCheckinLeadMin: 1440, tripUpcomingDays: 3,
      source: 'default',
    });
  });

  it('trip lead times save as whole numbers and read back as numbers', async () => {
    await savePushSettings({ tripFlightLeadMin: 120, tripUpcomingDays: 7, tripMail: false });
    const { rows } = await pool.query('SELECT key, value FROM app_settings WHERE key = ANY($1) ORDER BY key', [Object.values(PUSH_SETTINGS_KEYS)]);
    expect(rows).toEqual([
      { key: 'push_trip_flight_lead_min', value: '120' },
      { key: 'push_trip_mail', value: 'false' },
      { key: 'push_trip_upcoming_days', value: '7' },
    ]);
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } }))
      .toEqual({ ...PROD_DEFAULTS, tripFlightLeadMin: 120, tripUpcomingDays: 7, tripMail: false, source: 'db' });
  });

  it('a junk, out-of-range or fractional saved lead time falls back to its default', async () => {
    for (const junk of ['abc', '4', '10081', '2.5', '', ' 60', '1e3', '-60']) {
      await pool.query('DELETE FROM app_settings WHERE key = ANY($1)', [Object.values(PUSH_SETTINGS_KEYS)]);
      await pool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2)', [PUSH_SETTINGS_KEYS.tripFlightLeadMin, junk]);
      expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } }), JSON.stringify(junk))
        .toMatchObject({ tripFlightLeadMin: 180, source: 'default' });
    }
    for (const junk of ['0', '31', '3.5']) {
      await pool.query('DELETE FROM app_settings WHERE key = ANY($1)', [Object.values(PUSH_SETTINGS_KEYS)]);
      await pool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2)', [PUSH_SETTINGS_KEYS.tripUpcomingDays, junk]);
      expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } }), JSON.stringify(junk))
        .toMatchObject({ tripUpcomingDays: 3, source: 'default' });
    }
  });

  it('the range ends are allowed', async () => {
    await savePushSettings({ tripFlightLeadMin: 5, tripOtherLeadMin: 10080, tripUpcomingDays: 30, tripCheckinLeadMin: 5 });
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'dev' } }))
      .toMatchObject({ tripFlightLeadMin: 5, tripOtherLeadMin: 10080, tripUpcomingDays: 30, tripCheckinLeadMin: 5, source: 'db' });
  });

  it('saved settings win', async () => {
    await savePushSettings({ loginAlerts: false });
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } })).toMatchObject({ loginAlerts: false, source: 'db' });
    await savePushSettings({ loginAlerts: true });
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'dev' } })).toMatchObject({ loginAlerts: true, source: 'db' });
  });

  it('a partial save changes only those keys', async () => {
    await savePushSettings({ routineEvents: true, summaryTime: '06:45' });
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } }))
      .toEqual({ ...PROD_DEFAULTS, routineEvents: true, summaryTime: '06:45', source: 'db' });
    const { rows } = await pool.query('SELECT key FROM app_settings WHERE key = ANY($1) ORDER BY key', [Object.values(PUSH_SETTINGS_KEYS)]);
    expect(rows.map((r) => r.key)).toEqual(['push_event_routine_task', 'push_summary_time']);
  });

  it('an unknown field is refused', async () => {
    await expect(savePushSettings({ volume: 11 })).rejects.toThrow(/unknown/i);
  });

  it('a junk saved value counts as unsaved', async () => {
    await pool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2)', [PUSH_SETTINGS_KEYS.loginAlerts, 'maybe']);
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } })).toMatchObject({ loginAlerts: true, source: 'default' });
  });

  it('a junk saved time falls back to 07:30', async () => {
    await pool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2)', [PUSH_SETTINGS_KEYS.summaryTime, '25:00']);
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } })).toMatchObject({ summaryTime: '07:30', source: 'default' });
  });
});

// ── The sender

const vapid = generateVAPIDKeys();
const ENV = { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'https://andykeys.me', DEPLOY_ENV: 'prod' };
const MESSAGE = { title: 'Test notification', body: 'Push notifications work on this device.', url: '/admin/settings.html', tag: 'push-test', kind: 'test' };

async function addSub(sub, extra = {}) {
  const { rows } = await pool.query(
    `INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, failure_count)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [sub.endpoint, sub.keys.p256dh, sub.keys.auth, extra.label ?? 'Chrome on Android', extra.failureCount ?? 0],
  );
  return rows[0].id;
}
const row = async (id) => (await pool.query('SELECT * FROM push_subscriptions WHERE id = $1', [id])).rows[0];

describe('sendToAllDevices', () => {
  let fake;
  beforeEach(async () => { fake = await startFakePushService(); });
  afterEach(async () => { await fake.close(); vi.restoreAllMocks(); });

  it('delivers an encrypted, VAPID-signed payload to every device', async () => {
    const a = newTestSubscription(fake.url, 'ok');
    const b = newTestSubscription(fake.url, 'ok');
    const ids = [await addSub(a), await addSub(b)];
    const r = await sendToAllDevices(MESSAGE, { env: ENV, fetchImpl: fetch });
    expect(r).toMatchObject({ status: 'sent', sent: 2, failed: 0, removed: 0 });
    expect(r.results.map((x) => x.result)).toEqual(['sent', 'sent']);
    expect(fake.requests).toHaveLength(2);
    for (const req of fake.requests) {
      const sub = req.path === new URL(a.endpoint).pathname ? a : b;
      expect(decryptPayload(req.body, sub)).toEqual(JSON.parse(buildPayload(MESSAGE, { env: ENV })));
      const claims = verifyVapid(req.headers, { publicKey: vapid.publicKey });
      expect(claims).toMatchObject({ aud: fake.url, sub: 'https://andykeys.me' });
      expect(req.headers['content-encoding']).toBe('aes128gcm');
      expect(req.headers.ttl).toBe('300');
      expect(req.headers.urgency).toBe('normal');
    }
    for (const id of ids) {
      const d = await row(id);
      expect(d.last_success_at).not.toBeNull();
      expect(d.failure_count).toBe(0);
    }
  });

  it('404 and 410 remove the device; 403, 429, 500 and a timeout count a failure and keep it', async () => {
    const gone = [newTestSubscription(fake.url, 'gone'), newTestSubscription(fake.url, 'missing')];
    const kept = ['denied', 'busy', 'error', 'slow'].map((k) => newTestSubscription(fake.url, k));
    const goneIds = await Promise.all(gone.map((s) => addSub(s)));
    const keptIds = await Promise.all(kept.map((s) => addSub(s)));
    const r = await sendToAllDevices(MESSAGE, { env: ENV, fetchImpl: fetch, timeoutMs: 200 });
    expect(r).toMatchObject({ status: 'failed', reason: 'all-failed', sent: 0, failed: 4, removed: 2 });
    for (const id of goneIds) expect(await row(id)).toBeUndefined();
    for (const id of keptIds) {
      const d = await row(id);
      expect(d.failure_count).toBe(1);
      expect(d.last_failure_at).not.toBeNull();
    }
    const reasons = Object.fromEntries(r.results.map((x) => [x.id, x.reason ?? x.result]));
    expect(keptIds.map((id) => reasons[id])).toEqual(['http-403', 'http-429', 'http-500', 'timeout']);
    expect(goneIds.map((id) => reasons[id])).toEqual(['removed', 'removed']);
  });

  // Final review M1: the sender never follows a redirect (SSRF hardening); a 3xx is a
  // failed send, counted on the device and logged, never a removal
  it('a 3xx answer is not followed: a failure, the device kept, the target never hit', async () => {
    const s = newTestSubscription(fake.url, 'redirect');
    const id = await addSub(s);
    const warn = vi.spyOn(logger, 'warn');
    const r = await sendToAllDevices(MESSAGE, { env: ENV, fetchImpl: fetch, timeoutMs: 2000 });
    const lines = JSON.stringify(warn.mock.calls);
    warn.mockRestore();
    expect(r).toMatchObject({ status: 'failed', sent: 0, failed: 1, removed: 0 });
    expect(r.results[0]).toMatchObject({ result: 'failed', reason: 'redirect-302' });
    expect(fake.requests.map((q) => q.path)).not.toContain('/gone/redirected-target');
    expect((await row(id)).failure_count).toBe(1);
    expect(lines).toMatch(/\[push\] failed — kind=test host=127\.0\.0\.1 status=302 reason=redirect-302/);
  });

  it('one slow device does not hold up the rest', async () => {
    await addSub(newTestSubscription(fake.url, 'slow'));
    await addSub(newTestSubscription(fake.url, 'ok'));
    const t0 = Date.now();
    const r = await sendToAllDevices(MESSAGE, { env: ENV, fetchImpl: fetch, timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r).toMatchObject({ status: 'sent', sent: 1, failed: 1 });
  });

  it('a success resets the failure count', async () => {
    const id = await addSub(newTestSubscription(fake.url, 'ok'), { failureCount: 3 });
    await sendToAllDevices(MESSAGE, { env: ENV, fetchImpl: fetch });
    expect((await row(id)).failure_count).toBe(0);
  });

  it('security alerts go with a day to live and high urgency', async () => {
    await addSub(newTestSubscription(fake.url, 'ok'));
    await sendToAllDevices(MESSAGE, { env: ENV, fetchImpl: fetch, ttl: 86400, urgency: 'high' });
    expect(fake.requests[0].headers).toMatchObject({ ttl: '86400', urgency: 'high' });
  });

  it('is skipped without keys or devices, and nothing is sent', async () => {
    await addSub(newTestSubscription(fake.url, 'ok'));
    expect(await sendToAllDevices(MESSAGE, { env: {}, fetchImpl: fetch })).toMatchObject({ status: 'skipped', reason: 'unset', sent: 0 });
    expect(await sendToAllDevices(MESSAGE, { env: { ...ENV, VAPID_PRIVATE_KEY: 'x' }, fetchImpl: fetch })).toMatchObject({ status: 'skipped', reason: 'invalid' });
    expect(fake.requests).toHaveLength(0);
    await pool.query('TRUNCATE push_subscriptions');
    expect(await sendToAllDevices(MESSAGE, { env: ENV, fetchImpl: fetch })).toMatchObject({ status: 'skipped', reason: 'no-devices' });
  });

  it('logs name the push host, never the endpoint or the keys', async () => {
    const spies = ['info', 'warn', 'error'].map((l) => vi.spyOn(logger, l));
    const subs = ['ok', 'gone', 'error'].map((k) => newTestSubscription(fake.url, k));
    for (const s of subs) await addSub(s);
    await sendToAllDevices(MESSAGE, { env: ENV, fetchImpl: fetch });
    const logged = spies.flatMap((s) => s.mock.calls).map((c) => JSON.stringify(c));
    const text = logged.join('\n');
    for (const s of subs) {
      expect(text).not.toContain(new URL(s.endpoint).pathname.split('/')[2]);
      expect(text).not.toContain(s.keys.p256dh);
      expect(text).not.toContain(s.keys.auth);
    }
    expect(text).not.toContain(vapid.privateKey);
    expect(text).toMatch(/\[push\] removed — kind=test host=127\.0\.0\.1 status=410/);
    expect(text).toMatch(/\[push\] failed — kind=test host=127\.0\.0\.1 status=500/);
    expect(text).toMatch(/\[push\] done — kind=test sent=1 failed=1 removed=1/);
  });
});

// ── The routes

describe('/push routes', () => {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const app = createApp();
  const browserKeys = () => {
    const e = crypto.createECDH('prime256v1'); e.generateKeys();
    return { p256dh: e.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
  };
  const stub = (n) => ({ endpoint: `https://push.invalid/db-${n}`, keys: browserKeys(), expirationTime: null });
  let userApi;
  const saved = {};

  beforeEach(async () => {
    for (const k of Object.keys(ENV)) { saved[k] = process.env[k]; process.env[k] = ENV[k]; }
    const userId = await makeUser();
    const t = jwt.sign({ id: userId, email: EMAIL, username: 'push' }, process.env.JWT_SECRET, { expiresIn: '5m' });
    userApi = (m, path) => request(app)[m](path).set('Authorization', `Bearer ${t}`).set('User-Agent', UA);
    userApi.userId = userId;
  });
  afterEach(() => {
    for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it('subscribes a device, labelled from the browser, then updates it in place', async () => {
    const s = stub(1);
    const first = await userApi('post', '/push/subscribe').send(s);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ label: 'Chrome on Windows', created: true });
    const { rows } = await pool.query('SELECT endpoint, user_id, p256dh FROM push_subscriptions');
    expect(rows).toEqual([{ endpoint: s.endpoint, user_id: userApi.userId, p256dh: s.keys.p256dh }]);

    const again = await userApi('post', '/push/subscribe').send({ ...s, keys: browserKeys() });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: first.body.id, created: false });
    const after = await pool.query('SELECT p256dh FROM push_subscriptions');
    expect(after.rows).toHaveLength(1);
    expect(after.rows[0].p256dh).not.toBe(s.keys.p256dh);
  });

  it('a token that names no user stores the device with no user', async () => {
    const res = await api('post', '/push/subscribe').send(stub(2));
    expect(res.status).toBe(201);
    const { rows } = await pool.query('SELECT user_id FROM push_subscriptions');
    expect(rows).toEqual([{ user_id: null }]);
  });

  it('lists devices with a hash, never the endpoint or the keys', async () => {
    const s = stub(3);
    await userApi('post', '/push/subscribe').send(s);
    const res = await userApi('get', '/push/devices');
    expect(res.status).toBe(200);
    expect(res.body.devices).toHaveLength(1);
    expect(res.body.devices[0]).toMatchObject({
      label: 'Chrome on Windows', host: 'push.invalid', endpointHash: endpointHash(s.endpoint), failureCount: 0, lastSuccessAt: null,
    });
    expect(Object.keys(res.body.devices[0]).sort()).toEqual(['createdAt', 'endpointHash', 'failureCount', 'host', 'id', 'label', 'lastFailureAt', 'lastSuccessAt']);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('push.invalid/db-');
    expect(text).not.toContain(s.keys.p256dh);
    expect(text).not.toContain(s.keys.auth);
  });

  it('refuses a 21st device, but still updates an existing one', async () => {
    for (let i = 0; i < 20; i++) await insertDevice({ endpoint: `https://push.invalid/fill-${i}` });
    const res = await userApi('post', '/push/subscribe').send(stub(4));
    expect(res.status).toBe(409);
    const existing = await userApi('post', '/push/subscribe').send({ endpoint: 'https://push.invalid/fill-0', keys: browserKeys() });
    expect(existing.status).toBe(200);
  });

  it('removes a device by endpoint and by id, and audits without the endpoint', async () => {
    const a = stub(5);
    const b = stub(6);
    await userApi('post', '/push/subscribe').send(a);
    const { body } = await userApi('post', '/push/subscribe').send(b);
    expect((await userApi('delete', '/push/subscribe').send({ endpoint: a.endpoint })).status).toBe(204);
    expect((await userApi('delete', '/push/subscribe').send({ endpoint: a.endpoint })).status).toBe(404);
    expect((await userApi('delete', `/push/devices/${body.id}`)).status).toBe(204);
    expect((await userApi('delete', `/push/devices/${body.id}`)).status).toBe(404);
    const { rows } = await pool.query(`SELECT action, detail FROM audit_log WHERE action LIKE 'push.%' ORDER BY created_at, action`);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['push.subscribed', 'push.unsubscribed', 'push.device_removed']));
    for (const r of rows) {
      expect(JSON.stringify(r.detail)).not.toContain('push.invalid/db-');
    }
    expect(rows.find((r) => r.action === 'push.device_removed').detail).toMatchObject({ host: 'push.invalid', label: 'Chrome on Windows' });
  });

  it('sends a test to every device and reports each one', async () => {
    await userApi('post', '/push/subscribe').send(stub(7));
    const res = await userApi('post', '/push/test');
    // push.invalid never resolves on a real site; here the test fetch guard refuses it
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'failed', sent: 0, failed: 1, removed: 0 });
    expect(res.body.results[0]).toMatchObject({ label: 'Chrome on Windows', result: 'failed' });
    const { rows } = await pool.query('SELECT failure_count FROM push_subscriptions');
    expect(rows[0].failure_count).toBe(1);
    const audit = await pool.query(`SELECT detail FROM audit_log WHERE action = 'push.test'`);
    expect(audit.rows[0].detail).toEqual({ sent: 0, failed: 1, removed: 0 });
  });

  it('saves and reads the login alerts switch', async () => {
    expect((await userApi('put', '/push/settings').send({ loginAlerts: false })).body).toMatchObject({ loginAlerts: false, source: 'db' });
    expect((await userApi('get', '/push/settings')).body).toMatchObject({ loginAlerts: false, source: 'db' });
    expect((await userApi('put', '/push/settings').send({ loginAlerts: true })).body).toMatchObject({ loginAlerts: true, source: 'db' });
    const { rows } = await pool.query(`SELECT detail FROM audit_log WHERE action = 'push.settings_updated' ORDER BY created_at`);
    expect(rows.map((r) => r.detail)).toEqual([{ loginAlerts: false }, { loginAlerts: true }]);
  });

  it('PUT saves only the keys sent and answers with all of them', async () => {
    const res = await userApi('put', '/push/settings').send({ deployResults: false, summaryTime: '06:15' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deployResults: false, summaryTime: '06:15', source: 'db' });
    expect(Object.keys(res.body).sort()).toEqual([
      'deployResults', 'loginAlerts', 'morningSummary', 'overdueEvents', 'routineEvents', 'source', 'summaryTime', 'taskReminders',
      'tripBookings', 'tripCheckin', 'tripCheckinLeadMin', 'tripFlightLeadMin', 'tripMail', 'tripOtherLeadMin', 'tripSummary',
      'tripUpcoming', 'tripUpcomingDays',
    ]);
    const { rows } = await pool.query(`SELECT detail FROM audit_log WHERE action = 'push.settings_updated'`);
    expect(rows[0].detail).toEqual({ deployResults: false, summaryTime: '06:15' });
  });

  it('PUT saves a trip lead time and answers with it', async () => {
    const res = await userApi('put', '/push/settings').send({ tripUpcomingDays: 7 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tripUpcomingDays: 7, source: 'db' });
    expect((await userApi('get', '/push/settings')).body).toMatchObject({ tripUpcomingDays: 7 });
    expect((await userApi('put', '/push/settings').send({ tripFlightLeadMin: 4 })).status).toBe(400);
  });
});
