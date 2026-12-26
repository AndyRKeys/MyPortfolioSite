/**
 * Push notifications on real PostgreSQL (#549).
 *
 * - The push_subscriptions table (migration 009 and schema.sql).
 * - The "login alerts on push" switch in app_settings (pushSettings.js).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { readFile } from 'fs/promises';
import { pool, resetWorkspace } from './helpers.js';
import { readPushSettings, savePushSettings, pushDefaults, PUSH_SETTINGS_KEYS } from '../../utils/pushSettings.js';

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
