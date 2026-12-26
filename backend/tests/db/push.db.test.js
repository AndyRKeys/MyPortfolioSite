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
import { pool, resetWorkspace } from './helpers.js';
import { readPushSettings, savePushSettings, pushDefaults, PUSH_SETTINGS_KEYS } from '../../utils/pushSettings.js';
import { sendToAllDevices, buildPayload } from '../../utils/push.js';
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
  await pool.query('DELETE FROM app_settings WHERE key = $1', [PUSH_SETTINGS_KEYS.loginAlerts]);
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
  it('defaults by site: on in prod, off on dev', async () => {
    expect(pushDefaults({ DEPLOY_ENV: 'prod' })).toEqual({ loginAlerts: true });
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } })).toEqual({ loginAlerts: true, source: 'default' });
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'dev' } })).toEqual({ loginAlerts: false, source: 'default' });
  });

  it('saved settings win', async () => {
    await savePushSettings({ loginAlerts: false });
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } })).toEqual({ loginAlerts: false, source: 'db' });
    await savePushSettings({ loginAlerts: true });
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'dev' } })).toEqual({ loginAlerts: true, source: 'db' });
  });

  it('a junk saved value counts as unsaved', async () => {
    await pool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2)', [PUSH_SETTINGS_KEYS.loginAlerts, 'maybe']);
    expect(await readPushSettings({ env: { DEPLOY_ENV: 'prod' } })).toEqual({ loginAlerts: true, source: 'default' });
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
