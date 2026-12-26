/**
 * Workspace routine routes: login, validation of intervals and dates, unknown
 * ids and caching (#552). Saving, Run now, exactly-once tasks and moving
 * next_due on are tested on real PostgreSQL in tests/db/routines.db.test.js.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';

const { mockQuery, mockConnect } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockConnect: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery, connect: mockConnect } }));

const app = createApp();
const ID = '11111111-2222-4333-8444-555555555555';
const VALID = { title: 'Server updates', interval_unit: 'month', interval_count: 1, next_due: '2027-01-31' };
const ROUTINE = {
  id: ID, ...VALID, details: null, lead_days: 0, create_on: '2027-01-31', active: true, last_done_at: null,
  open_task_id: null, created_at: 'now', updated_at: 'now', tags: [],
};
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);
const savingClient = () => {
  const client = { query: vi.fn().mockResolvedValue({ rows: [ROUTINE] }), release: vi.fn() };
  mockConnect.mockResolvedValue(client);
  return client;
};

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() });
});

describe('login required', () => {
  it.each([
    ['get', '/workspace/routines'],
    ['post', '/workspace/routines'],
    ['get', `/workspace/routines/${ID}`],
    ['patch', `/workspace/routines/${ID}`],
    ['delete', `/workspace/routines/${ID}`],
    ['post', `/workspace/routines/${ID}/run-now`],
  ])('%s %s returns 401 without a token, never cached, saves nothing', async (method, path) => {
    const res = await request(app)[method](path).send(method === 'get' ? undefined : VALID);
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockQuery.mock.calls.some(([sql]) => /workspace_/.test(sql))).toBe(false);
    expect(mockConnect).not.toHaveBeenCalled();
  });
});

describe('POST /workspace/routines validation', () => {
  it.each([
    ['missing title', { ...VALID, title: undefined }],
    ['title of spaces', { ...VALID, title: '   ' }],
    ['title over 200', { ...VALID, title: 'a'.repeat(201) }],
    ['details over 10,000', { ...VALID, details: 'a'.repeat(10001) }],
    ['missing interval unit', { ...VALID, interval_unit: undefined }],
    ['interval unit "year"', { ...VALID, interval_unit: 'year' }],
    ['interval unit "Month"', { ...VALID, interval_unit: 'Month' }],
    ['missing interval count', { ...VALID, interval_count: undefined }],
    ['interval count 0', { ...VALID, interval_count: 0 }],
    ['negative interval count', { ...VALID, interval_count: -1 }],
    ['fractional interval count', { ...VALID, interval_count: 1.5 }],
    ['interval count as text', { ...VALID, interval_count: '3' }],
    ['interval count over 365', { ...VALID, interval_count: 366 }],
    ['missing next due date', { ...VALID, next_due: undefined }],
    ['next due null', { ...VALID, next_due: null }],
    ['next due not a date', { ...VALID, next_due: 'soon' }],
    ['next due 30 February', { ...VALID, next_due: '2027-02-30' }],
    ['next due in UK format', { ...VALID, next_due: '31/01/2027' }],
    ['next due before 2000', { ...VALID, next_due: '1999-12-31' }],
    ['next due after 2099', { ...VALID, next_due: '2100-01-01' }],
    ['negative lead days', { ...VALID, lead_days: -1 }],
    ['lead days over 90', { ...VALID, lead_days: 91 }],
    ['fractional lead days', { ...VALID, lead_days: 0.5 }],
    ['active as text', { ...VALID, active: 'yes' }],
    ['11 tags', { ...VALID, tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
    ['NUL in the details', { ...VALID, details: 'a\u0000b' }],
    ['reminder 9:15', { ...VALID, reminder_time: '9:15' }],
    ['reminder with seconds', { ...VALID, reminder_time: '09:15:00' }],
    ['reminder 24:00', { ...VALID, reminder_time: '24:00' }],
    ['reminder blank', { ...VALID, reminder_time: '' }],
  ])('rejects %s with 400 and saves nothing', async (_name, body) => {
    const res = await call('post', '/workspace/routines').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['every day', { ...VALID, interval_unit: 'day', interval_count: 1 }],
    ['every 365 days', { ...VALID, interval_unit: 'day', interval_count: 365 }],
    ['90 lead days', { ...VALID, lead_days: 90 }],
    ['a leap day', { ...VALID, next_due: '2028-02-29' }],
    ['a reminder at 23:59', { ...VALID, reminder_time: '23:59' }],
    ['no reminder (null)', { ...VALID, reminder_time: null }],
  ])('accepts %s', async (_name, body) => {
    savingClient();
    expect((await call('post', '/workspace/routines').send(body)).status).toBe(201);
  });

  it('saves lead days 0 and active by default, and never is_sample from a request', async () => {
    const client = savingClient();
    await call('post', '/workspace/routines').send({ ...VALID, is_sample: true }).expect(201);
    const insert = client.query.mock.calls.find(([sql]) => /INSERT INTO workspace_routines/.test(sql));
    expect(insert[1]).toEqual(['Server updates', null, 'month', 1, '2027-01-31', 0, true, null, false]);   // reminder_time null (#549)
  });
});

describe('reading routines', () => {
  it.each([
    ['q over 200', `?q=${'a'.repeat(201)}`],
    ['a non-UUID tag', '?tag=abc'],
  ])('rejects %s with 400', async (_name, qs) => {
    const res = await call('get', `/workspace/routines${qs}`);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 400 for a malformed id', async () => {
    const res = await call('get', '/workspace/routines/not-an-id');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it('returns 404 for an unknown id, never cached', async () => {
    const res = await call('get', `/workspace/routines/${ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Routine not found' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('never caches the list', async () => {
    const res = await call('get', '/workspace/routines');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('changing, running and deleting', () => {
  it.each(['patch', 'delete'])('%s returns 400 for a malformed id', async (method) => {
    const res = await call(method, '/workspace/routines/not-an-id').send({ title: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it.each(['patch', 'delete'])('%s returns 404 for an unknown id', async (method) => {
    const res = await call(method, `/workspace/routines/${ID}`).send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Routine not found' });
  });

  it('run-now returns 400 for a malformed id and 404 for an unknown one', async () => {
    expect((await call('post', '/workspace/routines/not-an-id/run-now')).status).toBe(400);
    const res = await call('post', `/workspace/routines/${ID}/run-now`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Routine not found' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each([[{}], [{ colour: 'red' }]])('PATCH %j returns 400: nothing to change', async (body) => {
    const res = await call('patch', `/workspace/routines/${ID}`).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Nothing to change');
  });

  it.each([
    [{ interval_unit: 'fortnight' }], [{ interval_count: 0 }], [{ next_due: null }], [{ next_due: '2027-13-01' }],
    [{ lead_days: -2 }], [{ active: null }], [{ title: null }],
  ])('PATCH %j returns 400', async (body) => {
    expect((await call('patch', `/workspace/routines/${ID}`).send(body)).status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });
});
