/**
 * Workspace task routes: login, validation and unknown ids (#548).
 * Ordering, dates and saving are tested on real PostgreSQL in tests/db.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';

const { mockQuery, mockConnect } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockConnect: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery, connect: mockConnect } }));

const app = createApp();
const ID = '11111111-2222-4333-8444-555555555555';
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() });
});

describe('login required', () => {
  it.each([
    ['get', '/workspace/tasks'],
    ['post', '/workspace/tasks'],
    ['get', `/workspace/tasks/${ID}`],
    ['patch', `/workspace/tasks/${ID}`],
    ['delete', `/workspace/tasks/${ID}`],
  ])('%s %s returns 401 without a token', async (method, path) => {
    const res = await request(app)[method](path).send(method === 'get' ? undefined : { title: 'x' });
    expect(res.status).toBe(401);
  });
});

describe('POST /workspace/tasks validation', () => {
  it.each([
    ['missing title', {}],
    ['empty title', { title: '' }],
    ['title of spaces', { title: '   ' }],
    ['title over 200', { title: 'a'.repeat(201) }],
    ['details over 10,000', { title: 'x', details: 'a'.repeat(10001) }],
    ['unknown priority', { title: 'x', priority: 'urgent' }],
    ['30 February', { title: 'x', due_date: '2026-02-30' }],
    ['year 0001', { title: 'x', due_date: '0001-01-01' }],
    ['UK-style date', { title: 'x', due_date: '21/12/2026' }],
    ['11 tags', { title: 'x', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
    ['tag over 40', { title: 'x', tags: ['a'.repeat(41)] }],
    ['tag with a comma', { title: 'x', tags: ['a,b'] }],
    ['NUL in the title', { title: 'a\u0000b' }],
    ['NUL in the details', { title: 'x', details: 'a\u0000b' }],
    ['NUL in a tag', { title: 'x', tags: ['a\u0000b'] }],
    ['reminder 9:15', { title: 'x', reminder_time: '9:15' }],
    ['reminder with seconds', { title: 'x', reminder_time: '09:15:00' }],
    ['reminder 24:00', { title: 'x', reminder_time: '24:00' }],
    ['reminder blank', { title: 'x', reminder_time: '' }],
  ])('rejects %s with 400 and saves nothing', async (_name, body) => {
    const res = await call('post', '/workspace/tasks').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('reminder time (#549)', () => {
  it('a bad reminder time says what is wanted', async () => {
    const res = await call('post', '/workspace/tasks').send({ title: 'x', reminder_time: '7pm' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('Must be a time, as HH:MM');
  });
});

describe('reading tasks', () => {
  it.each(['?status=maybe', '?tag=abc', '?due=later', '?status=open&status=done'])('rejects %s with 400', async (qs) => {
    expect((await call('get', `/workspace/tasks${qs}`)).status).toBe(400);
  });

  it('returns 400 for a malformed id', async () => {
    const res = await call('get', '/workspace/tasks/not-an-id');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it('returns 404 for an unknown id', async () => {
    const res = await call('get', `/workspace/tasks/${ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Task not found' });
  });

  it('is never cached', async () => {
    const res = await call('get', '/workspace/tasks');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('changing and deleting', () => {
  it.each(['patch', 'delete'])('%s returns 400 for a malformed id', async (method) => {
    const res = await call(method, '/workspace/tasks/not-an-id').send({ title: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it.each(['patch', 'delete'])('%s returns 404 for an unknown id', async (method) => {
    const res = await call(method, `/workspace/tasks/${ID}`).send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Task not found' });
  });

  it.each([[{}], [{ colour: 'red' }]])('PATCH %j returns 400: nothing to change', async (body) => {
    const res = await call('patch', `/workspace/tasks/${ID}`).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Nothing to change');
  });

  it.each([[{ title: null }], [{ title: ' ' }], [{ done: 'yes' }], [{ priority: null }]])('PATCH %j returns 400', async (body) => {
    expect((await call('patch', `/workspace/tasks/${ID}`).send(body)).status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });
});

describe('CORS', () => {
  it('allows PATCH', async () => {
    const res = await request(app).options('/workspace/tasks')
      .set('Origin', 'http://localhost:5500').set('Access-Control-Request-Method', 'PATCH');
    expect(res.headers['access-control-allow-methods']).toContain('PATCH');
  });
});
