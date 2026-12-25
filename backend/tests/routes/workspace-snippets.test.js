/**
 * Workspace snippet routes: login, validation, unknown ids and caching (#551).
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
const SNIPPET = { id: ID, title: 'x', body: 'ls', language: null, description: null, created_at: 'now', updated_at: 'now', tags: [] };
const token = jwt.sign({ userId: 'test-user' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const call = (method, path) => request(app)[method](path).set('Authorization', `Bearer ${token}`);
const savingClient = () => {
  const client = { query: vi.fn().mockResolvedValue({ rows: [SNIPPET] }), release: vi.fn() };
  mockConnect.mockResolvedValue(client);
  return client;
};

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
  mockConnect.mockReset().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() });
});

describe('login required', () => {
  it.each([
    ['get', '/workspace/snippets'],
    ['post', '/workspace/snippets'],
    ['get', `/workspace/snippets/${ID}`],
    ['patch', `/workspace/snippets/${ID}`],
    ['delete', `/workspace/snippets/${ID}`],
  ])('%s %s returns 401 without a token, never cached', async (method, path) => {
    const res = await request(app)[method](path).send(method === 'get' ? undefined : { title: 'x', body: 'ls' });
    expect(res.status).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('POST /workspace/snippets validation', () => {
  it.each([
    ['missing title', { body: 'ls' }],
    ['title of spaces', { title: '   ', body: 'ls' }],
    ['title over 200', { title: 'a'.repeat(201), body: 'ls' }],
    ['missing body', { title: 'x' }],
    ['empty body', { title: 'x', body: '' }],
    ['body of spaces', { title: 'x', body: ' \n\t ' }],
    ['body over 20,000', { title: 'x', body: 'a'.repeat(20001) }],
    ['language over 30', { title: 'x', body: 'ls', language: 'a'.repeat(31) }],
    ['language as a number', { title: 'x', body: 'ls', language: 5 }],
    ['description over 2,000', { title: 'x', body: 'ls', description: 'a'.repeat(2001) }],
    ['11 tags', { title: 'x', body: 'ls', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }],
    ['tag over 40', { title: 'x', body: 'ls', tags: ['a'.repeat(41)] }],
    ['NUL in the body', { title: 'x', body: 'a\u0000b' }],
  ])('rejects %s with 400 and saves nothing', async (_name, body) => {
    const res = await call('post', '/workspace/snippets').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('accepts a body of exactly 20,000 characters', async () => {
    savingClient();
    expect((await call('post', '/workspace/snippets').send({ title: 'x', body: 'a'.repeat(20000) })).status).toBe(201);
  });

  it('keeps the body exactly as typed, HTML and whitespace included', async () => {
    const client = savingClient();
    const body = '  <script>alert(1)</script>\n\tdocker compose ps  \n';
    expect((await call('post', '/workspace/snippets').send({ title: 'x', body, language: ' Bash ' })).status).toBe(201);
    const insert = client.query.mock.calls.find(([sql]) => /INSERT INTO workspace_snippets/.test(sql));
    expect(insert[1]).toEqual(['x', body, 'bash', null, false]);
  });

  it('saves a blank language as none', async () => {
    const client = savingClient();
    expect((await call('post', '/workspace/snippets').send({ title: 'x', body: 'ls', language: '  ' })).status).toBe(201);
    const insert = client.query.mock.calls.find(([sql]) => /INSERT INTO workspace_snippets/.test(sql));
    expect(insert[1][2]).toBeNull();
  });
});

describe('reading snippets', () => {
  it.each([
    ['q over 200', `?q=${'a'.repeat(201)}`],
    ['q given twice', '?q=a&q=b'],
    ['a non-UUID tag', '?tag=abc'],
  ])('rejects %s with 400', async (_name, qs) => {
    const res = await call('get', `/workspace/snippets${qs}`);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 400 for a malformed id', async () => {
    const res = await call('get', '/workspace/snippets/not-an-id');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it('returns 404 for an unknown id', async () => {
    const res = await call('get', `/workspace/snippets/${ID}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Snippet not found' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('never caches the list', async () => {
    const res = await call('get', '/workspace/snippets');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('never caches a single snippet', async () => {
    mockQuery.mockResolvedValue({ rows: [SNIPPET] });
    const res = await call('get', `/workspace/snippets/${ID}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('changing and deleting', () => {
  it('never caches a create', async () => {
    savingClient();
    const res = await call('post', '/workspace/snippets').send({ title: 'x', body: 'ls' });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each(['patch', 'delete'])('%s returns 400 for a malformed id', async (method) => {
    const res = await call(method, '/workspace/snippets/not-an-id').send({ title: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid id' });
  });

  it.each(['patch', 'delete'])('%s returns 404 for an unknown id', async (method) => {
    const res = await call(method, `/workspace/snippets/${ID}`).send({ title: 'x' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Snippet not found' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each([[{}], [{ colour: 'red' }]])('PATCH %j returns 400: nothing to change', async (body) => {
    const res = await call('patch', `/workspace/snippets/${ID}`).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Nothing to change');
  });

  it.each([[{ title: null }], [{ title: ' ' }], [{ body: null }], [{ body: '' }], [{ language: 7 }]])('PATCH %j returns 400', async (body) => {
    expect((await call('patch', `/workspace/snippets/${ID}`).send(body)).status).toBe(400);
    expect(mockConnect).not.toHaveBeenCalled();
  });
});
