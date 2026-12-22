/**
 * Workspace note routes: login, validation, unknown ids and caching (#550).
 * Ordering, search and saving are tested on real PostgreSQL in tests/db.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app.js';

const { mockQuery, mockConnect } = vi.hoisted(() => ({ mockQuery: vi.fn(), mockConnect: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ pool: { query: mockQuery, connect: mockConnect } }));

const app = createApp();
const ID = '11111111-2222-4333-8444-555555555555';
const NOTE = { id: ID, title: 'x', body_md: '', pinned: false, created_at: 'now', updated_at: 'now', tags: [] };
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() });
});

describe('login required', () => {
  it.each([
    ['get', '/workspace/notes'],
    ['post', '/workspace/notes'],
    ['get', `/workspace/notes/${ID}`],
    ['patch', `/workspace/notes/${ID}`],
    ['delete', `/workspace/notes/${ID}`],
  ])('%s %s returns 401 without a token, never cached', async (method, path) => {
    const res = await request(app)[method](path).send(method === 'get' ? undefined : { title: 'x' });
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('POST /workspace/notes validation', () => {
  it.each([
    ['missing title', {}],
    ['empty title', { title: '' }],
    ['title of spaces', { title: '   ' }],
    ['title over 200', { title: 'a'.repeat(201) }],
    ['body over 50,000', { title: 'x', body_md: 'a'.repeat(50001) }],
    ['pinned as a string', { title: 'x', pinned: 'yes' }],
    ['11 tags', { title: 'x', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
    ['tag over 40', { title: 'x', tags: ['a'.repeat(41)] }],
    ['NUL in the title', { title: 'a\u0000b' }],
    ['NUL in the body', { title: 'x', body_md: 'a\u0000b' }],
  ])('rejects %s with 400 and saves nothing', async (_name, body) => {
    const res = await call('post', '/workspace/notes').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('accepts a body of exactly 50,000 characters', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [NOTE] }), release: vi.fn() };
    mockConnect.mockResolvedValue(client);
    expect((await call('post', '/workspace/notes').send({ title: 'x', body_md: 'a'.repeat(50000) })).status).toBe(201);
  });
});

describe('reading notes', () => {
  it.each([
    ['q over 200', `?q=${'a'.repeat(201)}`],
    ['q given twice', '?q=a&q=b'],
    ['a non-UUID tag', '?tag=abc'],
  ])('rejects %s with 400', async (_name, qs) => {
    const res = await call('get', `/workspace/notes${qs}`);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 400 for a malformed id', async () => {
    const res = await call('get', '/workspace/notes/not-an-id');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it('returns 404 for an unknown id', async () => {
    const res = await call('get', `/workspace/notes/${ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Note not found' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('never caches the list', async () => {
    const res = await call('get', '/workspace/notes');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('never caches a single note', async () => {
    mockQuery.mockResolvedValue({ rows: [NOTE] });
    const res = await call('get', `/workspace/notes/${ID}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('changing and deleting', () => {
  it('never caches a create', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [NOTE] }), release: vi.fn() };
    mockConnect.mockResolvedValue(client);
    const res = await call('post', '/workspace/notes').send({ title: 'x' });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each(['patch', 'delete'])('%s returns 400 for a malformed id', async (method) => {
    const res = await call(method, '/workspace/notes/not-an-id').send({ title: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it.each(['patch', 'delete'])('%s returns 404 for an unknown id', async (method) => {
    const res = await call(method, `/workspace/notes/${ID}`).send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Note not found' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each([[{}], [{ colour: 'red' }]])('PATCH %j returns 400: nothing to change', async (body) => {
    const res = await call('patch', `/workspace/notes/${ID}`).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Nothing to change');
  });

  it.each([[{ title: null }], [{ title: ' ' }], [{ pinned: 'yes' }], [{ body_md: null }]])('PATCH %j returns 400', async (body) => {
    expect((await call('patch', `/workspace/notes/${ID}`).send(body)).status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });
});
