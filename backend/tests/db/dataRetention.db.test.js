/**
 * Personal data age limits on real PostgreSQL (#717): the hourly job keeps
 * what /privacy/ promises. Login activity (audit_log, with IPs and blocked
 * emails) 90 days; rate-limit rows (IPs) only around their window; browser
 * error reports 30 days. Rows inside each limit stay.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { pool, resetWorkspace } from './helpers.js';
import { runRetentionJob } from '../../utils/dataRetention.js';

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('TRUNCATE rate_limits, client_errors, trip_mail_log');
});
afterAll(() => pool.end());

const count = async (table) => (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;

describe('runRetentionJob on real PostgreSQL', () => {
  it('deletes audit rows older than 90 days and keeps newer ones', async () => {
    await pool.query(`INSERT INTO audit_log (action, ip, created_at) VALUES
      ('auth.login_blocked', '203.0.113.1', NOW() - INTERVAL '91 days'),
      ('auth.login_failed',  '203.0.113.2', NOW() - INTERVAL '89 days')`);
    const result = await runRetentionJob({ trigger: 'test' });
    expect(result.result).toBe('ok');
    expect(result.deleted.audit_log).toBe(1);
    const { rows } = await pool.query('SELECT ip FROM audit_log');
    expect(rows).toEqual([{ ip: '203.0.113.2' }]);
  });

  it('deletes rate-limit rows whose window ended over an hour ago, keeps live windows', async () => {
    await pool.query(`INSERT INTO rate_limits (ip, key_type, count, window_start) VALUES
      ('203.0.113.3', 'contact', 3, NOW() - INTERVAL '3 hours'),
      ('203.0.113.4', 'email',   1, NOW() - INTERVAL '50 minutes'),
      ('203.0.113.5', 'posts',   9, NOW() - INTERVAL '30 seconds')`);
    const result = await runRetentionJob({ trigger: 'test' });
    expect(result.deleted.rate_limits).toBe(1);
    const { rows } = await pool.query('SELECT ip FROM rate_limits ORDER BY ip');
    expect(rows.map((r) => r.ip)).toEqual(['203.0.113.4', '203.0.113.5']);
  });

  it('deletes browser error reports older than 30 days', async () => {
    await pool.query(`INSERT INTO client_errors (type, message, received_at) VALUES
      ('error', 'old', NOW() - INTERVAL '31 days'),
      ('error', 'new', NOW() - INTERVAL '29 days')`);
    const result = await runRetentionJob({ trigger: 'test' });
    expect(result.deleted.client_errors).toBe(1);
    expect(await count('client_errors')).toBe(1);
  });

  it('deletes trips mail log rows older than 90 days (#731), keeps newer ones', async () => {
    await pool.query(`INSERT INTO trip_mail_log (message_id, outcome, created_at) VALUES
      ('<old@x>', 'rejected', NOW() - INTERVAL '91 days'),
      ('<new@x>', 'imported', NOW() - INTERVAL '89 days')`);
    const result = await runRetentionJob({ trigger: 'test' });
    expect(result.deleted.trip_mail_log).toBe(1);
    const { rows } = await pool.query('SELECT message_id FROM trip_mail_log');
    expect(rows).toEqual([{ message_id: '<new@x>' }]);
  });

  it('a second run deletes nothing more', async () => {
    await pool.query(`INSERT INTO audit_log (action, created_at) VALUES ('x', NOW() - INTERVAL '100 days')`);
    await runRetentionJob({ trigger: 'test' });
    const again = await runRetentionJob({ trigger: 'test' });
    expect(again).toMatchObject({ result: 'ok', deleted: { audit_log: 0, rate_limits: 0, client_errors: 0, trip_mail_log: 0 } });
  });
});
