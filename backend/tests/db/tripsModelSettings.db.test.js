/**
 * The trips model settings (#772) on real PostgreSQL: save, read back, a
 * null back to the .env default, Reset (DELETE) clearing all four and
 * nothing else, and the audit row. Ollama is not called: no model change.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { api, pool, auditRows, resetWorkspace } from './helpers.js';
import { readTripsModelSettings, saveTripsModelSettings, readTripsModelEnv, TRIPS_MODEL_KEYS } from '../../utils/tripsModelSettings.js';

const KEYS = Object.values(TRIPS_MODEL_KEYS);
const ENV = { TRIPS_OLLAMA_MODEL: 'env-model:3b', TRIPS_OLLAMA_TIMEOUT_MS: '60000', TRIPS_OLLAMA_CTX: '8192' };

beforeEach(async () => {
  await resetWorkspace();
  await pool.query('DELETE FROM app_settings WHERE key = ANY($1)', [KEYS]);
  await pool.query("INSERT INTO app_settings (key, value) VALUES ('trips_model_test_other', 'kept') ON CONFLICT (key) DO UPDATE SET value = 'kept'");
  await pool.query('DELETE FROM rate_limits');
});
afterAll(async () => {
  await pool.query("DELETE FROM app_settings WHERE key = ANY($1) OR key = 'trips_model_test_other'", [KEYS]);
  await pool.end();
});

describe('tripsModelSettings on PostgreSQL', () => {
  it('saves, reads back, updates in place and clears one field with null', async () => {
    await saveTripsModelSettings(pool, { timeoutMs: 300000, think: true, ctx: 16384 });
    await saveTripsModelSettings(pool, { timeoutMs: 120000, ctx: null });
    const s = await readTripsModelSettings(pool, ENV);
    expect(s).toMatchObject({ model: 'env-model:3b', think: true, timeoutMs: 120000, ctx: 8192,
      source: { model: 'env', think: 'saved', timeoutMs: 'saved', ctx: 'env' } });
    const env = await readTripsModelEnv(pool, ENV);
    expect(env).toMatchObject({ TRIPS_OLLAMA_TIMEOUT_MS: '120000', TRIPS_OLLAMA_THINK: 'on', TRIPS_OLLAMA_SETTINGS: 'saved' });
  });

  it('PUT then DELETE through the route: saved, audited, then every key cleared and nothing else', async () => {
    const put = await api('put', '/trips/mail/settings').send({ timeout_ms: 90000 });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ timeout_ms: 90000, source: { timeout_ms: 'saved' } });
    const del = await api('delete', '/trips/mail/settings');
    expect(del.status).toBe(200);
    const { rows } = await pool.query("SELECT key FROM app_settings WHERE key = ANY($1) OR key = 'trips_model_test_other'", [KEYS]);
    expect(rows.map((r) => r.key)).toEqual(['trips_model_test_other']);
    const audits = (await auditRows()).filter((r) => r.action === 'trips.mail.settings');
    expect(audits.map((r) => r.detail)).toEqual([expect.objectContaining({ changed: { timeout_ms: 90000 } }), expect.objectContaining({ reset: true })]);
  });
});
